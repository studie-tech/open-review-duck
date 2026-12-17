import type { db as database } from "~/server/db";
import { snapshotReviewProgress } from "./progress";

type Database = Pick<typeof database, "select" | "execute">;

/** Counts only visible review units and their active user sign-offs. */
export async function reviewCompletionCounts(
  db: Database,
  snapshotId: string,
  userId: string,
) {
  const progress = (await snapshotReviewProgress(db, userId, [snapshotId])).get(
    snapshotId,
  );
  return { total: progress?.total ?? 0, signed: progress?.signed ?? 0 };
}
