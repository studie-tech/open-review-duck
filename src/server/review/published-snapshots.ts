import { TRPCError } from "@trpc/server";
import { type AnyColumn, eq, gt, inArray } from "drizzle-orm";
import { reviewSnapshots, reviewUnits } from "@/drizzle/schema";
import type { db as database } from "~/server/db";

type Database = typeof database;
type Transaction = Parameters<Parameters<Database["transaction"]>[0]>[0];

/** What a reviewer reads when a write names a revision retention is deleting. */
export const RETIRED_SNAPSHOT_MESSAGE =
  "This revision is no longer available. Refresh to review the current one.";

/**
 * Keeps a read to published snapshots.
 *
 * Retention retires a snapshot by negating its version before deleting it in
 * steps, so a read that takes the previous snapshot, or any snapshot older
 * than another, must not pick one that is half deleted.
 */
export function publishedSnapshot(
  snapshots: { version: AnyColumn } = reviewSnapshots,
) {
  return gt(snapshots.version, 0);
}

/**
 * Holds the snapshots of these units published until the transaction ends,
 * or refuses the write with CONFLICT when retention has retired one.
 *
 * Retiring a snapshot updates its row, so it waits for the share lock taken
 * here, and a lock taken after retirement reads the negated version.
 */
export async function holdPublishedUnits(
  tx: Transaction,
  unitIds: readonly string[],
) {
  if (unitIds.length === 0) return;
  const snapshots = await tx
    .select({ version: reviewSnapshots.version })
    .from(reviewUnits)
    .innerJoin(reviewSnapshots, eq(reviewSnapshots.id, reviewUnits.snapshotId))
    .where(inArray(reviewUnits.id, [...new Set(unitIds)]))
    .for("share", { of: reviewSnapshots });
  if (snapshots.some(({ version }) => version <= 0)) {
    throw new TRPCError({
      code: "CONFLICT",
      message: RETIRED_SNAPSHOT_MESSAGE,
    });
  }
}
