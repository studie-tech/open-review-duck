import {
  and,
  asc,
  eq,
  getTableName,
  gt,
  gte,
  inArray,
  or,
  sql,
} from "drizzle-orm";
import {
  aiJobChunks,
  aiJobEvidence,
  aiJobs,
  aiJobToolCalls,
  aiJobTurns,
  aiReviewFindingEvidence,
  aiReviewFindingLocations,
  aiReviewFindings,
  aiReviewItems,
  aiStreamLeases,
  aiUsageLedger,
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

/**
 * AI jobs removed per step.
 *
 * A job brings its turns, tool calls, streamed chunks, evidence, review items
 * and findings with it, so a step takes far fewer jobs than it takes rows of
 * a single table.
 */
export const AI_JOB_DELETION_BATCH_SIZE = 25;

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
 * Takes a snapshot out of every read before it is deleted.
 *
 * Negating the version removes the snapshot from every newest-first read and
 * every read limited to published snapshots at once, so the review workspace
 * and the next synchronization never pick a half-deleted snapshot as the
 * current or previous revision, writes to it are refused, and the next sweep
 * recognizes it as unfinished work. It touches one row, so it is cheap enough
 * to run under the publication lock. Retiring a snapshot again is safe.
 */
export async function retireSnapshot(tx: Transaction, snapshotId: string) {
  await tx
    .update(reviewSnapshots)
    .set({ version: sql`-${reviewSnapshots.version}` })
    .where(
      and(eq(reviewSnapshots.id, snapshotId), gt(reviewSnapshots.version, 0)),
    );
}

/** Repeats a step that handles one batch until a batch comes back short. */
async function drain(
  step: SnapshotDeletionStep,
  work: (tx: Transaction) => Promise<number>,
) {
  while ((await step(work)) >= SNAPSHOT_DELETION_BATCH_SIZE) {
    // Each pass removed a full batch, so more may remain.
  }
}

/**
 * Removes the review state reviewers keep on a snapshot's units: sign-offs,
 * waits and comments, and the unit anchors of findings filed from other
 * snapshots. It goes first, so the review state of a retired snapshot is
 * gone within a few steps.
 */
async function deleteSnapshotReviewState(
  step: SnapshotDeletionStep,
  snapshotId: string,
) {
  /** The snapshot's units, for the subqueries that find their review state. */
  const units = (tx: Transaction) =>
    tx
      .select({ id: reviewUnits.id })
      .from(reviewUnits)
      .where(eq(reviewUnits.snapshotId, snapshotId));
  await drain(step, async (tx) => {
    const batch = tx
      .select({ id: signOffs.id })
      .from(signOffs)
      .where(inArray(signOffs.unitId, units(tx)))
      .limit(SNAPSHOT_DELETION_BATCH_SIZE);
    const removed = await tx
      .delete(signOffs)
      .where(inArray(signOffs.id, batch))
      .returning({ id: signOffs.id });
    return removed.length;
  });
  await drain(step, async (tx) => {
    const batch = tx
      .select({ id: reviewWaits.id })
      .from(reviewWaits)
      .where(inArray(reviewWaits.unitId, units(tx)))
      .limit(SNAPSHOT_DELETION_BATCH_SIZE);
    const removed = await tx
      .delete(reviewWaits)
      .where(inArray(reviewWaits.id, batch))
      .returning({ id: reviewWaits.id });
    return removed.length;
  });
  await drain(step, async (tx) => {
    const batch = tx
      .select({ id: reviewComments.id })
      .from(reviewComments)
      .where(inArray(reviewComments.unitId, units(tx)))
      .limit(SNAPSHOT_DELETION_BATCH_SIZE);
    const removed = await tx
      .delete(reviewComments)
      .where(inArray(reviewComments.id, batch))
      .returning({ id: reviewComments.id });
    return removed.length;
  });
  await drain(step, async (tx) => {
    const batch = tx
      .select({ id: aiReviewFindings.id })
      .from(aiReviewFindings)
      .where(inArray(aiReviewFindings.unitId, units(tx)))
      .limit(SNAPSHOT_DELETION_BATCH_SIZE);
    const detached = await tx
      .update(aiReviewFindings)
      .set({ unitId: null })
      .where(inArray(aiReviewFindings.id, batch))
      .returning({ id: aiReviewFindings.id });
    return detached.length;
  });
  await step(async (tx) => {
    await tx
      .delete(reviewSessions)
      .where(eq(reviewSessions.snapshotId, snapshotId));
    await tx
      .update(syncRuns)
      .set({ resultSnapshotId: null })
      .where(eq(syncRuns.resultSnapshotId, snapshotId));
  });
}

/**
 * Picks AI jobs of a snapshot that no other job runs under: jobs run on the
 * snapshot or on one of its units, and the jobs they started, deepest first.
 *
 * The two kinds of root are separate selects, so each is answered by its own
 * index rather than one scan of every job testing both conditions.
 */
async function childlessSnapshotJobs(tx: Transaction, snapshotId: string) {
  const jobTable = sql.identifier(getTableName(aiJobs));
  const unitTable = sql.identifier(getTableName(reviewUnits));
  const { rows } = await tx.execute<{ id: string }>(sql`
    with recursive tree(id) as (
      (
        select id from ${jobTable} where "snapshotId" = ${snapshotId}
        union
        select job.id from ${jobTable} job
        inner join ${unitTable} unit on unit.id = job."unitId"
        where unit."snapshotId" = ${snapshotId}
      )
      union
      select child.id from ${jobTable} child
      inner join tree on child."parentJobId" = tree.id
    )
    select tree.id from tree
    where not exists (
      select 1 from ${jobTable} started where started."parentJobId" = tree.id
    )
    limit ${AI_JOB_DELETION_BATCH_SIZE}`);
  return rows.map(({ id }) => id);
}

/**
 * Removes these AI jobs and everything they recorded, children before
 * parents, so deleting a job row finds nothing left to cascade into.
 */
async function deleteAiJobs(tx: Transaction, jobIds: string[]) {
  const findings = tx
    .select({ id: aiReviewFindings.id })
    .from(aiReviewFindings)
    .where(inArray(aiReviewFindings.jobId, jobIds));
  await tx
    .delete(aiReviewFindingEvidence)
    .where(inArray(aiReviewFindingEvidence.jobId, jobIds));
  await tx
    .delete(aiReviewFindingLocations)
    .where(inArray(aiReviewFindingLocations.findingId, findings));
  await tx
    .delete(aiReviewFindings)
    .where(inArray(aiReviewFindings.jobId, jobIds));
  await tx
    .delete(aiReviewItems)
    .where(
      or(
        inArray(aiReviewItems.parentJobId, jobIds),
        inArray(aiReviewItems.childJobId, jobIds),
      ),
    );
  await tx.delete(aiJobEvidence).where(inArray(aiJobEvidence.jobId, jobIds));
  await tx.delete(aiJobToolCalls).where(inArray(aiJobToolCalls.jobId, jobIds));
  await tx.delete(aiJobTurns).where(inArray(aiJobTurns.jobId, jobIds));
  await tx.delete(aiJobChunks).where(inArray(aiJobChunks.jobId, jobIds));
  await tx.delete(aiStreamLeases).where(inArray(aiStreamLeases.jobId, jobIds));
  await tx
    .update(aiUsageLedger)
    .set({ jobId: null })
    .where(inArray(aiUsageLedger.jobId, jobIds));
  await tx
    .update(reviewComments)
    .set({ aiJobId: null })
    .where(inArray(reviewComments.aiJobId, jobIds));
  await tx.delete(aiJobs).where(inArray(aiJobs.id, jobIds));
}

/** Removes a snapshot's AI jobs a few job trees' worth at a time. */
async function deleteSnapshotAiJobs(
  step: SnapshotDeletionStep,
  snapshotId: string,
) {
  for (let more = true; more; ) {
    more = await step(async (tx) => {
      const jobIds = await childlessSnapshotJobs(tx, snapshotId);
      if (jobIds.length > 0) await deleteAiJobs(tx, jobIds);
      return jobIds.length > 0;
    });
  }
}

/**
 * Removes the units of a snapshot, their concept memberships and every
 * dependency edge that touches them, a batch of units at a time.
 *
 * Both ends of an edge are deleted explicitly. An edge whose dependency is in
 * this batch but whose dependent is in a later one would otherwise be removed
 * by the unit's referential action, one statement per edge.
 *
 * The edges and memberships of a batch are committed before its units go.
 * Each unit still checks the referencing indexes for rows naming it, and once
 * those deletions are committed the checks can skip the dead entries instead
 * of visiting every deleted edge again, which halves the cost of the unit
 * step.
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
          .delete(reviewConceptMembers)
          .where(inArray(reviewConceptMembers.unitId, unitIds));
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

/**
 * Removes the concept layouts of a snapshot, a batch of concepts and the
 * edges touching them at a time. Their memberships went with the units.
 */
async function deleteSnapshotConcepts(
  step: SnapshotDeletionStep,
  snapshotId: string,
) {
  const layouts = await step((tx) =>
    tx
      .select({ id: reviewConceptLayouts.id })
      .from(reviewConceptLayouts)
      .where(eq(reviewConceptLayouts.snapshotId, snapshotId)),
  );
  for (const { id: layoutId } of layouts) {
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
        const conceptIds = batch.map(({ id }) => id);
        if (conceptIds.length > 0) {
          await tx
            .delete(reviewConceptDependencies)
            .where(
              or(
                inArray(reviewConceptDependencies.conceptId, conceptIds),
                inArray(reviewConceptDependencies.dependencyId, conceptIds),
              ),
            );
          await tx
            .delete(reviewConcepts)
            .where(inArray(reviewConcepts.id, conceptIds));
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
 * step retires the snapshot, which keeps it out of every read and refuses
 * writes to it until it is gone. The foreign keys stay in place.
 *
 * Returns whether this call removed the snapshot row.
 */
export async function deleteReviewSnapshot(
  step: SnapshotDeletionStep,
  snapshotId: string,
) {
  await step((tx) => retireSnapshot(tx, snapshotId));
  await deleteSnapshotReviewState(step, snapshotId);
  await deleteSnapshotAiJobs(step, snapshotId);
  await deleteSnapshotUnits(step, snapshotId);
  await deleteSnapshotConcepts(step, snapshotId);
  await deleteSnapshotFiles(step, snapshotId);
  const removed = await step((tx) =>
    tx
      .delete(reviewSnapshots)
      .where(eq(reviewSnapshots.id, snapshotId))
      .returning({ id: reviewSnapshots.id }),
  );
  return removed.length > 0;
}
