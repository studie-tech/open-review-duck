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
  reviewSnapshotDependencyGraphs,
  reviewSnapshots,
  reviewUnitDependencies,
  reviewUnits,
  reviewUnitVersions,
  reviewWaits,
  signOffs,
  snapshotFiles,
  syncRuns,
} from "@/drizzle/schema";
import type { db as database } from "~/server/db";

type Database = typeof database;
type Transaction = Parameters<Parameters<Database["transaction"]>[0]>[0];

/**
 * Runs one bounded step of a snapshot deletion in its own transaction.
 * `batched` marks a step whose size shrinks when it times out, which can
 * therefore run under a tighter statement limit than one that cannot.
 * `publication` marks one that also needs the publication lock.
 */
export type SnapshotDeletionStep = <T>(
  work: (tx: Transaction) => Promise<T>,
  options?: {
    batched?: boolean;
    /**
     * Holds the pull request's publication lock while the step runs, for a
     * step that must not interleave with a snapshot being published. A
     * runner may raise {@link PublicationBusy} instead of waiting for it.
     */
    publication?: boolean;
  },
) => Promise<T>;

/**
 * Raised by a step that needs the publication lock while a snapshot of its
 * pull request is being published.
 *
 * Publishing a large snapshot holds the lock far longer than a deletion step
 * may run, so the step gives up at once rather than wait and be taken for a
 * batch that is too large. Only the unit versions are left: when it is
 * raised, `snapshotRemoved` says whether the snapshot row was already gone.
 */
export class PublicationBusy extends Error {
  snapshotRemoved = false;
}

/** The bounds of one kind of batch, in rows or ids per statement. */
interface BatchLimits {
  start: number;
  min: number;
  max: number;
}

/**
 * How many rows each kind of step handles at once.
 *
 * Every unit, concept and file still fires its foreign keys' referential
 * actions once per row, so what fits in a statement depends on how busy and
 * how large the database is. Each kind starts small, doubles after a run of
 * fast full batches and halves after a statement timeout, down to its
 * minimum.
 */
const BATCH_LIMITS = {
  reviewState: { start: 250, min: 10, max: 1_000 },
  aiJobs: { start: 5, min: 1, max: 25 },
  memberships: { start: 250, min: 10, max: 1_000 },
  unitEdges: { start: 1_000, min: 10, max: 10_000 },
  units: { start: 100, min: 10, max: 1_000 },
  conceptEdges: { start: 1_000, min: 10, max: 10_000 },
  concepts: { start: 250, min: 10, max: 1_000 },
  files: { start: 100, min: 10, max: 1_000 },
  unitVersions: { start: 1_000, min: 10, max: 1_000 },
} satisfies Record<string, BatchLimits>;

type BatchKind = keyof typeof BATCH_LIMITS;

/**
 * How many units, concepts or files a deletion reads at a time. Their
 * batches are slices of one such walk.
 */
export const SNAPSHOT_DELETION_BATCH_SIZE = 1_000;

/** A step faster than this counts towards growing its batch. */
const FAST_STEP_MILLISECONDS = 1_000;

/** Fast full batches in a row after which a batch doubles. */
const FAST_STEPS_TO_GROW = 4;

/**
 * How long a batch size that timed out stays out of reach. Growing back to
 * it at once would cost another timeout every few steps.
 */
const CEILING_MILLISECONDS = 10 * 60 * 1_000;

/** Batch sizes this process has learned, by kind of step. */
const learnedSizes = new Map<BatchKind, number>();

/** Fast full batches in a row, by kind of step. */
const fastStreaks = new Map<BatchKind, number>();

/** The smallest batch that recently timed out, by kind of step. */
const ceilings = new Map<BatchKind, { size: number; until: number }>();

/** The batch size a kind of step uses next. */
export function snapshotDeletionBatchSize(kind: BatchKind) {
  return learnedSizes.get(kind) ?? BATCH_LIMITS[kind].start;
}

/** Forgets the batch sizes this process learned, as a new process would. */
export function forgetSnapshotDeletionBatchSizes() {
  learnedSizes.clear();
  fastStreaks.clear();
  ceilings.clear();
}

/** Records how one step of a kind went and picks the kind's next size. */
function learn(
  kind: BatchKind,
  size: number,
  outcome: "timedOut" | "fastFull" | "other",
) {
  const limits: BatchLimits = BATCH_LIMITS[kind];
  const now = Date.now();
  if (outcome === "timedOut") {
    fastStreaks.set(kind, 0);
    ceilings.set(kind, { size, until: now + CEILING_MILLISECONDS });
    learnedSizes.set(kind, Math.max(limits.min, Math.floor(size / 2)));
    return;
  }
  const streak = outcome === "fastFull" ? (fastStreaks.get(kind) ?? 0) + 1 : 0;
  if (streak < FAST_STEPS_TO_GROW) {
    fastStreaks.set(kind, streak);
    return;
  }
  fastStreaks.set(kind, 0);
  const ceiling = ceilings.get(kind);
  const grown = Math.min(limits.max, size * 2);
  if (ceiling && ceiling.until > now && grown >= ceiling.size) return;
  learnedSizes.set(kind, grown);
}

/** Reports whether PostgreSQL cancelled a statement at its statement timeout. */
export function isStatementTimeout(cause: unknown) {
  for (
    let current: unknown = cause, depth = 0;
    current && typeof current === "object" && depth < 4;
    current = (current as { cause?: unknown }).cause, depth++
  ) {
    if ((current as { code?: unknown }).code === "57014") return true;
  }
  return false;
}

/**
 * Raised when a step times out even at its smallest batch, so the snapshot
 * cannot be deleted right now and the sweep should move on.
 */
export class SnapshotDeletionStalled extends Error {}

/**
 * Runs one batched step at the size learned for its kind.
 *
 * A statement timeout rolls back only that step: the batch halves and the
 * step runs again, until it fits or the batch is at its minimum. Errors other
 * than a statement timeout, including the sweep's own deadline, pass through.
 * `full` tells whether the step had a whole batch to handle, as only those
 * show that a larger batch might fit.
 */
async function adaptiveStep<T>(
  step: SnapshotDeletionStep,
  kind: BatchKind,
  work: (tx: Transaction, size: number) => Promise<T>,
  full: (result: T, size: number) => boolean,
  { publication = false }: { publication?: boolean } = {},
): Promise<{ result: T; size: number }> {
  for (;;) {
    const size = snapshotDeletionBatchSize(kind);
    const started = performance.now();
    let result: T;
    try {
      result = await step((tx) => work(tx, size), {
        batched: true,
        publication,
      });
    } catch (cause) {
      if (!isStatementTimeout(cause)) throw cause;
      if (size <= BATCH_LIMITS[kind].min) {
        throw new SnapshotDeletionStalled(
          `A ${kind} step timed out at ${size} rows`,
          { cause },
        );
      }
      learn(kind, size, "timedOut");
      continue;
    }
    const fast = performance.now() - started < FAST_STEP_MILLISECONDS;
    learn(kind, size, fast && full(result, size) ? "fastFull" : "other");
    return { result, size };
  }
}

/**
 * Repeats a step that removes up to a batch of rows until one removes fewer,
 * so nothing it looks for is left. With `untilEmpty`, it repeats until a step
 * removes nothing, for work whose removals can expose more rows to remove.
 */
async function drain(
  step: SnapshotDeletionStep,
  kind: BatchKind,
  work: (tx: Transaction, limit: number) => Promise<number>,
  { untilEmpty = false }: { untilEmpty?: boolean } = {},
) {
  for (;;) {
    const { result, size } = await adaptiveStep(
      step,
      kind,
      work,
      (removed, size) => removed >= size,
    );
    if (untilEmpty ? result === 0 : result < size) return;
  }
}

/** Runs a step over these ids a batch at a time, in order. */
async function inBatches(
  step: SnapshotDeletionStep,
  kind: BatchKind,
  ids: readonly string[],
  work: (tx: Transaction, batch: string[]) => Promise<unknown>,
  options?: { publication?: boolean },
) {
  for (let offset = 0; offset < ids.length; ) {
    const start = offset;
    const { size } = await adaptiveStep(
      step,
      kind,
      (tx, size) => work(tx, ids.slice(start, start + size)),
      (_, size) => start + size <= ids.length,
      options,
    );
    offset = start + size;
  }
}

/** A list of ids as one uuid array parameter of a statement. */
function uuidArray(ids: readonly string[]) {
  return sql`${`{${ids.join(",")}}`}::uuid[]`;
}

/**
 * Removes up to `limit` rows of an edge table that match `matches`, by
 * physical row address. An edge table has no single-column key, and a unit or
 * concept can have thousands of edges, so edges are counted out in rows
 * rather than in the units or concepts they belong to.
 */
async function deleteEdgeRows(
  tx: Transaction,
  table: typeof reviewUnitDependencies | typeof reviewConceptDependencies,
  matches: ReturnType<typeof sql>,
  limit: number,
) {
  const name = sql.identifier(getTableName(table));
  const result = await tx.execute(sql`
    delete from ${name} where ctid = any(array(
      select ctid from ${name} where ${matches} limit ${limit}
    ))`);
  return result.rowCount ?? 0;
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
  await drain(step, "reviewState", async (tx, limit) => {
    const batch = tx
      .select({ id: signOffs.id })
      .from(signOffs)
      .where(inArray(signOffs.unitId, units(tx)))
      .limit(limit);
    const removed = await tx
      .delete(signOffs)
      .where(inArray(signOffs.id, batch))
      .returning({ id: signOffs.id });
    return removed.length;
  });
  await drain(step, "reviewState", async (tx, limit) => {
    const batch = tx
      .select({ id: reviewWaits.id })
      .from(reviewWaits)
      .where(inArray(reviewWaits.unitId, units(tx)))
      .limit(limit);
    const removed = await tx
      .delete(reviewWaits)
      .where(inArray(reviewWaits.id, batch))
      .returning({ id: reviewWaits.id });
    return removed.length;
  });
  await drain(step, "reviewState", async (tx, limit) => {
    const batch = tx
      .select({ id: reviewComments.id })
      .from(reviewComments)
      .where(inArray(reviewComments.unitId, units(tx)))
      .limit(limit);
    const removed = await tx
      .delete(reviewComments)
      .where(inArray(reviewComments.id, batch))
      .returning({ id: reviewComments.id });
    return removed.length;
  });
  await drain(step, "reviewState", async (tx, limit) => {
    const batch = tx
      .select({ id: aiReviewFindings.id })
      .from(aiReviewFindings)
      .where(inArray(aiReviewFindings.unitId, units(tx)))
      .limit(limit);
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
async function childlessSnapshotJobs(
  tx: Transaction,
  snapshotId: string,
  limit: number,
) {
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
    limit ${limit}`);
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

/**
 * Removes a snapshot's AI jobs a few job trees' worth at a time. Removing a
 * job's last children leaves it childless, so this repeats until no job of
 * the snapshot is left.
 */
async function deleteSnapshotAiJobs(
  step: SnapshotDeletionStep,
  snapshotId: string,
) {
  await drain(
    step,
    "aiJobs",
    async (tx, limit) => {
      const jobIds = await childlessSnapshotJobs(tx, snapshotId, limit);
      if (jobIds.length > 0) await deleteAiJobs(tx, jobIds);
      return jobIds.length;
    },
    { untilEmpty: true },
  );
}

/**
 * Removes the units of a snapshot, their concept memberships and every
 * dependency edge that touches them, a walk of units at a time.
 *
 * Both ends of an edge are deleted explicitly. An edge whose dependency is in
 * this walk but whose dependent is in a later one would otherwise be removed
 * by the unit's referential action, one statement per edge. Edges are counted
 * out in rows rather than units, since one unit can have thousands.
 *
 * The edges and memberships of a walk are committed before its units go.
 * Each unit still checks the referencing indexes for rows naming it, and once
 * those deletions are committed the checks can skip the dead entries instead
 * of visiting every deleted edge again, which halves the cost of the unit
 * step.
 */
async function deleteSnapshotUnits(
  step: SnapshotDeletionStep,
  snapshotId: string,
) {
  // Review order need not be unique, so each walk starts at the last order
  // the previous one reached; the units it removed there are gone already.
  for (let after: number | undefined, more = true; more; ) {
    const from = after;
    const walk = await step((tx) =>
      tx
        .select({ id: reviewUnits.id, reviewOrder: reviewUnits.reviewOrder })
        .from(reviewUnits)
        .where(
          and(
            eq(reviewUnits.snapshotId, snapshotId),
            from === undefined ? undefined : gte(reviewUnits.reviewOrder, from),
          ),
        )
        .orderBy(asc(reviewUnits.reviewOrder))
        .limit(SNAPSHOT_DELETION_BATCH_SIZE),
    );
    if (walk.length === 0) return;
    const unitIds = walk.map(({ id }) => id);
    // Waits and sign-offs went with the review state; deleting any that
    // remain here keeps them out of the units' referential actions.
    await inBatches(step, "memberships", unitIds, async (tx, batch) => {
      await tx
        .delete(reviewConceptMembers)
        .where(inArray(reviewConceptMembers.unitId, batch));
      await tx.delete(reviewWaits).where(inArray(reviewWaits.unitId, batch));
      await tx.delete(signOffs).where(inArray(signOffs.unitId, batch));
    });
    const walkIds = uuidArray(unitIds);
    await drain(step, "unitEdges", (tx, limit) =>
      deleteEdgeRows(
        tx,
        reviewUnitDependencies,
        sql`"unitId" = any(${walkIds})`,
        limit,
      ),
    );
    await drain(step, "unitEdges", (tx, limit) =>
      deleteEdgeRows(
        tx,
        reviewUnitDependencies,
        sql`"dependencyId" = any(${walkIds})`,
        limit,
      ),
    );
    await inBatches(step, "units", unitIds, (tx, batch) =>
      tx.delete(reviewUnits).where(inArray(reviewUnits.id, batch)),
    );
    after = walk.at(-1)?.reviewOrder;
    more = walk.length === SNAPSHOT_DELETION_BATCH_SIZE;
  }
}

/**
 * Removes the concept layouts of a snapshot: every edge of a layout first,
 * then its concepts a walk at a time. Their memberships went with the units.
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
    await drain(step, "conceptEdges", (tx, limit) =>
      deleteEdgeRows(
        tx,
        reviewConceptDependencies,
        sql`"layoutId" = ${layoutId}`,
        limit,
      ),
    );
    // Each walk resumes past the last order it removed, so the index scan
    // starts beyond the entries earlier walks left dead.
    for (let after: number | undefined, more = true; more; ) {
      const from = after;
      const walk = await step((tx) =>
        tx
          .select({
            id: reviewConcepts.id,
            reviewOrder: reviewConcepts.reviewOrder,
          })
          .from(reviewConcepts)
          .where(
            and(
              eq(reviewConcepts.layoutId, layoutId),
              from === undefined
                ? undefined
                : gt(reviewConcepts.reviewOrder, from),
            ),
          )
          .orderBy(asc(reviewConcepts.reviewOrder))
          .limit(SNAPSHOT_DELETION_BATCH_SIZE),
      );
      await inBatches(
        step,
        "concepts",
        walk.map(({ id }) => id),
        (tx, batch) =>
          tx.delete(reviewConcepts).where(inArray(reviewConcepts.id, batch)),
      );
      after = walk.at(-1)?.reviewOrder;
      more = walk.length === SNAPSHOT_DELETION_BATCH_SIZE;
    }
  }
  await step((tx) =>
    tx
      .delete(reviewConceptLayouts)
      .where(eq(reviewConceptLayouts.snapshotId, snapshotId)),
  );
}

/**
 * Removes the files of a snapshot and the AI evidence quoting them, and adds
 * the unit versions each file listed to `listedVersions`.
 */
async function deleteSnapshotFiles(
  step: SnapshotDeletionStep,
  snapshotId: string,
  listedVersions: Set<string>,
) {
  for (let after: string | undefined, more = true; more; ) {
    const from = after;
    const walk = await step((tx) =>
      tx
        .select({
          id: snapshotFiles.id,
          path: snapshotFiles.path,
          unitIds: snapshotFiles.unitIds,
        })
        .from(snapshotFiles)
        .where(
          and(
            eq(snapshotFiles.snapshotId, snapshotId),
            from === undefined ? undefined : gt(snapshotFiles.path, from),
          ),
        )
        .orderBy(asc(snapshotFiles.path))
        .limit(SNAPSHOT_DELETION_BATCH_SIZE),
    );
    for (const { unitIds } of walk) {
      for (const id of unitIds ?? []) listedVersions.add(id);
    }
    await inBatches(
      step,
      "files",
      walk.map(({ id }) => id),
      async (tx, batch) => {
        await tx
          .delete(aiJobEvidence)
          .where(inArray(aiJobEvidence.snapshotFileId, batch));
        await tx.delete(snapshotFiles).where(inArray(snapshotFiles.id, batch));
      },
    );
    after = walk.at(-1)?.path;
    more = walk.length === SNAPSHOT_DELETION_BATCH_SIZE;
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
 * the deletion between any two steps and a later call finishes it. A step
 * that hits its statement timeout is rolled back and repeated with a smaller
 * batch. The first step retires the snapshot, which keeps it out of every
 * read and refuses writes to it until it is gone. The foreign keys stay in
 * place.
 *
 * Once the snapshot row is gone, the unit versions it listed that no other
 * snapshot of its pull request lists are deleted as well. A deletion that
 * stops before then, or that raises {@link PublicationBusy} because the pull
 * request is publishing, leaves them to the maintenance sweep of unlisted
 * versions.
 *
 * Returns whether this call removed the snapshot row.
 */
export async function deleteReviewSnapshot(
  step: SnapshotDeletionStep,
  snapshotId: string,
) {
  const pullRequestId = await step(async (tx) => {
    await retireSnapshot(tx, snapshotId);
    const [snapshot] = await tx
      .select({ pullRequestId: reviewSnapshots.pullRequestId })
      .from(reviewSnapshots)
      .where(eq(reviewSnapshots.id, snapshotId));
    return snapshot?.pullRequestId;
  });
  await deleteSnapshotReviewState(step, snapshotId);
  await deleteSnapshotAiJobs(step, snapshotId);
  await deleteSnapshotUnits(step, snapshotId);
  await deleteSnapshotConcepts(step, snapshotId);
  const listedVersions = new Set<string>();
  await deleteSnapshotFiles(step, snapshotId, listedVersions);
  const removed = await step(async (tx) => {
    await tx
      .delete(reviewSnapshotDependencyGraphs)
      .where(eq(reviewSnapshotDependencyGraphs.snapshotId, snapshotId));
    return tx
      .delete(reviewSnapshots)
      .where(eq(reviewSnapshots.id, snapshotId))
      .returning({ id: reviewSnapshots.id });
  });
  if (pullRequestId) {
    try {
      await deleteUnlistedUnitVersions(step, pullRequestId, [
        ...listedVersions,
      ]);
    } catch (cause) {
      if (cause instanceof PublicationBusy) {
        cause.snapshotRemoved = removed.length > 0;
      }
      throw cause;
    }
  }
  return removed.length > 0;
}

/**
 * Deletes those of a pull request's unit versions, among `candidates`, that
 * none of its snapshots lists.
 *
 * Which candidates are still listed is read once, without the publication
 * lock, together with the newest snapshot version at that moment. Each
 * deletion then holds the publication lock and spares any version a snapshot
 * published since lists: publication can name an older version again when
 * the code returns to it, and does so under the same lock.
 */
async function deleteUnlistedUnitVersions(
  step: SnapshotDeletionStep,
  pullRequestId: string,
  candidates: readonly string[],
) {
  if (candidates.length === 0) return;
  const snapshotTable = sql.identifier(getTableName(reviewSnapshots));
  const fileTable = sql.identifier(getTableName(snapshotFiles));
  const versionTable = sql.identifier(getTableName(reviewUnitVersions));
  const listing = await step(async (tx) => {
    const {
      rows: [row],
    } = await tx.execute<{ newest: number; listed: string[] }>(sql`
      select
        (select coalesce(max(version), 0) from ${snapshotTable}
          where "pullRequestId" = ${pullRequestId}) as newest,
        array(
          select distinct member.id
          from ${snapshotTable} snapshot
          join ${fileTable} file on file."snapshotId" = snapshot.id
          cross join lateral unnest(file."unitIds") as member(id)
          where snapshot."pullRequestId" = ${pullRequestId}
            and member.id in (select unnest(${uuidArray(candidates)}))
        ) as listed`);
    return { newest: Number(row?.newest ?? 0), listed: row?.listed ?? [] };
  });
  const listed = new Set(listing.listed);
  const unlisted = candidates.filter((id) => !listed.has(id));
  await inBatches(
    step,
    "unitVersions",
    unlisted,
    (tx, batch) =>
      tx.execute(sql`
        delete from ${versionTable} version
        where version.id = any(${uuidArray(batch)})
          and version."pullRequestId" = ${pullRequestId}
          and not exists (
            select 1
            from ${snapshotTable} snapshot
            join ${fileTable} file on file."snapshotId" = snapshot.id
            cross join lateral unnest(file."unitIds") as member(id)
            where snapshot."pullRequestId" = ${pullRequestId}
              and snapshot.version > ${listing.newest}
              and member.id = version.id
          )`),
    { publication: true },
  );
}
