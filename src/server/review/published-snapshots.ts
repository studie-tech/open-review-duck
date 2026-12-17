import { TRPCError } from "@trpc/server";
import { type AnyColumn, gt, inArray } from "drizzle-orm";
import { reviewSnapshots } from "@/drizzle/schema";
import type { db as database } from "~/server/db";
import { lockSnapshotsOfUnits } from "./snapshot-units";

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
  refuseRetired(await lockSnapshotsOfUnits(tx, unitIds));
}

/**
 * Holds these snapshots published until the transaction ends, or refuses the
 * write with CONFLICT when retention has retired one, as
 * {@link holdPublishedUnits} does for the snapshots of units.
 */
export async function holdPublishedSnapshots(
  tx: Transaction,
  snapshotIds: readonly string[],
) {
  if (snapshotIds.length === 0) return;
  refuseRetired(
    await tx
      .select({ version: reviewSnapshots.version })
      .from(reviewSnapshots)
      .where(inArray(reviewSnapshots.id, [...new Set(snapshotIds)]))
      .for("share"),
  );
}

/** Refuses a write that names a snapshot retention has retired. */
function refuseRetired(snapshots: ReadonlyArray<{ version: number }>) {
  if (snapshots.some(({ version }) => version <= 0)) {
    throw new TRPCError({
      code: "CONFLICT",
      message: RETIRED_SNAPSHOT_MESSAGE,
    });
  }
}
