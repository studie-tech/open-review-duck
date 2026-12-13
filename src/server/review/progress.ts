import { and, desc, eq, inArray, isNull, sql } from "drizzle-orm";
import {
  reviewSnapshots,
  reviewUnits,
  signOffs,
  snapshotFiles,
} from "@/drizzle/schema";
import type { db as database } from "~/server/db";

type Database = Pick<typeof database, "select">;

/** One snapshot's reviewable units and a reviewer's progress through them. */
export interface SnapshotReviewProgress {
  /** Units a reviewer signs off, which excludes whole-file units. */
  total: number;
  /** Units the reviewer has an active sign-off on. */
  signed: number;
  /** Signed units whose sign-off predates the unit, carried from a revision. */
  carried: number;
  /** Units a later revision changed after they were first reviewed. */
  changed: number;
  /** Files that contain at least one reviewable unit. */
  reviewableFiles: number;
}

/** Finds the newest snapshot of each pull request that has one. */
export async function latestReviewSnapshots(
  db: Pick<typeof database, "selectDistinctOn">,
  pullRequestIds: readonly string[],
) {
  if (pullRequestIds.length === 0) return [];
  return db
    .selectDistinctOn([reviewSnapshots.pullRequestId], {
      id: reviewSnapshots.id,
      pullRequestId: reviewSnapshots.pullRequestId,
    })
    .from(reviewSnapshots)
    .where(inArray(reviewSnapshots.pullRequestId, [...pullRequestIds]))
    .orderBy(reviewSnapshots.pullRequestId, desc(reviewSnapshots.version));
}

/**
 * Counts each snapshot's reviewable units and one reviewer's progress through
 * them, keyed by snapshot.
 *
 * Postgres returns one row per snapshot, and every unit column it reads is in
 * the partial review_unit_progress_idx, so the wide unit rows are never
 * fetched. Snapshots without reviewable units are absent from the result.
 */
export async function snapshotReviewProgress(
  db: Database,
  userId: string,
  snapshotIds: readonly string[],
) {
  const progress = new Map<string, SnapshotReviewProgress>();
  if (snapshotIds.length === 0) return progress;
  const rows = await db
    .select({
      snapshotId: reviewUnits.snapshotId,
      total: sql<number>`count(distinct ${reviewUnits.id})`.mapWith(Number),
      signed: sql<number>`count(distinct ${signOffs.unitId})`.mapWith(Number),
      carried:
        sql<number>`count(distinct ${signOffs.unitId}) filter (where ${signOffs.signedOffAt} < ${reviewUnits.createdAt})`.mapWith(
          Number,
        ),
      changed:
        sql<number>`count(distinct ${reviewUnits.id}) filter (where ${reviewUnits.requiresReReview})`.mapWith(
          Number,
        ),
      reviewableFiles:
        sql<number>`count(distinct ${reviewUnits.snapshotFileId})`.mapWith(
          Number,
        ),
    })
    .from(reviewUnits)
    .leftJoin(
      signOffs,
      and(
        eq(signOffs.unitId, reviewUnits.id),
        eq(signOffs.userId, userId),
        isNull(signOffs.invalidatedAt),
      ),
    )
    .where(
      and(
        inArray(reviewUnits.snapshotId, [...snapshotIds]),
        // Spelled as a literal so the planner can match the partial index.
        sql`${reviewUnits.kind} <> 'file'`,
      ),
    )
    .groupBy(reviewUnits.snapshotId);
  for (const { snapshotId, ...counts } of rows) {
    progress.set(snapshotId, counts);
  }
  return progress;
}

/** Counts every file of each snapshot, reviewable or not, keyed by snapshot. */
export async function snapshotFileCounts(
  db: Database,
  snapshotIds: readonly string[],
) {
  if (snapshotIds.length === 0) return new Map<string, number>();
  const rows = await db
    .select({
      snapshotId: snapshotFiles.snapshotId,
      files: sql<number>`count(*)`.mapWith(Number),
    })
    .from(snapshotFiles)
    .where(inArray(snapshotFiles.snapshotId, [...snapshotIds]))
    .groupBy(snapshotFiles.snapshotId);
  return new Map(rows.map(({ snapshotId, files }) => [snapshotId, files]));
}
