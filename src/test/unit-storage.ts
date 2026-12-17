import { and, eq, gte, inArray, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe } from "vitest";
import {
  reviewSnapshots,
  reviewUnits,
  reviewUnitVersions,
  reviewWaits,
  signOffs,
} from "@/drizzle/schema";
import { db } from "~/server/db";
import { unitRecordIdsOf } from "~/server/review/snapshot-units";
import {
  overridePublishedUnitStorage,
  overrideReviewUnitStorageMode,
  type PublishedUnitStorage,
  type ReviewUnitStorageMode,
  reviewUnitStorageMode,
} from "~/server/review/unit-storage-mode";
import { backfillUnitStorage } from "~/server/sync/unit-storage-backfill";
import { materializeSnapshot } from "../../scripts/materialize-review-units.mjs";

/** Both ways a snapshot is published, with rows first. */
export const PUBLISHED_UNIT_STORAGES = [
  2, 3,
] as const satisfies readonly PublishedUnitStorage[];

/**
 * Publishes every snapshot of the calling suite with this `unitStorage`,
 * whatever the configured one is.
 */
export function publishingUnitStorage(storage: PublishedUnitStorage) {
  beforeAll(() => overridePublishedUnitStorage(storage));
  afterAll(() => overridePublishedUnitStorage());
}

/**
 * Runs `work` with every snapshot it publishes stored with this
 * `unitStorage`.
 */
export async function withPublishedUnitStorage<T>(
  storage: PublishedUnitStorage,
  work: () => Promise<T>,
) {
  overridePublishedUnitStorage(storage);
  try {
    return await work();
  } finally {
    overridePublishedUnitStorage();
  }
}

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

/** Counts the `review_unit` rows a snapshot holds. */
export async function snapshotUnitRowCount(snapshotId: string) {
  const rows = await db
    .select({ id: reviewUnits.id })
    .from(reviewUnits)
    .where(eq(reviewUnits.snapshotId, snapshotId));
  return rows.length;
}

/**
 * Gives these snapshots, published as versions alone, their `review_unit`
 * rows, as scripts/materialize-review-units.mjs does, so a suite reads them
 * as snapshots stored both ways (`unitStorage = 2`).
 */
export async function materializeUnitRows(snapshotIds: readonly string[]) {
  const client = await db.$client.connect();
  try {
    for (const snapshotId of snapshotIds) {
      await materializeSnapshot(client, snapshotId);
    }
  } finally {
    client.release();
  }
}

/**
 * Gives every snapshot of these pull requests published as versions alone
 * its `review_unit` rows, oldest first, as the script's `--all` does; see
 * {@link materializeUnitRows}.
 */
export async function materializePullRequestRows(
  pullRequestIds: readonly string[],
) {
  const snapshots = await db
    .select({ id: reviewSnapshots.id })
    .from(reviewSnapshots)
    .where(
      and(
        inArray(reviewSnapshots.pullRequestId, [...pullRequestIds]),
        gte(reviewSnapshots.unitStorage, 3),
      ),
    )
    .orderBy(reviewSnapshots.pullRequestId, reviewSnapshots.version);
  await materializeUnitRows(snapshots.map(({ id }) => id));
}

/**
 * The review key columns every write gives a sign-off on a `review_unit`
 * row, read from the row, for fixtures that insert sign-offs directly.
 */
export function signOffKeyOfRow(unitId: string) {
  return {
    pullRequestId: sql<string>`(
      select ${reviewSnapshots.pullRequestId} from ${reviewSnapshots}
      join ${reviewUnits} on ${reviewUnits.snapshotId} = ${reviewSnapshots.id}
      where ${reviewUnits.id} = ${unitId}
    )`,
    stableKey: sql<string>`(
      select ${reviewUnits.stableKey} from ${reviewUnits}
      where ${reviewUnits.id} = ${unitId}
    )`,
  };
}

/** The review key columns of a wait on a `review_unit` row; see {@link signOffKeyOfRow}. */
export function waitKeyOfRow(unitId: string) {
  return {
    ...signOffKeyOfRow(unitId),
    contentHash: sql<string>`(
      select ${reviewUnits.contentHash} from ${reviewUnits}
      where ${reviewUnits.id} = ${unitId}
    )`,
  };
}

/**
 * Gives sign-offs a fixture writes on `review_unit` rows the review keys of
 * their rows; see {@link signOffKeyOfRow}.
 */
export function onRowSignOffs<Row extends { unitId: string }>(rows: Row[]) {
  return rows.map((row) => ({ ...signOffKeyOfRow(row.unitId), ...row }));
}

/**
 * Gives waits a fixture writes on `review_unit` rows the review keys of
 * their rows; see {@link waitKeyOfRow}.
 */
export function onRowWaits<Row extends { unitId: string }>(rows: Row[]) {
  return rows.map((row) => ({ ...waitKeyOfRow(row.unitId), ...row }));
}

/**
 * Finds how review state stores a unit a client names: its `review_unit`
 * row, null in a snapshot without rows, its version, null in a snapshot
 * without versions, and its review keys.
 */
async function reviewTargetOf(unitId: string) {
  const record = (await unitRecordIdsOf(db, [unitId])).get(unitId);
  if (!record) throw new Error(`No review unit ${unitId}`);
  if (record.unitVersionId) {
    const [version] = await db
      .select({
        pullRequestId: reviewUnitVersions.pullRequestId,
        stableKey: reviewUnitVersions.stableKey,
        contentHash: reviewUnitVersions.contentHash,
        semanticHash: reviewUnitVersions.semanticHash,
      })
      .from(reviewUnitVersions)
      .where(eq(reviewUnitVersions.id, record.unitVersionId));
    if (version) return { ...record, ...version };
  }
  const [row] = await db
    .select({
      pullRequestId: reviewSnapshots.pullRequestId,
      stableKey: reviewUnits.stableKey,
      contentHash: reviewUnits.contentHash,
      semanticHash: reviewUnits.semanticHash,
    })
    .from(reviewUnits)
    .innerJoin(reviewSnapshots, eq(reviewSnapshots.id, reviewUnits.snapshotId))
    .where(eq(reviewUnits.id, record.unitId ?? unitId));
  if (!row) throw new Error(`No review unit ${unitId}`);
  return { ...record, ...row };
}

/**
 * Records sign-offs on units a client names, on their current code, with
 * the row, version and keys every write gives them.
 */
export async function insertSignOffs(
  entries: readonly (Partial<typeof signOffs.$inferInsert> & {
    unitId: string;
    userId: string;
  })[],
) {
  if (entries.length === 0) return [];
  const values = [];
  for (const entry of entries) {
    const target = await reviewTargetOf(entry.unitId);
    values.push({
      semanticHash: target.semanticHash,
      pullRequestId: target.pullRequestId,
      stableKey: target.stableKey,
      unitVersionId: target.unitVersionId,
      ...entry,
      unitId: target.unitId,
    });
  }
  return db.insert(signOffs).values(values).returning();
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
  const target = await reviewTargetOf(unitId);
  const [wait] = await db
    .insert(reviewWaits)
    .values({
      unitId: target.unitId,
      userId,
      pullRequestId: target.pullRequestId,
      stableKey: target.stableKey,
      contentHash: target.contentHash,
      ...values,
    })
    .returning();
  if (!wait) throw new Error("The wait was not recorded");
  return wait;
}
