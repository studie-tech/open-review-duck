import { and, eq, inArray } from "drizzle-orm";
import { afterAll, beforeAll, describe } from "vitest";
import { reviewSnapshots, reviewUnits, reviewWaits } from "@/drizzle/schema";
import { db } from "~/server/db";
import { unitRowIdsOf } from "~/server/review/snapshot-units";
import {
  overrideReviewUnitStorageMode,
  type ReviewUnitStorageMode,
  reviewUnitStorageMode,
} from "~/server/review/unit-storage-mode";
import { backfillUnitStorage } from "~/server/sync/unit-storage-backfill";

/** Both places review units are read from, legacy first. */
export const UNIT_STORAGE_MODES = [
  "legacy",
  "versioned",
] as const satisfies readonly ReviewUnitStorageMode[];

/**
 * Declares a suite once for each storage mode, with reads set to that mode
 * while its tests run. The suites run one after the other, so the second sees
 * whatever the first left behind.
 */
export function describeEachUnitStorageMode(
  name: string,
  body: (mode: ReviewUnitStorageMode) => void,
) {
  describe.each(UNIT_STORAGE_MODES)(`${name} (%s reads)`, (mode) => {
    beforeAll(() => overrideReviewUnitStorageMode(mode));
    afterAll(() => overrideReviewUnitStorageMode());
    body(mode);
  });
}

/**
 * Stores every snapshot of these pull requests as versions too, as the unit
 * storage backfill does for snapshots published before versions existed,
 * including the keys of their review state.
 */
export async function storeUnitsAsVersions(pullRequestIds: readonly string[]) {
  for (let sweep = 0; sweep < 100; sweep++) {
    const result = await backfillUnitStorage(db, Date.now() + 60_000, {
      idleRatio: 0,
      pullRequestIds,
    });
    if (result.setAside > 0) {
      throw new Error("The backfill set a fixture snapshot aside");
    }
    if (!result.more) {
      const unconverted = await db
        .select({ id: reviewSnapshots.id })
        .from(reviewSnapshots)
        .where(
          and(
            inArray(reviewSnapshots.pullRequestId, [...pullRequestIds]),
            eq(reviewSnapshots.unitStorage, 1),
          ),
        );
      if (unconverted.length > 0) {
        throw new Error("The backfill left a fixture snapshot unconverted");
      }
      return;
    }
  }
  throw new Error("The backfill did not finish");
}

/**
 * Stores these pull requests' snapshots as versions when units are read from
 * versions, so a suite written against unit rows reads what it wrote in
 * whichever mode the run uses.
 */
export async function storeUnitsAsVersionsWhenRead(
  pullRequestIds: readonly string[],
) {
  if (reviewUnitStorageMode() === "versioned") {
    await storeUnitsAsVersions(pullRequestIds);
  }
}

/** Finds the `review_unit` row and review keys of a unit a client names. */
async function unitRowOf(unitId: string) {
  const rowId = (await unitRowIdsOf(db, [unitId])).get(unitId);
  if (!rowId) throw new Error(`No review unit ${unitId}`);
  const [row] = await db
    .select({
      id: reviewUnits.id,
      pullRequestId: reviewSnapshots.pullRequestId,
      stableKey: reviewUnits.stableKey,
      contentHash: reviewUnits.contentHash,
    })
    .from(reviewUnits)
    .innerJoin(reviewSnapshots, eq(reviewSnapshots.id, reviewUnits.snapshotId))
    .where(eq(reviewUnits.id, rowId));
  if (!row) throw new Error(`No review unit ${unitId}`);
  return row;
}

/**
 * Records a wait on a unit a client names, with the keys every write gives
 * it, without asking a provider for its conversations.
 */
export async function insertWait(
  unitId: string,
  userId: string,
  values: Partial<typeof reviewWaits.$inferInsert> = {},
) {
  const row = await unitRowOf(unitId);
  const [wait] = await db
    .insert(reviewWaits)
    .values({
      unitId: row.id,
      userId,
      pullRequestId: row.pullRequestId,
      stableKey: row.stableKey,
      contentHash: row.contentHash,
      ...values,
    })
    .returning();
  if (!wait) throw new Error("The wait was not recorded");
  return wait;
}
