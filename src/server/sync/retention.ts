import { setTimeout as sleep } from "node:timers/promises";
import {
  and,
  desc,
  eq,
  exists,
  getTableName,
  gt,
  inArray,
  like,
  lt,
  or,
  sql,
} from "drizzle-orm";
import {
  aiJobs,
  pullRequests,
  rateLimits,
  repositories,
  reviewComments,
  reviewSnapshots,
  reviewUnits,
  reviewUnitVersions,
  signOffs,
} from "@/drizzle/schema";
import type { db as database } from "~/server/db";
import {
  adaptiveBatchSizes,
  runAdaptiveBatch,
} from "~/server/db/adaptive-batches";
import { hasUnitRows } from "~/server/review/unit-storage-mode";
import {
  boundedTransactions,
  SweepDeadlineReached,
} from "./bounded-transactions";
import { snapshotPublicationLockKey } from "./publication-lock";
import { restoreBatchSizes, saveBatchSizes } from "./saved-batch-sizes";
import {
  deleteReviewSnapshot,
  isStatementTimeout,
  PublicationBusy,
  retireSnapshot,
  SnapshotDeletionStalled,
  type SnapshotDeletionStep,
  unitVersionListed,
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
  /** How the snapshot stores its units; one without it has rows. */
  unitStorage?: number;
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
 *
 * Sign-offs and comments are weighed through `review_unit` rows, which only
 * snapshots published before versions alone have: a reader of rows finds
 * them there. Deleting a snapshot detaches its review state rather than
 * deleting it, and a reader of versions finds that state by the code it
 * names, so a snapshot without rows holds no such history. A newest snapshot
 * without rows is read from versions in every mode, so it carries every
 * sign-off by its code, and no older snapshot is kept for its sign-offs.
 */
async function snapshotHoldsReviewHistory(
  tx: Transaction,
  scope: {
    pullRequestId: string;
    snapshotId: string;
    newestId: string;
    newestHasRows: boolean;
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
  if (!scope.newestHasRows) return false;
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
      newestHasRows: hasUnitRows({ unitStorage: newest.unitStorage ?? 1 }),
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
      unitStorage: reviewSnapshots.unitStorage,
    })
    .from(reviewSnapshots)
    .where(eq(reviewSnapshots.pullRequestId, pullRequestId));
}

/**
 * The longest a statement of a batched deletion step may run.
 *
 * A batched step that times out is repeated with a smaller batch, so a short
 * limit costs little when a batch is too large and leaves the rest of the
 * sweep its time. Steps that cannot shrink keep the longer limit.
 */
const DELETION_STATEMENT_MILLISECONDS = 5_000;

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

/**
 * How many unit versions one statement of the sweep looks at, learned as
 * {@link adaptiveBatchSizes} learns it: a statement that times out halves
 * it, so a page too large for the database shrinks instead of timing out
 * again in every run.
 */
const unlistedVersionBatchSizes = adaptiveBatchSizes({
  unlistedVersions: { start: 1_000, min: 10, max: 1_000 },
});

/** What the keys keeping the sweep's learned batch sizes start with. */
const UNLISTED_VERSION_BATCH_SIZES_PREFIX = "unit-version-sweep-sizes:";

/** Forgets the batch sizes the sweep learned, as a new process would. */
export function forgetUnlistedVersionBatchSizes() {
  unlistedVersionBatchSizes.forget();
}

/** What the keys keeping where a pull request's version sweep stopped start with. */
const UNLISTED_VERSION_CURSOR_KEY = "unit-version-sweep:";

/** How long a sweep's stopping point is kept for the next one. */
const UNLISTED_VERSION_CURSOR_DAYS = 7;

/** What the key keeping where a pull request's version sweep stopped starts with. */
function unlistedVersionCursorPrefix(pullRequestId: string) {
  return `${UNLISTED_VERSION_CURSOR_KEY}${pullRequestId}:`;
}

/** The digest after which the last sweep of a pull request's versions stopped. */
async function readUnlistedVersionCursor(
  tx: Transaction,
  pullRequestId: string,
) {
  const prefix = unlistedVersionCursorPrefix(pullRequestId);
  const [row] = await tx
    .select({ key: rateLimits.key })
    .from(rateLimits)
    .where(
      and(
        like(rateLimits.key, `${prefix}%`),
        gt(rateLimits.expiresAt, sql`now()`),
      ),
    )
    .limit(1);
  return row ? Buffer.from(row.key.slice(prefix.length), "hex") : undefined;
}

/**
 * Keeps the digest after which the next sweep of a pull request's versions
 * goes on, or forgets it so the next sweep starts from the first digest.
 */
async function saveUnlistedVersionCursor(
  tx: Transaction,
  pullRequestId: string,
  after: Buffer | undefined,
) {
  const prefix = unlistedVersionCursorPrefix(pullRequestId);
  await tx.delete(rateLimits).where(like(rateLimits.key, `${prefix}%`));
  if (!after) return;
  await tx.insert(rateLimits).values({
    key: `${prefix}${after.toString("hex")}`,
    count: 0,
    expiresAt: sql`now() + ${`${UNLISTED_VERSION_CURSOR_DAYS} days`}::interval`,
  });
}

/**
 * Looks at up to `limit` of a pull request's unit versions created before
 * `createdBefore`, in digest order after `after` and up to `until`, and
 * returns how many it looked at, the digest to continue after, and those
 * none of its snapshots lists. It takes no lock: a version it finds
 * unlisted is checked again when it is deleted.
 */
async function findUnlistedUnitVersions(
  tx: Transaction,
  pullRequestId: string,
  createdBefore: Date,
  limit: number,
  { after, until }: { after?: Buffer; until?: Buffer },
) {
  const versionTable = sql.identifier(getTableName(reviewUnitVersions));
  const {
    rows: [result],
  } = await tx.execute<{
    examined: number;
    last: Buffer | null;
    unlisted: string[];
  }>(sql`
    with candidate as materialized (
      select version.id, version.path, version."payloadDigest"
      from ${versionTable} version
      where version."pullRequestId" = ${pullRequestId}
        and version."createdAt" < ${createdBefore.toISOString()}
        ${after ? sql`and version."payloadDigest" > ${after}` : sql``}
        ${until ? sql`and version."payloadDigest" <= ${until}` : sql``}
      order by version."payloadDigest"
      limit ${limit}
    )
    select
      (select count(*)::int from candidate) as examined,
      (select "payloadDigest" from candidate
        order by "payloadDigest" desc limit 1) as last,
      coalesce((select array_agg(candidate.id::text) from candidate
        where not ${unitVersionListed(pullRequestId, sql`candidate`)}),
        '{}'::text[]) as unlisted`);
  return {
    examined: result?.examined ?? 0,
    last: result?.last ?? undefined,
    unlisted: result?.unlisted ?? [],
  };
}

/**
 * Deletes those of these unit versions that none of the pull request's
 * snapshots lists, checking every snapshot again. It runs under the
 * publication lock: publication and the unit storage backfill list versions
 * under the same lock, so a version listed since it was found is kept.
 */
async function deleteUnlistedUnitVersions(
  tx: Transaction,
  pullRequestId: string,
  ids: readonly string[],
) {
  const versionTable = sql.identifier(getTableName(reviewUnitVersions));
  const deleted = await tx.execute(sql`
    delete from ${versionTable} version
    where version.id = any(${sql.param([...ids])}::uuid[])
      and version."pullRequestId" = ${pullRequestId}
      and not ${unitVersionListed(pullRequestId, sql`version`)}`);
  return deleted.rowCount ?? 0;
}

/** What one sweep of unlisted unit versions did. */
export interface UnitVersionSweep {
  /** Unit versions the sweep deleted. */
  deleted: number;
  /** Whether the sweep left pull requests that a later one should visit. */
  more: boolean;
}

/** Limits on one sweep of unlisted unit versions. */
export interface UnitVersionSweepOptions {
  /** Only versions created before this; a day ago by default. */
  createdBefore?: Date;
  /** Only these pull requests; every one by default. */
  pullRequestIds?: readonly string[];
  /** How many versions each statement looks at; learned by default. */
  batchSize?: number;
  /** The most statements the sweep runs on each pull request. */
  statementsPerPullRequest?: number;
  /**
   * How long the sweep idles after each statement, as a multiple of that
   * statement's own time; 1 by default.
   */
  idleRatio?: number;
}

/**
 * Deletes the unit versions that no snapshot of their pull request lists,
 * once they are a day old.
 *
 * Deleting a snapshot deletes the versions only it listed, so this finds
 * those whose snapshot deletion stopped before it got to them. Each pull
 * request's versions are walked in digest order, a batch per statement
 * without any lock; the versions a batch finds unlisted are then deleted
 * under the pull request's publication lock, checked again, so a version a
 * snapshot is being published with is never taken. A pull request that is
 * publishing is left for a later run. Where the walk stops is kept with the
 * batch, so the next run goes on from there, and a walk that reaches the
 * last digest starts again from the first, up to where it began. The batch
 * size is learned and kept for the next process, and the sweep idles after
 * each statement for as long as it took. Pull requests are visited in random
 * order until the deadline, so a backlog one run cannot finish is covered by
 * later runs; one whose batch times out at its smallest size is left for a
 * later run too.
 */
export async function pruneUnlistedUnitVersions(
  db: Database,
  deadline = Date.now() + DEFAULT_SWEEP_MILLISECONDS,
  {
    createdBefore = new Date(
      Date.now() - UNLISTED_VERSION_MINIMUM_AGE_MILLISECONDS,
    ),
    pullRequestIds,
    batchSize,
    statementsPerPullRequest = Number.POSITIVE_INFINITY,
    idleRatio = 1,
  }: UnitVersionSweepOptions = {},
): Promise<UnitVersionSweep> {
  const bounded = boundedTransactions(db, deadline);
  /** Runs one bounded transaction, then idles for as long as it took. */
  const step: typeof bounded = async (work, options) => {
    const started = performance.now();
    try {
      return await bounded(work, options);
    } finally {
      const pause = Math.min(
        (performance.now() - started) * idleRatio,
        deadline - Date.now(),
      );
      if (pause > 0) await sleep(pause);
    }
  };
  /** Runs one batch at the given size, or at the size learned. */
  const batched = <T>(
    attempt: (size: number) => Promise<T>,
    full: (result: T, size: number) => boolean,
  ) =>
    batchSize === undefined
      ? runAdaptiveBatch(
          unlistedVersionBatchSizes,
          "unlistedVersions",
          attempt,
          full,
          (message, cause) => new Error(message, { cause }),
        ).then(({ result }) => result)
      : attempt(batchSize);
  let deleted = 0;
  let more = false;
  try {
    try {
      await bounded((tx) =>
        restoreBatchSizes(
          tx,
          unlistedVersionBatchSizes,
          UNLISTED_VERSION_BATCH_SIZES_PREFIX,
        ),
      );
    } catch (cause) {
      if (cause instanceof SweepDeadlineReached) throw cause;
      console.warn(
        "Unit version sweep could not take over its batch sizes",
        cause,
      );
    }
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
          and(
            pullRequestIds
              ? inArray(pullRequests.id, [...pullRequestIds])
              : undefined,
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
          ),
        )
        .orderBy(sql`random()`),
    );
    for (const subject of subjects) {
      const { pullRequestId } = subject;
      try {
        const began = await bounded((tx) =>
          readUnlistedVersionCursor(tx, pullRequestId),
        );
        let after: Buffer | undefined = began;
        let until: Buffer | undefined;
        for (let statements = 0; ; statements++) {
          if (statements >= statementsPerPullRequest) {
            more = true;
            break;
          }
          const range = { after, until };
          const batch = await batched(
            (size) =>
              step(async (tx) => {
                const found = await findUnlistedUnitVersions(
                  tx,
                  pullRequestId,
                  createdBefore,
                  size,
                  range,
                );
                const finished = found.examined < size;
                // A batch with nothing to delete is done here; one with
                // versions to delete keeps its place with their deletion.
                if (found.unlisted.length === 0) {
                  await saveUnlistedVersionCursor(
                    tx,
                    pullRequestId,
                    finished ? undefined : found.last,
                  );
                }
                return { ...found, finished };
              }),
            (found, size) => found.examined >= size,
          );
          if (batch.unlisted.length > 0) {
            deleted += await step(
              async (tx) => {
                const removed = await deleteUnlistedUnitVersions(
                  tx,
                  pullRequestId,
                  batch.unlisted,
                );
                await saveUnlistedVersionCursor(
                  tx,
                  pullRequestId,
                  batch.finished ? undefined : batch.last,
                );
                return removed;
              },
              {
                lockKey: snapshotPublicationLockKey(subject),
                skipIfLocked: true,
              },
            );
          }
          if (!batch.finished) {
            after = batch.last;
            continue;
          }
          // The walk reached the last digest; one that began part way goes
          // on from the first digest to where it began.
          if (!began || until) break;
          after = undefined;
          until = began;
        }
      } catch (cause) {
        if (cause instanceof PublicationBusy) {
          more = true;
          continue;
        }
        if (!isStatementTimeout(cause)) throw cause;
        more = true;
        console.warn(
          `Unit version sweep skipped pull request ${pullRequestId} for now: its statement timed out`,
          cause,
        );
      }
    }
  } catch (cause) {
    if (cause instanceof SweepDeadlineReached) return { deleted, more: true };
    throw cause;
  } finally {
    await saveBatchSizes(
      db,
      unlistedVersionBatchSizes,
      UNLISTED_VERSION_BATCH_SIZES_PREFIX,
    );
  }
  return { deleted, more };
}
