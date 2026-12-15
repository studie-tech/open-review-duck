import {
  and,
  desc,
  eq,
  gt,
  inArray,
  isNull,
  lt,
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
  retireSnapshot,
  type SnapshotDeletionStep,
} from "./snapshot-deletion";

type Database = typeof database;
type Transaction = Parameters<Parameters<Database["transaction"]>[0]>[0];

/**
 * How long a sweep runs when its caller sets no deadline.
 *
 * A sweep after a synchronization or a settings change must not hold its
 * request for as long as a large backlog would take; the daily maintenance
 * run and later synchronizations continue where it stops.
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

/** Reports whether PostgreSQL cancelled a statement at its statement timeout. */
function isStatementTimeout(cause: unknown) {
  for (
    let current: unknown = cause, depth = 0;
    current && typeof current === "object" && depth < 4;
    current = (current as { cause?: unknown }).cause, depth++
  ) {
    if ((current as { code?: unknown }).code === "57014") return true;
  }
  return false;
}

/** Raised before a transaction would start after the sweep's deadline. */
class SweepDeadlineReached extends Error {}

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

/** Lists the snapshots one pull request's retention would delete now. */
async function plannedDeletions(
  tx: Transaction,
  scope: RetentionScope,
): Promise<string[]> {
  const snapshots = await tx
    .select({
      id: reviewSnapshots.id,
      version: reviewSnapshots.version,
      createdAt: reviewSnapshots.createdAt,
    })
    .from(reviewSnapshots)
    .where(eq(reviewSnapshots.pullRequestId, scope.pullRequestId));
  const newest = snapshots
    .filter((snapshot) => !isRetired(snapshot))
    .reduce<RetentionSnapshot | undefined>(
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
  return prunableSnapshotIds(snapshots, { ...scope, needed });
}

/**
 * Sweeps the snapshots retention no longer keeps, for every repository or
 * one selected repository, and returns how many it deleted.
 *
 * Work is bounded by the deadline, not by a number of snapshots, and shared
 * out in turns: each pull request loses one snapshot per turn, those with the
 * largest backlog first, so one pull request with a hundred expired
 * snapshots cannot starve the rest. Every step commits on its own, so the
 * next sweep resumes exactly where this one stopped.
 */
export async function pruneExpiredReviewSnapshots(
  db: Database,
  repositoryId?: string,
  deadline = Date.now() + DEFAULT_SWEEP_MILLISECONDS,
) {
  /** Runs one unit of work in a transaction that cannot outlive the deadline. */
  const bounded = <T>(
    work: (tx: Transaction) => Promise<T>,
    lockKey?: string,
  ) => {
    const remainingMilliseconds = deadline - Date.now();
    if (remainingMilliseconds <= 0) throw new SweepDeadlineReached();
    return db.transaction(async (tx) => {
      await tx.execute(
        sql`select set_config('statement_timeout', ${`${remainingMilliseconds}ms`}, true)`,
      );
      if (lockKey) {
        await tx.execute(
          sql`select pg_advisory_xact_lock(hashtext(${lockKey}))`,
        );
      }
      return work(tx);
    });
  };

  const boundaries = db
    .select({
      pullRequestId: reviewSnapshots.pullRequestId,
      published:
        sql<number>`count(*) filter (where ${reviewSnapshots.version} > 0)`.as(
          "published",
        ),
      retired:
        sql<number>`count(*) filter (where ${reviewSnapshots.version} <= 0)`.as(
          "retired",
        ),
      oldestCreatedAt: sql<Date>`min(${reviewSnapshots.createdAt})`.as(
        "oldest_created_at",
      ),
    })
    .from(reviewSnapshots)
    .where(
      repositoryId
        ? inArray(
            reviewSnapshots.pullRequestId,
            db
              .select({ id: pullRequests.id })
              .from(pullRequests)
              .where(eq(pullRequests.repositoryId, repositoryId)),
          )
        : undefined,
    )
    .groupBy(reviewSnapshots.pullRequestId)
    .as("snapshot_boundaries");
  let deleted = 0;
  try {
    // Postgres narrows the walk to pull requests that can lose a snapshot at
    // all: one with a deletion to finish, one with history beyond the newest
    // two, or one whose previous snapshot is past either limit.
    const scopes: RetentionScope[] = await db
      .select({
        repositoryId: repositories.id,
        pullRequestId: pullRequests.id,
        pullRequestNumber: pullRequests.number,
        pullRequestExternalId: pullRequests.externalId,
        retentionDays: repositories.sourceRetentionDays,
        retentionSnapshots: repositories.sourceRetentionSnapshots,
      })
      .from(repositories)
      .innerJoin(pullRequests, eq(pullRequests.repositoryId, repositories.id))
      .innerJoin(boundaries, eq(boundaries.pullRequestId, pullRequests.id))
      .where(
        and(
          repositoryId ? eq(repositories.id, repositoryId) : undefined,
          or(
            gt(boundaries.retired, 0),
            gt(boundaries.published, 2),
            and(
              gt(boundaries.published, 1),
              or(
                gt(boundaries.published, repositories.sourceRetentionSnapshots),
                lt(
                  boundaries.oldestCreatedAt,
                  sql`now() - ${repositories.sourceRetentionDays} * interval '24 hours'`,
                ),
              ),
            ),
          ),
        ),
      )
      .orderBy(
        desc(boundaries.retired),
        desc(boundaries.published),
        pullRequests.id,
      );
    for (let scope = scopes.shift(); scope; scope = scopes.shift()) {
      const lockKey = publicationLockKey(scope);
      /** Runs one deletion step under the pull request's publication lock. */
      const step: SnapshotDeletionStep = (work) => bounded(work, lockKey);
      // Planning and retiring share one transaction under the lock sign-off
      // writes also take, so no review can land on a snapshot between the
      // decision to delete it and the moment it leaves every read.
      const turn = await step(async (tx) => {
        const [snapshotId, ...rest] = await plannedDeletions(tx, scope);
        if (snapshotId) await retireSnapshot(tx, snapshotId);
        return { snapshotId, more: rest.length > 0 };
      });
      if (!turn.snapshotId) continue;
      if (await deleteReviewSnapshot(step, turn.snapshotId)) deleted += 1;
      if (turn.more) scopes.push(scope);
    }
  } catch (cause) {
    // The deadline stops the sweep between or inside steps; every step that
    // finished has committed, and the next sweep resumes from there.
    if (cause instanceof SweepDeadlineReached || isStatementTimeout(cause)) {
      return deleted;
    }
    throw cause;
  }
  return deleted;
}
