import { and, desc, eq, gt, sql } from "drizzle-orm";
import { reviewSnapshots } from "@/drizzle/schema";
import type { db as database } from "~/server/db";

type Reader = Pick<typeof database, "select" | "query">;

/**
 * Finds a pull request's newest published snapshot.
 *
 * Retention hides a snapshot it is deleting by negating its version, so an
 * archived review can have retired snapshots and no published one.
 */
export async function latestPublishedSnapshot(
  db: Reader,
  pullRequestId: string,
) {
  return db.query.reviewSnapshots.findFirst({
    where: and(
      eq(reviewSnapshots.pullRequestId, pullRequestId),
      gt(reviewSnapshots.version, 0),
    ),
    orderBy: [desc(reviewSnapshots.version)],
  });
}

/**
 * The version a new snapshot of a pull request takes: above every snapshot
 * it has, retired ones included, so it never meets one when it is retired in
 * turn.
 */
export async function nextSnapshotVersion(db: Reader, pullRequestId: string) {
  const [row] = await db
    .select({
      version:
        sql<number>`coalesce(max(abs(${reviewSnapshots.version})), 0)`.mapWith(
          Number,
        ),
    })
    .from(reviewSnapshots)
    .where(eq(reviewSnapshots.pullRequestId, pullRequestId));
  return (row?.version ?? 0) + 1;
}
