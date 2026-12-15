import {
  and,
  desc,
  eq,
  gt,
  inArray,
  isNull,
  not,
  notExists,
  or,
  sql,
} from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import {
  aiJobs,
  pullRequests,
  repositories,
  reviewComments,
  reviewSnapshots,
  reviewUnits,
  signOffs,
} from "@/drizzle/schema";
import type { db as database } from "~/server/db";
import {
  deleteReviewSnapshot,
  isStatementTimeout,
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
 * Splits a pull request's snapshots into the newest, its predecessor, and the
 * older ones whose fate depends on the review history they hold.
 *
 * Only snapshots inside the age limit, and only while the count limit leaves
 * room beyond the newest two, can be kept for their history, so only those
 * are worth asking the database about.
 */
export function snapshotsKeptForHistory(
  snapshots: readonly RetentionSnapshot[],
  limits: RetentionLimits,
) {
  const cutoff = ageCutoff(limits);
  const [, previous, ...older] = snapshots
    .filter((snapshot) => !isRetired(snapshot))
    .sort((left, right) => right.version - left.version);
  return {
    previous,
    candidates:
      limits.retentionSnapshots > 2
        ? older.filter(({ createdAt }) => createdAt >= cutoff)
        : [],
  };
}

/** The oldest creation time the age limit still keeps. */
function ageCutoff(limits: RetentionLimits) {
  return new Date(
    (limits.now ?? new Date()).getTime() - limits.retentionDays * 86_400_000,
  );
}

/**
 * Chooses the snapshots of one pull request retention deletes, oldest first,
 * with any a previous sweep left half-deleted ahead of them.
 *
 * The newest snapshot is always kept: it is what reviewers read. Older ones
 * are kept only while something still reads them:
 * - the previous snapshot, which marks units new or updated since it;
 * - snapshots in `needed`, which hold review history no newer snapshot
 *   repeats (see {@link snapshotsHoldingReviewHistory}).
 *
 * The repository's age and count limits stay upper bounds: nothing older than
 * the age limit survives except the newest, and when more snapshots are
 * needed than the count allows, the most recent of them are kept.
 */
export function prunableSnapshotIds(
  snapshots: readonly RetentionSnapshot[],
  limits: RetentionLimits & { needed: ReadonlySet<string> },
) {
  const cutoff = ageCutoff(limits);
  const published = snapshots
    .filter((snapshot) => !isRetired(snapshot))
    .sort((left, right) => right.version - left.version);
  let room = Math.max(0, limits.retentionSnapshots - 1);
  const prunable: string[] = [];
  for (const [index, snapshot] of published.slice(1).entries()) {
    const wanted =
      snapshot.createdAt >= cutoff &&
      (index === 0 || limits.needed.has(snapshot.id));
    if (wanted && room > 0) room -= 1;
    else prunable.push(snapshot.id);
  }
  return [
    ...snapshots.filter(isRetired).map(({ id }) => id),
    ...prunable.reverse(),
  ];
}

/**
 * Finds which candidate snapshots hold review history that would be lost
 * with them.
 *
 * - **Re-review detection.** A unit that changed in a revision is marked
 *   "changed since your sign-off" when the reviewer holds an active sign-off
 *   on the same stable key in any earlier snapshot (`priorSignOffOfUnit`).
 *   That only needs one such snapshot per reviewer and stable key, so the
 *   most recent one before the newest is kept. Nothing older is needed when
 *   the newest snapshot carries that sign-off forward unchanged: it becomes
 *   that snapshot itself once a newer revision arrives.
 * - **Published comments.** The comment ledger finds who wrote a provider
 *   comment through the unit it was recorded on, in any revision.
 * - **AI runs.** Review runs, repository reports and question threads are
 *   listed across revisions and belong to the snapshot they ran on.
 */
async function snapshotsHoldingReviewHistory(
  tx: Transaction,
  scope: {
    pullRequestId: string;
    newestId: string;
    scannedIds: string[];
    candidateIds: string[];
  },
) {
  const newestUnits = alias(reviewUnits, "newest_unit");
  const newestSignOffs = alias(signOffs, "newest_sign_off");
  const carriedIntoNewest = tx
    .select({ id: newestSignOffs.id })
    .from(newestUnits)
    .innerJoin(newestSignOffs, eq(newestSignOffs.unitId, newestUnits.id))
    .where(
      and(
        eq(newestUnits.snapshotId, scope.newestId),
        eq(newestUnits.stableKey, reviewUnits.stableKey),
        not(newestUnits.requiresReReview),
        eq(newestSignOffs.userId, signOffs.userId),
        isNull(newestSignOffs.invalidatedAt),
      ),
    );
  // One transaction runs one statement at a time, so these run in turn.
  const signedOff = await tx
    .selectDistinctOn([signOffs.userId, reviewUnits.stableKey], {
      snapshotId: reviewUnits.snapshotId,
    })
    .from(reviewUnits)
    .innerJoin(reviewSnapshots, eq(reviewSnapshots.id, reviewUnits.snapshotId))
    .innerJoin(signOffs, eq(signOffs.unitId, reviewUnits.id))
    .where(
      and(
        inArray(reviewUnits.snapshotId, scope.scannedIds),
        isNull(signOffs.invalidatedAt),
        notExists(carriedIntoNewest),
      ),
    )
    .orderBy(
      signOffs.userId,
      reviewUnits.stableKey,
      desc(reviewSnapshots.version),
    );
  const commented = await tx
    .selectDistinct({ snapshotId: reviewUnits.snapshotId })
    .from(reviewComments)
    .innerJoin(reviewUnits, eq(reviewUnits.id, reviewComments.unitId))
    .where(inArray(reviewUnits.snapshotId, scope.candidateIds));
  const ran = await tx
    .selectDistinct({ snapshotId: aiJobs.snapshotId })
    .from(aiJobs)
    .where(
      and(
        eq(aiJobs.pullRequestId, scope.pullRequestId),
        inArray(aiJobs.snapshotId, scope.candidateIds),
        isNull(aiJobs.parentJobId),
      ),
    );
  return new Set(
    [...signedOff, ...commented, ...ran].map(({ snapshotId }) => snapshotId),
  );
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

/**
 * The advisory lock that serializes a pull request's snapshot publication.
 *
 * A monitored repository branch publishes under its review subject's external
 * id; a pull request under its repository and number.
 */
function publicationLockKey(scope: RetentionScope) {
  return scope.pullRequestExternalId.startsWith("repository-branch:")
    ? scope.pullRequestExternalId
    : `${scope.repositoryId}:${scope.pullRequestNumber}`;
}

/**
 * Summarizes what the decision to delete a snapshot depends on, so a sweep
 * deletes it only if none of it changed since the decision.
 *
 * Whether a snapshot is needed depends on the whole pull request: a newer
 * sign-off withdrawn can leave an older snapshot holding the only one, and a
 * comment or AI run on another snapshot can change which snapshots the count
 * limit leaves room for. So besides the snapshot's own active sign-offs this
 * covers the newest snapshot, the pull request's active sign-off count and
 * latest withdrawal, and its comments and AI runs.
 */
async function keepReasonsFingerprint(
  tx: Transaction,
  scope: { pullRequestId: string; snapshotId: string },
) {
  const snapshotUnits = tx
    .select({ id: reviewUnits.id })
    .from(reviewUnits)
    .where(eq(reviewUnits.snapshotId, scope.snapshotId));
  const pullRequestUnits = tx
    .select({ id: reviewUnits.id })
    .from(reviewUnits)
    .innerJoin(reviewSnapshots, eq(reviewSnapshots.id, reviewUnits.snapshotId))
    .where(
      and(
        eq(reviewSnapshots.pullRequestId, scope.pullRequestId),
        gt(reviewSnapshots.version, 0),
      ),
    );
  const [newest] = await tx
    .select({ id: reviewSnapshots.id })
    .from(reviewSnapshots)
    .where(
      and(
        eq(reviewSnapshots.pullRequestId, scope.pullRequestId),
        gt(reviewSnapshots.version, 0),
      ),
    )
    .orderBy(desc(reviewSnapshots.version))
    .limit(1);
  const [own] = await tx
    .select({
      ids: sql<string>`md5(coalesce(string_agg(${signOffs.id}::text, ',' order by ${signOffs.id}), ''))`,
    })
    .from(signOffs)
    .where(
      and(
        inArray(signOffs.unitId, snapshotUnits),
        isNull(signOffs.invalidatedAt),
      ),
    );
  const [signedOff] = await tx
    .select({
      active: sql<number>`count(*) filter (where ${signOffs.invalidatedAt} is null)::int`,
      lastWithdrawn: sql<string | null>`max(${signOffs.invalidatedAt})::text`,
    })
    .from(signOffs)
    .where(inArray(signOffs.unitId, pullRequestUnits));
  const [commented] = await tx
    .select({ count: sql<number>`count(*)::int` })
    .from(reviewComments)
    .where(inArray(reviewComments.unitId, pullRequestUnits));
  const [ran] = await tx
    .select({ count: sql<number>`count(*)::int` })
    .from(aiJobs)
    .where(
      and(
        eq(aiJobs.pullRequestId, scope.pullRequestId),
        isNull(aiJobs.parentJobId),
      ),
    );
  return [
    newest?.id,
    own?.ids,
    signedOff?.active,
    signedOff?.lastWithdrawn,
    commented?.count,
    ran?.count,
  ].join("|");
}

/** The next snapshot one pull request's retention would delete, if any. */
interface PlannedDeletion {
  snapshotId: string;
  /** Set when an earlier sweep retired the snapshot already. */
  retired: boolean;
  /** What made the snapshot unnecessary, to check again before retiring it. */
  fingerprint?: string;
  /** Whether the pull request has more snapshots to delete after this one. */
  more: boolean;
}

/**
 * Chooses the next snapshot one pull request's retention deletes.
 *
 * It runs in a repeatable-read transaction without the publication lock, so
 * the fingerprint describes exactly the review state the decision saw.
 */
async function planNextDeletion(
  tx: Transaction,
  scope: RetentionScope,
): Promise<PlannedDeletion | undefined> {
  const snapshots = await tx
    .select({
      id: reviewSnapshots.id,
      version: reviewSnapshots.version,
      createdAt: reviewSnapshots.createdAt,
    })
    .from(reviewSnapshots)
    .where(eq(reviewSnapshots.pullRequestId, scope.pullRequestId));
  const retired = snapshots.filter(isRetired);
  const [first] = retired;
  if (first) {
    return { snapshotId: first.id, retired: true, more: true };
  }
  const newest = snapshots.reduce<RetentionSnapshot | undefined>(
    (latest, snapshot) =>
      !latest || snapshot.version > latest.version ? snapshot : latest,
    undefined,
  );
  const { previous, candidates } = snapshotsKeptForHistory(snapshots, scope);
  const needed =
    newest && candidates.length > 0
      ? await snapshotsHoldingReviewHistory(tx, {
          pullRequestId: scope.pullRequestId,
          newestId: newest.id,
          scannedIds: [previous, ...candidates].flatMap((snapshot) =>
            snapshot ? [snapshot.id] : [],
          ),
          candidateIds: candidates.map(({ id }) => id),
        })
      : new Set<string>();
  const [snapshotId, ...rest] = prunableSnapshotIds(snapshots, {
    ...scope,
    needed,
  });
  if (!snapshotId) return undefined;
  return {
    snapshotId,
    retired: false,
    fingerprint: await keepReasonsFingerprint(tx, {
      pullRequestId: scope.pullRequestId,
      snapshotId,
    }),
    more: rest.length > 0,
  };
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
 * turns.
 */
export async function pruneExpiredReviewSnapshots(
  db: Database,
  repositoryId?: string,
  deadline = Date.now() + DEFAULT_SWEEP_MILLISECONDS,
  {
    deletionStatementMilliseconds = DELETION_STATEMENT_MILLISECONDS,
  }: { deletionStatementMilliseconds?: number } = {},
): Promise<RetentionSweep> {
  /**
   * Runs one unit of work in a transaction that cannot outlive the deadline.
   *
   * A statement that reaches its own limit before the deadline fails with
   * its timeout, for the caller to handle; only the deadline ends the sweep.
   */
  const bounded = async <T>(
    work: (tx: Transaction) => Promise<T>,
    options: {
      lockKey?: string;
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
          await tx.execute(
            sql`select set_config('statement_timeout', ${`${statementMilliseconds}ms`}, true), set_config('transaction_timeout', ${`${remainingMilliseconds + TRANSACTION_GRACE_MILLISECONDS}ms`}, true)`,
          );
          if (options.lockKey) {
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
  /**
   * Runs the deletion steps of one snapshot. A retired snapshot needs no
   * publication lock, but each step claims the snapshot, and a sweep that
   * finds another deleting it leaves the snapshot to that one. Only batched
   * steps, which shrink when they time out, run under the deletion limit.
   */
  const deletionSteps =
    (snapshotId: string): SnapshotDeletionStep =>
    (work, { batched = false } = {}) =>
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
        batched ? { statementMilliseconds: deletionStatementMilliseconds } : {},
      );

  let deleted = 0;
  let stalled = false;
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
          // may have arrived. Retire it only if nothing it was judged on
          // changed.
          const retired = await bounded(
            async (tx) => {
              // Lock the row before reading anything. A comment or wait that
              // holds the snapshot published either committed before this
              // lock, and the fingerprint sees it, or waits for retirement
              // and is refused.
              await tx
                .select({ id: reviewSnapshots.id })
                .from(reviewSnapshots)
                .where(eq(reviewSnapshots.id, plan.snapshotId))
                .for("update");
              const fingerprint = await keepReasonsFingerprint(tx, {
                pullRequestId: current.pullRequestId,
                snapshotId: plan.snapshotId,
              });
              if (fingerprint !== plan.fingerprint) return false;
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
            deletionSteps(plan.snapshotId),
            plan.snapshotId,
          )
        ) {
          deleted += 1;
        }
        stalledPullRequests.delete(current.pullRequestId);
        if (plan.more) scopes.push(current);
      } catch (cause) {
        // Another sweep is deleting this snapshot; it finishes the pull
        // request's backlog too.
        if (cause instanceof SnapshotBusy) continue;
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
    // finished has committed, and the next sweep resumes from there.
    if (cause instanceof SweepDeadlineReached) return { deleted, more: true };
    throw cause;
  }
  return { deleted, more: stalled };
}
