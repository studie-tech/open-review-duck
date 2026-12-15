import { and, eq, inArray } from "drizzle-orm";
import {
  aiJobs,
  pullRequests,
  repositories,
  reviewComments,
  reviewSessions,
  reviewSnapshots,
  reviewUnits,
  reviewWaits,
  signOffs,
} from "@/drizzle/schema";
import type { db as database } from "~/server/db";
import { publishedSnapshot } from "~/server/review/published-snapshots";
import { snapshotDependencies } from "~/server/review/unit-dependencies";

type Database = typeof database;

/** Exports all repository-scoped review records without credentials or secrets. */
export async function exportRepositoryReviewData(
  db: Database,
  repositoryId: string,
) {
  const repository = await db.query.repositories.findFirst({
    where: eq(repositories.id, repositoryId),
  });
  if (!repository) return undefined;

  const repositoryPullRequests = await db
    .select()
    .from(pullRequests)
    .where(eq(pullRequests.repositoryId, repositoryId));
  const pullRequestIds = repositoryPullRequests.map(({ id }) => id);
  const snapshots = pullRequestIds.length
    ? await db
        .select()
        .from(reviewSnapshots)
        .where(
          and(
            inArray(reviewSnapshots.pullRequestId, pullRequestIds),
            publishedSnapshot(),
          ),
        )
    : [];
  const snapshotIds = snapshots.map(({ id }) => id);
  const units = snapshotIds.length
    ? await db
        .select()
        .from(reviewUnits)
        .where(inArray(reviewUnits.snapshotId, snapshotIds))
    : [];
  const unitIds = units.map(({ id }) => id);

  const [dependencies, signOffRecords, comments, waits, sessions, jobs] =
    await Promise.all([
      exportedDependencies(db, snapshotIds, units),
      unitIds.length
        ? db.select().from(signOffs).where(inArray(signOffs.unitId, unitIds))
        : [],
      unitIds.length
        ? db
            .select()
            .from(reviewComments)
            .where(inArray(reviewComments.unitId, unitIds))
        : [],
      unitIds.length
        ? db
            .select()
            .from(reviewWaits)
            .where(inArray(reviewWaits.unitId, unitIds))
        : [],
      pullRequestIds.length
        ? db
            .select()
            .from(reviewSessions)
            .where(inArray(reviewSessions.pullRequestId, pullRequestIds))
        : [],
      pullRequestIds.length
        ? db
            .select()
            .from(aiJobs)
            .where(inArray(aiJobs.pullRequestId, pullRequestIds))
        : [],
    ]);

  return {
    exportedAt: new Date(),
    repository,
    pullRequests: repositoryPullRequests,
    snapshots,
    units,
    dependencies,
    signOffs: signOffRecords,
    comments,
    waits,
    sessions,
    aiJobs: jobs,
  };
}

/** Lists every unit dependency of the snapshots as one row an edge. */
async function exportedDependencies(
  db: Database,
  snapshotIds: readonly string[],
  units: readonly (typeof reviewUnits.$inferSelect)[],
) {
  const unitsBySnapshot = new Map<string, (typeof units)[number][]>();
  for (const unit of units) {
    const snapshotUnits = unitsBySnapshot.get(unit.snapshotId);
    if (snapshotUnits) snapshotUnits.push(unit);
    else unitsBySnapshot.set(unit.snapshotId, [unit]);
  }
  const rows: { unitId: string; dependencyId: string }[] = [];
  for (const snapshotId of snapshotIds) {
    const snapshotUnits = unitsBySnapshot.get(snapshotId);
    if (!snapshotUnits) continue;
    const dependencies = await snapshotDependencies(
      db,
      snapshotId,
      snapshotUnits,
    );
    for (const edge of dependencies.edges()) rows.push(edge);
  }
  return rows;
}
