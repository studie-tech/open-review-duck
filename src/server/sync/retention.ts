import {
  and,
  desc,
  eq,
  exists,
  getTableName,
  gt,
  lt,
  or,
  sql,
} from "drizzle-orm";
import {
  aiJobs,
  pullRequests,
  repositories,
  reviewComments,
  reviewSnapshots,
  reviewUnits,
  reviewUnitVersions,
  signOffs,
  snapshotFiles,
} from "@/drizzle/schema";
import type { db as database } from "~/server/db";
import { snapshotPublicationLockKey } from "./publication-lock";
import {
  deleteReviewSnapshot,
  isStatementTimeout,
  PublicationBusy,
  retireSnapshot,
  SnapshotDeletionStalled,
  type SnapshotDeletionStep,
} from "./snapshot-deletion";

type Database = typeof database;
type Transaction = Parameters<Parameters<Database["transaction"]>[0]>[0];

/**
 * How long a sweep runs when its caller sets no deadline.
 *
 * A sweep after a synchronization or a settings change must not hold its
 * request for as long as a large backlog would take; the retention drain it
 * hands the rest to continues where it stops.
 */
const DEFAULT_SWEEP_MILLISECONDS = 25_000;

interface RetentionSnapshot {
  id: string;
  version: number;
  createdAt: Date;
}

interface RetentionLimits {
  retentionDays: number;
  retentionSnapshots: number;
  now?: Date;
}

/** A snapshot a sweep has started deleting carries its version negated. */
function isRetired(snapshot: RetentionSnapshot) {
  return snapshot.version <= 0;
}

/**
 * A pull request's published snapshots as retention weighs them: the newest,
 * which is always kept, and the older ones, newest first, so the previous
 * snapshot comes first.
 */
interface RetentionOrder {
  newest: RetentionSnapshot;
  older: RetentionSnapshot[];
  /** The oldest creation time the age limit still keeps. */
  cutoff: Date;
  /** How many older snapshots the count limit leaves room for. */
  room: number;
  /**
   * Whether older snapshots beyond the previous one can be kept for the
   * review history they hold: only while the count limit leaves room beyond
   * the newest two.
   */
  keepsHistory: boolean;
}

/** Orders a pull request's published snapshots for a retention decision. */
function retentionOrder(
  snapshots: readonly RetentionSnapshot[],
  limits: RetentionLimits,
): RetentionOrder | undefined {
  const [newest, ...older] = snapshots
    .filter((snapshot) => !isRetired(snapshot))
    .sort((left, right) => right.version - left.version);
  if (!newest) return undefined;
  return {
    newest,
    older,
    cutoff: new Date(
      (limits.now ?? new Date()).getTime() - limits.retentionDays * 86_400_000,
    ),
    room: Math.max(0, limits.retentionSnapshots - 1),
    keepsHistory: limits.retentionSnapshots > 2,
  };
}

/**
 * Reports whether a snapshot holds review history that would be lost with
 * it, given the snapshots newer than it that could keep that history too.
 */
export type ReviewHistoryCheck = (
  snapshot: RetentionSnapshot,
  context: { newest: RetentionSnapshot; newer: RetentionSnapshot[] },
) => Promise<boolean>;

/**
 * Answers whether each older snapshot is wanted: the previous snapshot while
 * it is inside the age limit, and an older one inside it that holds review
 * history. Each snapshot is asked about at most once.
 */
function wantedSnapshots(
  order: RetentionOrder,
  holdsHistory: ReviewHistoryCheck,
) {
  const answers = new Map<string, Promise<boolean>>();
  /** Reports whether the age limit still keeps a snapshot. */
  const inAge = (snapshot: RetentionSnapshot) =>
    snapshot.createdAt >= order.cutoff;
  return (index: number) => {
    const snapshot = order.older[index];
    if (!snapshot || !inAge(snapshot)) return Promise.resolve(false);
    if (index === 0) return Promise.resolve(true);
    if (!order.keepsHistory) return Promise.resolve(false);
    let answer = answers.get(snapshot.id);
    if (!answer) {
      answer = holdsHistory(snapshot, {
        newest: order.newest,
        newer: order.older.slice(0, index).filter(inAge),
      });
      answers.set(snapshot.id, answer);
    }
    return answer;
  };
}

/**
 * Decides whether retention deletes one published snapshot of a pull
 * request.
 *
 * The newest snapshot is always kept: it is what reviewers read. Older ones
 * are kept only while something still reads them:
 * - the previous snapshot, which marks units new or updated since it;
 * - snapshots that hold review history no newer snapshot repeats (see
 *   {@link snapshotHoldsReviewHistory}).
 *
 * The repository's age and count limits stay upper bounds: nothing older than
 * the age limit survives except the newest, and when more snapshots are
 * wanted than the count allows, the most recent of them are kept. A snapshot
 * that is not wanted is deleted without asking about any other, so the usual
 * decision reads one snapshot's review state.
 */
export async function isSnapshotPrunable(
  snapshots: readonly RetentionSnapshot[],
  limits: RetentionLimits,
  holdsHistory: ReviewHistoryCheck,
  snapshotId: string,
) {
  const order = retentionOrder(snapshots, limits);
  const index = order?.older.findIndex(({ id }) => id === snapshotId) ?? -1;
  if (!order || index < 0) return false;
  const wanted = wantedSnapshots(order, holdsHistory);
  if (!(await wanted(index))) return true;
  let room = order.room;
  for (let newer = 0; newer < index && room > 0; newer++) {
    if (await wanted(newer)) room -= 1;
  }
  return room === 0;
}

/**
 * Finds a published snapshot of a pull request that retention deletes, as
 * {@link isSnapshotPrunable} decides, preferring the oldest.
 *
 * Snapshots past the age limit come first, then the oldest snapshot if it is
 * not wanted. Otherwise the older snapshots are weighed newest first, the way
 * the count limit fills, until one is not wanted or the limit is full, which
 * asks about at most as many snapshots as the count limit keeps.
 */
export async function nextPrunableSnapshot(
  snapshots: readonly RetentionSnapshot[],
  limits: RetentionLimits,
  holdsHistory: ReviewHistoryCheck,
) {
  const order = retentionOrder(snapshots, limits);
  const oldest = order?.older.at(-1);
  if (!order || !oldest) return undefined;
  const expired = order.older.findLast(
    ({ createdAt }) => createdAt < order.cutoff,
  );
  if (expired) return expired.id;
  const wanted = wantedSnapshots(order, holdsHistory);
  if (!(await wanted(order.older.length - 1))) return oldest.id;
  let room = order.room;
  for (const [index, snapshot] of order.older.entries()) {
    if (room === 0) return oldest.id;
    if (!(await wanted(index))) return snapshot.id;
    room -= 1;
  }
  return undefined;
}

/** A list of ids as one uuid array parameter of a statement. */
function uuidArray(ids: readonly string[]) {
  return sql`${`{${ids.join(",")}}`}::uuid[]`;
}

/**
 * Reports whether a snapshot holds review history that would be lost with
 * it.
 *
 * - **Re-review detection.** A unit that changed in a revision is marked
 *   "changed since your sign-off" when the reviewer holds an active sign-off
 *   on the same stable key in any earlier snapshot (`priorSignOffOfUnit`).
 *   That only needs one such snapshot per reviewer and stable key, so only
 *   the most recent one before the newest is kept. Nothing older is needed
 *   when the newest snapshot carries that sign-off forward unchanged: it
 *   becomes that snapshot itself once a newer revision arrives.
 * - **Published comments.** The comment ledger finds who wrote a provider
 *   comment through the unit it was recorded on, in any revision.
 * - **AI runs.** Review runs, repository reports and question threads are
 *   listed across revisions and belong to the snapshot they ran on.
 *
 * Every statement starts from this snapshot's units and reaches sign-offs,
 * comments and newer units through their indexes, so the cost follows one
 * snapshot's units and its sign-offs that the newest does not carry, however
 * many revisions the pull request has.
 */
async function snapshotHoldsReviewHistory(
  tx: Transaction,
  scope: {
    pullRequestId: string;
    snapshotId: string;
    newestId: string;
    newerIds: string[];
  },
) {
  const unitTable = sql.identifier(getTableName(reviewUnits));
  const signOffTable = sql.identifier(getTableName(signOffs));
  const commentTable = sql.identifier(getTableName(reviewComments));
  const jobTable = sql.identifier(getTableName(aiJobs));
  // One transaction runs one statement at a time, so these run in turn.
  const {
    rows: [ran],
  } = await tx.execute<{ held: boolean }>(sql`
    select exists (
      select 1 from ${jobTable}
      where "snapshotId" = ${scope.snapshotId}
        and "pullRequestId" = ${scope.pullRequestId}
        and "parentJobId" is null
    ) as held`);
  if (ran?.held) return true;
  const {
    rows: [commented],
  } = await tx.execute<{ held: boolean }>(sql`
    select exists (
      select 1 from ${commentTable}
      where "unitId" = any(array(
        select id from ${unitTable} where "snapshotId" = ${scope.snapshotId}
      ))
    ) as held`);
  if (commented?.held) return true;
  const {
    rows: [signedOff],
  } = await tx.execute<{ held: boolean }>(sql`
    with own as materialized (
      select unit."stableKey" as key, sign_off."userId" as user_id
      from ${signOffTable} sign_off
      join ${unitTable} unit on unit.id = sign_off."unitId"
      where sign_off."unitId" = any(array(
        select id from ${unitTable} where "snapshotId" = ${scope.snapshotId}
      ))
        and sign_off."invalidatedAt" is null
    ), carried as materialized (
      select unit."stableKey" as key, sign_off."userId" as user_id
      from ${signOffTable} sign_off
      join ${unitTable} unit on unit.id = sign_off."unitId"
      where sign_off."unitId" = any(array(
        select id from ${unitTable}
        where "snapshotId" = ${scope.newestId} and not "requiresReReview"
      ))
        and sign_off."invalidatedAt" is null
    ), uncarried as materialized (
      select key, user_id from own
      except
      select key, user_id from carried
    )
    select exists (
      select 1 from uncarried pair
      where not exists (
        select 1 from ${unitTable} newer
        join ${signOffTable} newer_sign_off
          on newer_sign_off."unitId" = newer.id
        where newer."snapshotId" = any(${uuidArray(scope.newerIds)})
          and newer."stableKey" = pair.key
          and newer_sign_off."userId" = pair.user_id
          and newer_sign_off."invalidatedAt" is null
      )
    ) as held`);
  return signedOff?.held ?? false;
}

/** Asks the database which snapshots of a pull request hold review history. */
function reviewHistoryCheck(
  tx: Transaction,
  pullRequestId: string,
): ReviewHistoryCheck {
  return (snapshot, { newest, newer }) =>
    snapshotHoldsReviewHistory(tx, {
      pullRequestId,
      snapshotId: snapshot.id,
      newestId: newest.id,
      newerIds: newer.map(({ id }) => id),
    });
}

/** Reads the snapshots of one pull request, retired ones included. */
function pullRequestSnapshots(tx: Transaction, pullRequestId: string) {
  return tx
    .select({
      id: reviewSnapshots.id,
      version: reviewSnapshots.version,
      createdAt: reviewSnapshots.createdAt,
    })
    .from(reviewSnapshots)
    .where(eq(reviewSnapshots.pullRequestId, pullRequestId));
}

/** Raised when a sweep's deadline stops its work. */
class SweepDeadlineReached extends Error {}

/**
 * How much longer than its statements a sweep transaction may live.
 *
 * Each statement is cancelled at the deadline, which only rolls the step back.
 * The transaction limit ends the whole session, so it only catches a step
 * whose statements together outlive the deadline.
 */
const TRANSACTION_GRACE_MILLISECONDS = 1_000;

/**
 * The longest a planning, retiring or other unbatched statement may run.
 *
 * The database pool abandons a query after 20 seconds on the client side,
 * which leaves the statement running and fails with a client error the sweep
 * cannot tell from any other. Cancelling it on the server first rolls the
 * step back with a timeout the sweep recognizes.
 */
const STATEMENT_MILLISECONDS = 15_000;

/**
 * The longest a statement of a batched deletion step may run.
 *
 * A batched step that times out is repeated with a smaller batch, so a short
 * limit costs little when a batch is too large and leaves the rest of the
 * sweep its time. Steps that cannot shrink keep the longer limit.
 */
const DELETION_STATEMENT_MILLISECONDS = 5_000;

/**
 * Makes a runner of bounded units of work: each runs in a transaction that
 * cannot outlive the deadline, optionally under a publication lock.
 *
 * A statement that reaches its own limit before the deadline fails with its
 * timeout, for the caller to handle; reaching the deadline raises
 * {@link SweepDeadlineReached}, which ends the sweep. With `skipIfLocked`,
 * the lock is taken only if it is free, before any statement limit applies,
 * and {@link PublicationBusy} is raised if it is not; without it, waiting for
 * the lock counts against the statement limit.
 */
function boundedTransactions(db: Database, deadline: number) {
  return async <T>(
    work: (tx: Transaction) => Promise<T>,
    options: {
      lockKey?: string;
      skipIfLocked?: boolean;
      repeatableRead?: boolean;
      statementMilliseconds?: number;
    } = {},
  ) => {
    const remainingMilliseconds = deadline - Date.now();
    if (remainingMilliseconds <= 0) throw new SweepDeadlineReached();
    const statementMilliseconds = Math.min(
      remainingMilliseconds,
      options.statementMilliseconds ?? STATEMENT_MILLISECONDS,
    );
    try {
      return await db.transaction(
        async (tx) => {
          if (options.lockKey && options.skipIfLocked) {
            const [lock] = await tx
              .execute<{ taken: boolean }>(
                sql`select pg_try_advisory_xact_lock(hashtext(${options.lockKey})) as taken`,
              )
              .then(({ rows }) => rows);
            if (!lock?.taken) throw new PublicationBusy();
          }
          await tx.execute(
            sql`select set_config('statement_timeout', ${`${statementMilliseconds}ms`}, true), set_config('transaction_timeout', ${`${remainingMilliseconds + TRANSACTION_GRACE_MILLISECONDS}ms`}, true)`,
          );
          if (options.lockKey && !options.skipIfLocked) {
            await tx.execute(
              sql`select pg_advisory_xact_lock(hashtext(${options.lockKey}))`,
            );
          }
          return work(tx);
        },
        options.repeatableRead
          ? { isolationLevel: "repeatable read" }
          : undefined,
      );
    } catch (cause) {
      // A session ended at the transaction limit fails with a lost
      // connection rather than a timeout code, so the clock decides.
      if (Date.now() >= deadline) throw new SweepDeadlineReached();
      throw cause;
    }
  };
}

/**
 * How long a pull request whose deletion stalled goes to the back of later
 * sweeps in this process, so the pull requests behind it get their turns.
 */
const STALLED_BACKOFF_MILLISECONDS = 60 * 60 * 1_000;

/** When each pull request's deletion last stalled in this process. */
const stalledPullRequests = new Map<string, number>();

/** Orders recently stalled pull requests after every other one. */
function stalledLast(scopes: RetentionScope[], now: number) {
  /** Reports whether the pull request's deletion stalled within the backoff. */
  const recentlyStalled = (scope: RetentionScope) =>
    now - (stalledPullRequests.get(scope.pullRequestId) ?? -Infinity) <
    STALLED_BACKOFF_MILLISECONDS;
  return [
    ...scopes.filter((scope) => !recentlyStalled(scope)),
    ...scopes.filter(recentlyStalled),
  ];
}

/** Forgets which pull requests stalled, as a new process would. */
export function forgetStalledSnapshotDeletions() {
  stalledPullRequests.clear();
}

/** Raised when another sweep is deleting the same snapshot at this moment. */
class SnapshotBusy extends Error {}

/**
 * The advisory lock one deletion step of a snapshot holds, so two sweeps
 * never run steps of the same snapshot side by side.
 */
function snapshotDeletionLockKey(snapshotId: string) {
  return `snapshot-deletion:${snapshotId}`;
}

/**
 * How recently a pull request must have published for a sweep to look for
 * snapshots it no longer needs while it is within both limits.
 *
 * A new snapshot is what usually makes older ones unnecessary, and the sweep
 * after that synchronization looks at once. The daily maintenance run covers
 * a synchronization whose sweep ran out of time.
 */
const RECENT_PUBLICATION_HOURS = 48;

interface RetentionScope {
  repositoryId: string;
  pullRequestId: string;
  pullRequestNumber: number;
  pullRequestExternalId: string;
  retentionDays: number;
  retentionSnapshots: number;
}

/** The publication lock of a retention scope's pull request. */
function publicationLockKey(scope: RetentionScope) {
  return snapshotPublicationLockKey({
    repositoryId: scope.repositoryId,
    number: scope.pullRequestNumber,
    externalId: scope.pullRequestExternalId,
  });
}

/** The next snapshot one pull request's retention would delete, if any. */
interface PlannedDeletion {
  snapshotId: string;
  /** Set when an earlier sweep retired the snapshot already. */
  retired: boolean;
}

/**
 * Chooses the next snapshot one pull request's retention deletes: one an
 * earlier sweep left half-deleted, or one {@link nextPrunableSnapshot} finds.
 *
 * It runs without the publication lock; the sweep decides again under the
 * lock before it retires the snapshot.
 */
async function planNextDeletion(
  tx: Transaction,
  scope: RetentionScope,
): Promise<PlannedDeletion | undefined> {
  const snapshots = await pullRequestSnapshots(tx, scope.pullRequestId);
  const retired = snapshots.find(isRetired);
  if (retired) return { snapshotId: retired.id, retired: true };
  const snapshotId = await nextPrunableSnapshot(
    snapshots,
    scope,
    reviewHistoryCheck(tx, scope.pullRequestId),
  );
  return snapshotId === undefined ? undefined : { snapshotId, retired: false };
}

/**
 * Lists the pull requests a sweep should visit, most work first.
 *
 * Postgres narrows the walk to pull requests that can lose a snapshot: one
 * with a deletion to finish, one past its count limit, one whose oldest
 * snapshot beyond the newest is past its age limit, and one that published
 * recently and holds older snapshots that may no longer be needed. Pull
 * requests past a limit come first, those furthest past it first; the recent
 * ones whose snapshots are all inside both limits come last, because many of
 * them have nothing to delete.
 */
async function sweepScopes(
  db: Database,
  repositoryId: string | undefined,
): Promise<RetentionScope[]> {
  const published = sql<number>`count(*) filter (where ${reviewSnapshots.version} > 0)`;
  const retired = sql<number>`count(*) filter (where ${reviewSnapshots.version} <= 0)`;
  const cutoff = sql`now() - ${repositories.sourceRetentionDays} * interval '24 hours'`;
  const aged = sql<number>`count(*) filter (where ${reviewSnapshots.version} > 0 and ${reviewSnapshots.createdAt} < ${cutoff})`;
  const newestCreatedAt = sql`max(${reviewSnapshots.createdAt}) filter (where ${reviewSnapshots.version} > 0)`;
  const pastLimits = sql<number>`greatest(${published} - ${repositories.sourceRetentionSnapshots}, ${aged} - case when ${newestCreatedAt} < ${cutoff} then 1 else 0 end, 0)`;
  return db
    .select({
      repositoryId: repositories.id,
      pullRequestId: pullRequests.id,
      pullRequestNumber: pullRequests.number,
      pullRequestExternalId: pullRequests.externalId,
      retentionDays: repositories.sourceRetentionDays,
      retentionSnapshots: repositories.sourceRetentionSnapshots,
    })
    .from(reviewSnapshots)
    .innerJoin(pullRequests, eq(pullRequests.id, reviewSnapshots.pullRequestId))
    .innerJoin(repositories, eq(repositories.id, pullRequests.repositoryId))
    .where(repositoryId ? eq(repositories.id, repositoryId) : undefined)
    .groupBy(repositories.id, pullRequests.id)
    .having(
      or(
        gt(retired, 0),
        gt(pastLimits, 0),
        and(
          gt(published, 2),
          sql`${newestCreatedAt} > now() - ${`${RECENT_PUBLICATION_HOURS} hours`}::interval`,
        ),
      ),
    )
    .orderBy(
      desc(retired),
      desc(pastLimits),
      desc(newestCreatedAt),
      pullRequests.id,
    );
}

/** What one retention sweep did. */
export interface RetentionSweep {
  /** Snapshots the sweep deleted. */
  deleted: number;
  /** Whether the sweep left snapshots that a later one should delete. */
  more: boolean;
}

/**
 * Sweeps the snapshots retention no longer keeps, for every repository or
 * one selected repository. Reports how many it deleted, and whether it left
 * work behind: it stopped at its deadline, or skipped a pull request whose
 * deletion kept timing out.
 *
 * Work is bounded by the deadline, not by a number of snapshots, and shared
 * out in turns: each pull request loses one snapshot per turn, so one pull
 * request with a hundred expired snapshots cannot starve the rest. A turn
 * decides without any lock, then takes the publication lock only to check
 * that nothing changed and retire the snapshot; the deletion itself runs
 * unlocked, because a retired snapshot is out of every read and refuses
 * writes. Every step commits on its own, so the next sweep resumes exactly
 * where this one stopped.
 *
 * Only the deadline ends a sweep. A deletion step that hits its statement
 * limit is repeated with a smaller batch, and a pull request whose step does
 * not fit even then waits for a later sweep while the others take their
 * turns. So does a pull request that is publishing a snapshot when its unit
 * versions are due to be deleted.
 */
export async function pruneExpiredReviewSnapshots(
  db: Database,
  repositoryId?: string,
  deadline = Date.now() + DEFAULT_SWEEP_MILLISECONDS,
  {
    deletionStatementMilliseconds = DELETION_STATEMENT_MILLISECONDS,
  }: { deletionStatementMilliseconds?: number } = {},
): Promise<RetentionSweep> {
  const bounded = boundedTransactions(db, deadline);
  /**
   * Runs the deletion steps of one snapshot. A retired snapshot needs no
   * publication lock, but each step claims the snapshot, and a sweep that
   * finds another deleting it leaves the snapshot to that one. Only batched
   * steps, which shrink when they time out, run under the deletion limit,
   * and only the steps that delete unit versions take the publication lock,
   * which they do not wait for.
   */
  const deletionSteps =
    (snapshotId: string, lockKey: string): SnapshotDeletionStep =>
    (work, { batched = false, publication = false } = {}) =>
      bounded(
        async (tx) => {
          const [claim] = await tx
            .execute<{ claimed: boolean }>(
              sql`select pg_try_advisory_xact_lock(hashtext(${snapshotDeletionLockKey(snapshotId)})) as claimed`,
            )
            .then(({ rows }) => rows);
          if (!claim?.claimed) throw new SnapshotBusy();
          return work(tx);
        },
        {
          ...(batched
            ? { statementMilliseconds: deletionStatementMilliseconds }
            : {}),
          ...(publication ? { lockKey, skipIfLocked: true } : {}),
        },
      );

  let deleted = 0;
  let stalled = false;
  let deferred = false;
  try {
    const scopes = stalledLast(await sweepScopes(db, repositoryId), Date.now());
    const replanned = new Set<string>();
    for (let scope = scopes.shift(); scope; scope = scopes.shift()) {
      const current = scope;
      try {
        const plan = await bounded((tx) => planNextDeletion(tx, current), {
          repeatableRead: true,
        });
        if (!plan) continue;
        if (!plan.retired) {
          // Planning ran without the lock, so a reviewer may have signed off,
          // commented or run AI on the snapshot since, or a newer snapshot
          // may have arrived. Retire it only if it is still not needed.
          const retired = await bounded(
            async (tx) => {
              // Lock the row before reading anything. A comment or wait that
              // holds the snapshot published either committed before this
              // lock, and the decision sees it, or waits for retirement and
              // is refused.
              await tx
                .select({ id: reviewSnapshots.id })
                .from(reviewSnapshots)
                .where(eq(reviewSnapshots.id, plan.snapshotId))
                .for("update");
              const prunable = await isSnapshotPrunable(
                await pullRequestSnapshots(tx, current.pullRequestId),
                current,
                reviewHistoryCheck(tx, current.pullRequestId),
                plan.snapshotId,
              );
              if (!prunable) return false;
              await retireSnapshot(tx, plan.snapshotId);
              return true;
            },
            { lockKey: publicationLockKey(current) },
          );
          if (!retired) {
            // A pull request under active review may change again; one more
            // try per sweep is enough, and the next sweep picks it up.
            if (!replanned.has(current.pullRequestId)) {
              replanned.add(current.pullRequestId);
              scopes.push(current);
            }
            continue;
          }
        }
        if (
          await deleteReviewSnapshot(
            deletionSteps(plan.snapshotId, publicationLockKey(current)),
            plan.snapshotId,
          )
        ) {
          deleted += 1;
        }
        stalledPullRequests.delete(current.pullRequestId);
        // Planning read the pull request without the lock, and more
        // snapshots may have become unnecessary since, so the pull request
        // takes another turn until planning finds nothing left.
        scopes.push(current);
      } catch (cause) {
        // Another sweep is deleting this snapshot; it finishes the pull
        // request's backlog too.
        if (cause instanceof SnapshotBusy) continue;
        // The pull request is publishing, which can take longer than a step
        // may run. Its versions wait for a later sweep, and its next snapshot
        // would only have to wait for the same lock to retire.
        if (cause instanceof PublicationBusy) {
          if (cause.snapshotRemoved) deleted += 1;
          deferred = true;
          continue;
        }
        // A step that cannot finish within its limit even at its smallest
        // batch leaves this pull request until a later sweep, and the rest
        // take their turns now. Every step that finished has committed.
        if (
          cause instanceof SnapshotDeletionStalled ||
          isStatementTimeout(cause)
        ) {
          stalledPullRequests.set(current.pullRequestId, Date.now());
          stalled = true;
          console.warn(
            `Snapshot retention skipped pull request ${current.pullRequestId} for now: a deletion step kept timing out`,
            cause,
          );
          continue;
        }
        throw cause;
      }
    }
  } catch (cause) {
    // The deadline stops the sweep between or inside steps; every step that
    // finished has committed, and the next sweep resumes from there. The
    // pull request it stopped in, and any still queued, may have more to
    // delete.
    if (cause instanceof SweepDeadlineReached) return { deleted, more: true };
    throw cause;
  }
  return { deleted, more: stalled || deferred };
}

/** How old an unlisted unit version must be before the sweep deletes it. */
const UNLISTED_VERSION_MINIMUM_AGE_MILLISECONDS = 24 * 60 * 60 * 1_000;

/** How many unit versions one sweep statement deletes at most. */
const UNLISTED_VERSION_BATCH_SIZE = 1_000;

/**
 * Deletes up to `limit` of a pull request's unit versions created before
 * `createdBefore` that none of its snapshots lists. Returns how many it
 * deleted.
 */
async function deleteUnlistedUnitVersions(
  tx: Transaction,
  pullRequestId: string,
  createdBefore: Date,
  limit: number,
) {
  const snapshotTable = sql.identifier(getTableName(reviewSnapshots));
  const fileTable = sql.identifier(getTableName(snapshotFiles));
  const versionTable = sql.identifier(getTableName(reviewUnitVersions));
  const result = await tx.execute(sql`
    with listed as materialized (
      select member.id
      from ${snapshotTable} snapshot
      join ${fileTable} file on file."snapshotId" = snapshot.id
      cross join lateral unnest(file."unitIds") as member(id)
      where snapshot."pullRequestId" = ${pullRequestId}
    )
    delete from ${versionTable}
    where id in (
      select version.id from ${versionTable} version
      where version."pullRequestId" = ${pullRequestId}
        and version."createdAt" < ${createdBefore.toISOString()}
        and not exists (select 1 from listed where listed.id = version.id)
      limit ${limit}
    )`);
  return result.rowCount ?? 0;
}

/** What one sweep of unlisted unit versions did. */
export interface UnitVersionSweep {
  /** Unit versions the sweep deleted. */
  deleted: number;
  /** Whether the sweep left pull requests that a later one should visit. */
  more: boolean;
}

/**
 * Deletes the unit versions that no snapshot of their pull request lists,
 * once they are a day old.
 *
 * Deleting a snapshot deletes the versions only it listed, so this finds
 * those whose snapshot deletion stopped before it got to them. Each pull
 * request is swept under its publication lock, so a version a snapshot is
 * being published with is never taken; one that is publishing is left for a
 * later run. Pull requests are visited in random order until the deadline, so
 * a backlog one run cannot finish is covered by later runs; one whose
 * statement times out is left for a later run too.
 */
export async function pruneUnlistedUnitVersions(
  db: Database,
  deadline = Date.now() + DEFAULT_SWEEP_MILLISECONDS,
  {
    createdBefore = new Date(
      Date.now() - UNLISTED_VERSION_MINIMUM_AGE_MILLISECONDS,
    ),
  }: { createdBefore?: Date } = {},
): Promise<UnitVersionSweep> {
  const bounded = boundedTransactions(db, deadline);
  let deleted = 0;
  let more = false;
  try {
    const subjects = await bounded((tx) =>
      tx
        .select({
          pullRequestId: pullRequests.id,
          repositoryId: pullRequests.repositoryId,
          number: pullRequests.number,
          externalId: pullRequests.externalId,
        })
        .from(pullRequests)
        .where(
          exists(
            tx
              .select({ id: reviewUnitVersions.id })
              .from(reviewUnitVersions)
              .where(
                and(
                  eq(reviewUnitVersions.pullRequestId, pullRequests.id),
                  lt(reviewUnitVersions.createdAt, createdBefore),
                ),
              ),
          ),
        )
        .orderBy(sql`random()`),
    );
    for (const subject of subjects) {
      try {
        for (;;) {
          const removed = await bounded(
            (tx) =>
              deleteUnlistedUnitVersions(
                tx,
                subject.pullRequestId,
                createdBefore,
                UNLISTED_VERSION_BATCH_SIZE,
              ),
            {
              lockKey: snapshotPublicationLockKey(subject),
              skipIfLocked: true,
            },
          );
          deleted += removed;
          if (removed < UNLISTED_VERSION_BATCH_SIZE) break;
        }
      } catch (cause) {
        if (cause instanceof PublicationBusy) {
          more = true;
          continue;
        }
        if (!isStatementTimeout(cause)) throw cause;
        more = true;
        console.warn(
          `Unit version sweep skipped pull request ${subject.pullRequestId} for now: its statement timed out`,
          cause,
        );
      }
    }
  } catch (cause) {
    if (cause instanceof SweepDeadlineReached) return { deleted, more: true };
    throw cause;
  }
  return { deleted, more };
}
