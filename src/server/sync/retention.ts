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

/**
 * Reports whether PostgreSQL stopped work at one of the sweep's timeouts: a
 * statement cancelled at `statement_timeout`, or a session ended at
 * `transaction_timeout`.
 */
function isTimeout(cause: unknown) {
  for (
    let current: unknown = cause, depth = 0;
    current && typeof current === "object" && depth < 4;
    current = (current as { cause?: unknown }).cause, depth++
  ) {
    const { code } = current as { code?: unknown };
    if (code === "57014" || code === "25P04") return true;
  }
  return false;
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
 * Summarizes what could make a snapshot worth keeping: the pull request's
 * newest snapshot, and the active sign-offs, comments and AI runs on the
 * snapshot. A sweep deletes a snapshot only if this has not changed since it
 * decided to.
 */
async function keepReasonsFingerprint(
  tx: Transaction,
  scope: { pullRequestId: string; snapshotId: string },
) {
  const snapshotUnits = tx
    .select({ id: reviewUnits.id })
    .from(reviewUnits)
    .where(eq(reviewUnits.snapshotId, scope.snapshotId));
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
  const [signedOff] = await tx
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
  const [commented] = await tx
    .select({ count: sql<number>`count(*)::int` })
    .from(reviewComments)
    .where(inArray(reviewComments.unitId, snapshotUnits));
  const [ran] = await tx
    .select({ count: sql<number>`count(*)::int` })
    .from(aiJobs)
    .where(
      and(eq(aiJobs.snapshotId, scope.snapshotId), isNull(aiJobs.parentJobId)),
    );
  return [newest?.id, signedOff?.ids, commented?.count, ran?.count].join("|");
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

/**
 * Sweeps the snapshots retention no longer keeps, for every repository or
 * one selected repository, and returns how many it deleted.
 *
 * Work is bounded by the deadline, not by a number of snapshots, and shared
 * out in turns: each pull request loses one snapshot per turn, so one pull
 * request with a hundred expired snapshots cannot starve the rest. A turn
 * decides without any lock, then takes the publication lock only to check
 * that nothing changed and retire the snapshot; the deletion itself runs
 * unlocked, because a retired snapshot is out of every read and refuses
 * writes. Every step commits on its own, so the next sweep resumes exactly
 * where this one stopped.
 */
export async function pruneExpiredReviewSnapshots(
  db: Database,
  repositoryId?: string,
  deadline = Date.now() + DEFAULT_SWEEP_MILLISECONDS,
) {
  /** Runs one unit of work in a transaction that cannot outlive the deadline. */
  const bounded = async <T>(
    work: (tx: Transaction) => Promise<T>,
    options: { lockKey?: string; repeatableRead?: boolean } = {},
  ) => {
    const remainingMilliseconds = deadline - Date.now();
    if (remainingMilliseconds <= 0) throw new SweepDeadlineReached();
    try {
      return await db.transaction(
        async (tx) => {
          await tx.execute(
            sql`select set_config('statement_timeout', ${`${remainingMilliseconds}ms`}, true), set_config('transaction_timeout', ${`${remainingMilliseconds + TRANSACTION_GRACE_MILLISECONDS}ms`}, true)`,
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
      if (isTimeout(cause) || Date.now() >= deadline) {
        throw new SweepDeadlineReached();
      }
      throw cause;
    }
  };
  /** Runs one deletion step; a retired snapshot needs no lock. */
  const step: SnapshotDeletionStep = (work) => bounded(work);

  let deleted = 0;
  try {
    const scopes = await sweepScopes(db, repositoryId);
    const replanned = new Set<string>();
    for (let scope = scopes.shift(); scope; scope = scopes.shift()) {
      const current = scope;
      const plan = await bounded((tx) => planNextDeletion(tx, current), {
        repeatableRead: true,
      });
      if (!plan) continue;
      if (!plan.retired) {
        // Planning ran without the lock, so a reviewer may have signed off,
        // commented or run AI on the snapshot since, or a newer snapshot may
        // have arrived. Retire it only if nothing it was judged on changed.
        const retired = await bounded(
          async (tx) => {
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
      if (await deleteReviewSnapshot(step, plan.snapshotId)) deleted += 1;
      if (plan.more) scopes.push(current);
    }
  } catch (cause) {
    // The deadline stops the sweep between or inside steps; every step that
    // finished has committed, and the next sweep resumes from there.
    if (cause instanceof SweepDeadlineReached) return deleted;
    throw cause;
  }
  return deleted;
}
