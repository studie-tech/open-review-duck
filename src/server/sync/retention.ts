import { and, asc, eq, gt, inArray, lt, or, sql } from "drizzle-orm";
import { pullRequests, repositories, reviewSnapshots } from "@/drizzle/schema";
import type { db as database } from "~/server/db";

type Database = typeof database;
type Transaction = Parameters<Parameters<Database["transaction"]>[0]>[0];

interface SnapshotRetentionCandidate {
  id: string;
  createdAt: Date;
}

/** Selects snapshots outside either retention boundary, preserving an active snapshot. */
export function expiredSnapshotIds(
  snapshots: SnapshotRetentionCandidate[],
  input: {
    retentionDays: number;
    retentionSnapshots: number;
    retainedSnapshotId: string;
    now?: Date;
  },
) {
  const cutoff = new Date(
    (input.now ?? new Date()).getTime() - input.retentionDays * 86_400_000,
  );
  const countExpired = new Set(
    snapshots
      .slice(0, Math.max(0, snapshots.length - input.retentionSnapshots))
      .map(({ id }) => id),
  );
  return snapshots.flatMap((snapshot) =>
    snapshot.id !== input.retainedSnapshotId &&
    (snapshot.createdAt < cutoff || countExpired.has(snapshot.id))
      ? [snapshot.id]
      : [],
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

/**
 * Deletes the oldest snapshot of one pull request that its repository's age
 * and count boundaries no longer keep, and reports how many more remain.
 *
 * Each snapshot cascades through every unit it owns, so deleting one per
 * transaction keeps the work bounded and lets a deadline stop between them.
 */
async function pruneOldestExpiredSnapshot(
  tx: Transaction,
  scope: {
    pullRequestId: string;
    retentionDays: number;
    retentionSnapshots: number;
  },
) {
  const snapshots = await tx.query.reviewSnapshots.findMany({
    columns: { id: true, createdAt: true, version: true },
    where: eq(reviewSnapshots.pullRequestId, scope.pullRequestId),
    orderBy: [asc(reviewSnapshots.createdAt)],
  });
  const retained = snapshots.reduce<(typeof snapshots)[number] | undefined>(
    (latest, snapshot) =>
      !latest || snapshot.version > latest.version ? snapshot : latest,
    undefined,
  );
  if (!retained) return { deleted: 0, remaining: 0 };
  const [oldest, ...remaining] = expiredSnapshotIds(snapshots, {
    ...scope,
    retainedSnapshotId: retained.id,
  });
  if (!oldest) return { deleted: 0, remaining: 0 };
  await tx.delete(reviewSnapshots).where(eq(reviewSnapshots.id, oldest));
  return { deleted: 1, remaining: remaining.length };
}

/** Sweeps expired source snapshots for every repository or one selected repository. */
export async function pruneExpiredReviewSnapshots(
  db: Database,
  repositoryId?: string,
  deadline?: number,
) {
  const boundaries = db
    .select({
      pullRequestId: reviewSnapshots.pullRequestId,
      snapshotCount: sql<number>`count(*)`.as("snapshot_count"),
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
  // Every scope below costs transactions that take an advisory lock, so
  // Postgres narrows the walk to the pull requests that can lose a snapshot at
  // all: one outside the age boundary, or one beyond the count boundary.
  const scopes = await db
    .select({
      repositoryId: repositories.id,
      pullRequestId: pullRequests.id,
      pullRequestNumber: pullRequests.number,
      retentionDays: repositories.sourceRetentionDays,
      retentionSnapshots: repositories.sourceRetentionSnapshots,
    })
    .from(repositories)
    .innerJoin(pullRequests, eq(pullRequests.repositoryId, repositories.id))
    .innerJoin(boundaries, eq(boundaries.pullRequestId, pullRequests.id))
    .where(
      and(
        repositoryId ? eq(repositories.id, repositoryId) : undefined,
        // The newest snapshot is always kept, so a pull request with only one
        // can never lose it, however old it is.
        gt(boundaries.snapshotCount, 1),
        or(
          gt(boundaries.snapshotCount, repositories.sourceRetentionSnapshots),
          lt(
            boundaries.oldestCreatedAt,
            sql`now() - ${repositories.sourceRetentionDays} * interval '24 hours'`,
          ),
        ),
      ),
    );
  let deleted = 0;
  for (const scope of scopes) {
    for (let more = true; more; ) {
      const remainingMilliseconds = deadline
        ? Math.max(0, deadline - Date.now())
        : undefined;
      if (remainingMilliseconds === 0) return deleted;
      try {
        const outcome = await db.transaction(async (tx) => {
          if (remainingMilliseconds !== undefined) {
            await tx.execute(
              sql`select set_config('statement_timeout', ${`${remainingMilliseconds}ms`}, true)`,
            );
          }
          await tx.execute(
            sql`select pg_advisory_xact_lock(hashtext(${`${scope.repositoryId}:${scope.pullRequestNumber}`}))`,
          );
          return pruneOldestExpiredSnapshot(tx, scope);
        });
        deleted += outcome.deleted;
        more = outcome.remaining > 0;
      } catch (cause) {
        // The timeout is the deadline itself, so the sweep stops with what it
        // has deleted and the next run continues from there.
        if (deadline !== undefined && isStatementTimeout(cause)) return deleted;
        throw cause;
      }
    }
  }
  return deleted;
}
