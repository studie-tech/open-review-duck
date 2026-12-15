import { and, asc, eq, gt, gte, inArray, or, sql } from "drizzle-orm";
import {
  aiJobEvidence,
  aiJobs,
  aiReviewFindings,
  reviewComments,
  reviewConceptDependencies,
  reviewConceptLayouts,
  reviewConceptMembers,
  reviewConcepts,
  reviewSessions,
  reviewSnapshots,
  reviewUnitDependencies,
  reviewUnits,
  reviewWaits,
  signOffs,
  snapshotFiles,
  syncRuns,
} from "@/drizzle/schema";
import type { db as database } from "~/server/db";

type Database = typeof database;
type Transaction = Parameters<Parameters<Database["transaction"]>[0]>[0];

/**
 * Rows of one kind removed per statement.
 *
 * Every unit, concept and file still fires its foreign keys' referential
 * actions once per row, and a unit carries about twenty dependency edges, so
 * a batch of this size stays well inside a statement timeout even on a small
 * database while keeping the number of round trips per snapshot low.
 */
export const SNAPSHOT_DELETION_BATCH_SIZE = 1_000;

/** Runs one bounded step of a snapshot deletion in its own transaction. */
export type SnapshotDeletionStep = <T>(
  work: (tx: Transaction) => Promise<T>,
) => Promise<T>;

/** Where the next batch of a keyset walk starts, if there is one. */
interface Cursor<T> {
  more: boolean;
  after?: T;
}

/** Continues a keyset walk after a batch, or ends it when the batch was short. */
function nextCursor<Row, T>(
  batch: readonly Row[],
  key: (row: Row) => T,
): Cursor<T> {
  const last = batch.at(-1);
  return batch.length < SNAPSHOT_DELETION_BATCH_SIZE || last === undefined
    ? { more: false }
    : { more: true, after: key(last) };
}

/**
 * Marks a snapshot as being deleted and removes the review state that makes
 * a snapshot worth keeping.
 *
 * Negating the version takes the snapshot out of every newest-first read at
 * once, so the review workspace and the next synchronization never pick a
 * half-deleted snapshot as the current or previous revision, and the next
 * sweep recognizes it as unfinished work. Retiring a snapshot again is safe.
 */
export async function retireSnapshot(tx: Transaction, snapshotId: string) {
  await tx
    .update(reviewSnapshots)
    .set({ version: sql`-${reviewSnapshots.version}` })
    .where(
      and(eq(reviewSnapshots.id, snapshotId), gt(reviewSnapshots.version, 0)),
    );
  const snapshotUnits = tx
    .select({ id: reviewUnits.id })
    .from(reviewUnits)
    .where(eq(reviewUnits.snapshotId, snapshotId));
  await tx.delete(signOffs).where(inArray(signOffs.unitId, snapshotUnits));
  await tx
    .delete(reviewWaits)
    .where(inArray(reviewWaits.unitId, snapshotUnits));
  await tx
    .delete(reviewComments)
    .where(inArray(reviewComments.unitId, snapshotUnits));
  await tx
    .update(aiReviewFindings)
    .set({ unitId: null })
    .where(inArray(aiReviewFindings.unitId, snapshotUnits));
  await tx
    .delete(aiJobs)
    .where(
      or(
        eq(aiJobs.snapshotId, snapshotId),
        inArray(aiJobs.unitId, snapshotUnits),
      ),
    );
  await tx
    .delete(reviewSessions)
    .where(eq(reviewSessions.snapshotId, snapshotId));
  await tx
    .update(syncRuns)
    .set({ resultSnapshotId: null })
    .where(eq(syncRuns.resultSnapshotId, snapshotId));
}

/** Removes the concept layouts of a snapshot, a batch of concepts at a time. */
async function deleteSnapshotConcepts(
  step: SnapshotDeletionStep,
  snapshotId: string,
) {
  const layouts = await step(async (tx) => {
    const rows = await tx
      .select({ id: reviewConceptLayouts.id })
      .from(reviewConceptLayouts)
      .where(eq(reviewConceptLayouts.snapshotId, snapshotId));
    const layoutIds = rows.map(({ id }) => id);
    if (layoutIds.length > 0) {
      await tx
        .delete(reviewConceptDependencies)
        .where(inArray(reviewConceptDependencies.layoutId, layoutIds));
    }
    await tx
      .delete(reviewConceptMembers)
      .where(eq(reviewConceptMembers.snapshotId, snapshotId));
    return layoutIds;
  });
  for (const layoutId of layouts) {
    // Each batch resumes past the last order it removed, so the index scan
    // starts beyond the entries earlier batches left dead.
    for (let cursor: Cursor<number> = { more: true }; cursor.more; ) {
      const { after } = cursor;
      cursor = await step(async (tx) => {
        const batch = await tx
          .select({
            id: reviewConcepts.id,
            reviewOrder: reviewConcepts.reviewOrder,
          })
          .from(reviewConcepts)
          .where(
            and(
              eq(reviewConcepts.layoutId, layoutId),
              after === undefined
                ? undefined
                : gt(reviewConcepts.reviewOrder, after),
            ),
          )
          .orderBy(asc(reviewConcepts.reviewOrder))
          .limit(SNAPSHOT_DELETION_BATCH_SIZE);
        if (batch.length > 0) {
          await tx.delete(reviewConcepts).where(
            inArray(
              reviewConcepts.id,
              batch.map(({ id }) => id),
            ),
          );
        }
        return nextCursor(batch, ({ reviewOrder }) => reviewOrder);
      });
    }
  }
  await step((tx) =>
    tx
      .delete(reviewConceptLayouts)
      .where(eq(reviewConceptLayouts.snapshotId, snapshotId)),
  );
}

/**
 * Removes the units of a snapshot and every dependency edge that touches
 * them, a batch of units at a time.
 *
 * Both ends of an edge are deleted explicitly. An edge whose dependency is in
 * this batch but whose dependent is in a later one would otherwise be removed
 * by the unit's referential action, one statement per edge.
 *
 * The edges of a batch are committed before its units go. Each unit still
 * checks the edge indexes for rows referencing it, and once the edge
 * deletions are committed those checks can skip the dead entries instead of
 * visiting every deleted edge again, which halves the cost of the unit step.
 */
async function deleteSnapshotUnits(
  step: SnapshotDeletionStep,
  snapshotId: string,
) {
  // Review order need not be unique, so each batch starts at the last order
  // the previous one reached; the units it removed there are gone already.
  for (let cursor: Cursor<number> = { more: true }; cursor.more; ) {
    const { after } = cursor;
    const batch = await step(async (tx) => {
      const units = await tx
        .select({ id: reviewUnits.id, reviewOrder: reviewUnits.reviewOrder })
        .from(reviewUnits)
        .where(
          and(
            eq(reviewUnits.snapshotId, snapshotId),
            after === undefined
              ? undefined
              : gte(reviewUnits.reviewOrder, after),
          ),
        )
        .orderBy(asc(reviewUnits.reviewOrder))
        .limit(SNAPSHOT_DELETION_BATCH_SIZE);
      const unitIds = units.map(({ id }) => id);
      if (unitIds.length > 0) {
        await tx
          .delete(reviewUnitDependencies)
          .where(inArray(reviewUnitDependencies.unitId, unitIds));
        await tx
          .delete(reviewUnitDependencies)
          .where(inArray(reviewUnitDependencies.dependencyId, unitIds));
      }
      return units;
    });
    if (batch.length === 0) return;
    await step((tx) =>
      tx.delete(reviewUnits).where(
        inArray(
          reviewUnits.id,
          batch.map(({ id }) => id),
        ),
      ),
    );
    cursor = nextCursor(batch, ({ reviewOrder }) => reviewOrder);
  }
}

/** Removes the files of a snapshot and the AI evidence quoting them. */
async function deleteSnapshotFiles(
  step: SnapshotDeletionStep,
  snapshotId: string,
) {
  for (let cursor: Cursor<string> = { more: true }; cursor.more; ) {
    const { after } = cursor;
    cursor = await step(async (tx) => {
      const batch = await tx
        .select({ id: snapshotFiles.id, path: snapshotFiles.path })
        .from(snapshotFiles)
        .where(
          and(
            eq(snapshotFiles.snapshotId, snapshotId),
            after === undefined ? undefined : gt(snapshotFiles.path, after),
          ),
        )
        .orderBy(asc(snapshotFiles.path))
        .limit(SNAPSHOT_DELETION_BATCH_SIZE);
      if (batch.length === 0) return { more: false };
      const fileIds = batch.map(({ id }) => id);
      await tx
        .delete(aiJobEvidence)
        .where(inArray(aiJobEvidence.snapshotFileId, fileIds));
      await tx.delete(snapshotFiles).where(inArray(snapshotFiles.id, fileIds));
      return nextCursor(batch, ({ path }) => path);
    });
  }
}

/**
 * Deletes one review snapshot with a few set-based statements per table,
 * children before parents.
 *
 * Deleting the snapshot row alone would leave the work to the foreign keys'
 * cascades, which run one statement per deleted row per referencing table:
 * roughly a million statements for a large repository snapshot. Removing the
 * children first lets each cascade find nothing to do.
 *
 * Every step commits on its own and is safe to repeat, so a deadline can stop
 * the deletion between any two steps and a later call finishes it. The first
 * step retires the snapshot, which keeps it out of the newest-first reads
 * until it is gone. The foreign keys stay in place and still catch any row a
 * reviewer adds to the snapshot while it is being deleted.
 *
 * Returns whether this call removed the snapshot row.
 */
export async function deleteReviewSnapshot(
  step: SnapshotDeletionStep,
  snapshotId: string,
) {
  await step((tx) => retireSnapshot(tx, snapshotId));
  await deleteSnapshotConcepts(step, snapshotId);
  await deleteSnapshotUnits(step, snapshotId);
  await deleteSnapshotFiles(step, snapshotId);
  const removed = await step((tx) =>
    tx
      .delete(reviewSnapshots)
      .where(eq(reviewSnapshots.id, snapshotId))
      .returning({ id: reviewSnapshots.id }),
  );
  return removed.length > 0;
}
