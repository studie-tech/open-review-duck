import "server-only";

import { createHash, randomUUID } from "node:crypto";
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import {
  aiJobs,
  aiReviewItems,
  pullRequests,
  repositories,
  snapshotFiles,
  sourceBlobs,
} from "@/drizzle/schema";
import { mapWithLimit } from "~/lib/concurrency";
import { sourcePolicyDecision } from "~/server/ai/source-policy";
import type { db as database } from "~/server/db";
import { applicableRepositoryRules } from "~/server/repo-reviews/rules";
import { readSourceText } from "~/server/storage/source-blobs";
import type { DeepReviewItemState } from "./coverage";
import { reviewedFingerprints } from "./review-lineage";
import { rulebookCorpusDigest } from "./rulebooks";
import {
  compareReviewOrder,
  type ReviewCandidateFile,
  type ReviewExcludeReason,
  selectReviewFiles,
} from "./selection";

type Database = typeof database;
type Reader = { query: Database["query"] };
type BlobRow = typeof sourceBlobs.$inferSelect;
type ReviewParentJob = typeof aiJobs.$inferSelect;

/**
 * The per-file source ceiling.
 *
 * A property of the plan rather than of the run, so it is deliberately not
 * `AI_MAX_SOURCE_BYTES` — that bounds the bytes a whole investigation may read,
 * and using it here would admit a single file large enough to exhaust the run
 * on its own.
 */
const DEFAULT_MAX_SOURCE_BYTES = 2 << 20;

// Every selected file is read once before the parent job can leave the queued
// state the UI polls on, and a hosted read is a signed URL plus a fetch. The
// window hides that latency across a wide pull request while keeping the bytes
// held at a handful of files.
const SOURCE_POLICY_CONCURRENCY = 8;

// Keep bulk inserts comfortably below PostgreSQL's 65,535 bind-parameter
// ceiling even if a row gains another explicit column later.
const CHILD_JOB_INSERT_BATCH_SIZE = 500;
const REVIEW_ITEM_INSERT_BATCH_SIZE = 500;

/** The parent columns a child job copies instead of re-resolving. */
type ReviewChildJobParent = Pick<
  ReviewParentJob,
  | "id"
  | "workspaceId"
  | "pullRequestId"
  | "snapshotId"
  | "userId"
  | "model"
  | "provider"
  | "agentVersion"
  | "reviewScope"
  | "reviewPurpose"
>;

interface CreateReviewChildJobInput {
  parent: ReviewChildJobParent;
  /** When the job ended, for a file whose earlier review still holds. */
  completedAt?: Date;
  kind: "review_file" | "review_survey";
  ruleConfigDigest: string;
  /** Chosen by the caller, so an item row can reference the job it names. */
  id: string;
}

export interface ReviewItemFingerprintInput {
  workspaceId: string;
  /** What reviews the file, and what it is told to report. */
  provider: string | null;
  model: string | null;
  agentVersion: number;
  minimumSeverity: string;
  path: string;
  currentBlobDigest: string | null;
  previousBlobDigest: string | null;
  ruleConfigDigest: string;
}

interface SealedReviewItem {
  itemId: string;
  path: string;
  changeType: string;
  changedLineCount: number;
  state: DeepReviewItemState;
  /** Null for a waived item: nothing was dispatched for it. */
  childJobId: string | null;
  fingerprint: string;
  reason: string | null;
}

export interface SealedReviewPlan {
  parentJobId: string;
  ruleConfigDigest: string;
  /** `"skipped"` when the sealed plan selected no file at all, else null. */
  terminalState: "skipped" | null;
  items: SealedReviewItem[];
  surveyJobId: string | null;
  itemCount: number;
  selectedCount: number;
  waivedCount: number;
}

export interface SealReviewPlanOptions {
  maxSourceBytes?: number;
  now?: Date;
}

interface PlanFile {
  candidate: ReviewCandidateFile;
  currentBlob: BlobRow | null;
  previousBlob: BlobRow | null;
}

interface WaivedPlanFile {
  file: ReviewCandidateFile;
  reason: ReviewExcludeReason;
}

/**
 * Builds one deep-review child job row for the fan-out's batched insert.
 *
 * Deliberately not `createAiJob`: that opens its own transaction, takes a
 * database rather than a transaction handle, and runs a full snapshot
 * hydration before it — one per child, against a pool of five. Scope is
 * copied from the parent row and never re-resolved, because `jobScope` picks
 * the newest snapshot by version and a re-sync mid-run would otherwise split
 * one review across two revisions.
 */
function reviewChildJobRow(
  input: CreateReviewChildJobInput,
): typeof aiJobs.$inferInsert {
  return {
    id: input.id,
    workspaceId: input.parent.workspaceId,
    pullRequestId: input.parent.pullRequestId,
    snapshotId: input.parent.snapshotId,
    userId: input.parent.userId,
    kind: input.kind,
    parentJobId: input.parent.id,
    ruleConfigDigest: input.ruleConfigDigest,
    reviewScope: input.parent.reviewScope,
    reviewPurpose: input.parent.reviewPurpose,
    agentVersion: input.parent.agentVersion,
    status: input.completedAt ? "completed" : "queued",
    completedAt: input.completedAt,
    model: input.parent.model,
    provider: input.parent.provider,
    // The parent holds the run's only reservation. A child that reserved
    // quota of its own would multiply one review's reservation by the width
    // of the fan-out and strand it if the child never runs.
    reservedInputTokens: 0,
    reservedOutputTokens: 0,
    reservedMicroUsd: 0,
  };
}

/**
 * Derives the reuse key for one file's change as one reviewer would read it.
 *
 * It names the file's contents rather than the commit, so a file that later
 * commits leave alone keeps its key.
 *
 * `workspaceId` is inside the hash as well as in every lookup predicate that
 * uses it: without it one workspace's findings would be reused into another
 * workspace's run.
 */
export function reviewItemFingerprint(input: ReviewItemFingerprintInput) {
  // Length-prefixed rather than joined by a separator, because a repository
  // path may legally contain any byte including a newline, and two different
  // (path, digest) pairs must never render to the same string.
  const material = [
    input.workspaceId,
    input.provider ?? "",
    input.model ?? "",
    String(input.agentVersion),
    input.minimumSeverity,
    input.path,
    input.currentBlobDigest ?? "",
    input.previousBlobDigest ?? "",
    input.ruleConfigDigest,
  ]
    .map((field) => `${field.length}:${field}`)
    .join("");
  return createHash("sha256").update(material).digest("hex");
}

/** Parent statuses a plan must not be sealed under: the run already ended. */
const STOPPED_PARENT_STATUSES: ReadonlySet<string> = new Set([
  "completed",
  "failed",
  "cancelled",
]);

/** Loads the deep-review parent whose plan is being sealed. */
async function readReviewParent(reader: Reader, parentJobId: string) {
  const parent = await reader.query.aiJobs.findFirst({
    where: eq(aiJobs.id, parentJobId),
  });
  if (!parent) throw new Error("Deep review parent job not found");
  if (parent.kind !== "review") {
    throw new Error("Deep review plan requires a review job");
  }
  return parent;
}

/** Loads the repository whose settings shape what a review reports. */
async function readReviewedRepository(db: Database, pullRequestId: string) {
  const [repository] = await db
    .select({ reviewMinimumSeverity: repositories.reviewMinimumSeverity })
    .from(pullRequests)
    .innerJoin(repositories, eq(pullRequests.repositoryId, repositories.id))
    .where(eq(pullRequests.id, pullRequestId));
  if (!repository) throw new Error("Deep review repository not found");
  return repository;
}

/** Orders sealed items the way the run reviews them. */
function compareSealedItems(left: SealedReviewItem, right: SealedReviewItem) {
  // A waived item has nothing to dispatch, so it sorts behind every selected
  // one however large its change was.
  const waived =
    Number(left.childJobId === null) - Number(right.childJobId === null);
  return waived || compareReviewOrder(left, right);
}

/** Rebuilds an already-sealed plan so a replayed step seals nothing twice. */
async function readSealedPlan(
  reader: Reader,
  parent: ReviewParentJob,
): Promise<SealedReviewPlan | null> {
  const rows = await reader.query.aiReviewItems.findMany({
    where: eq(aiReviewItems.parentJobId, parent.id),
    orderBy: [asc(aiReviewItems.path)],
  });
  const children = await reader.query.aiJobs.findMany({
    where: eq(aiJobs.parentJobId, parent.id),
  });
  const surveyJobId =
    children.find((child) => child.kind === "review_survey")?.id ?? null;
  // Item rows, survey children, and the parent terminal state are written in
  // one transaction. The caller may have loaded `parent` before that commit,
  // so a concurrent sealer can see items while still holding a queued
  // snapshot. Re-read after the rows so skipped is taken from a snapshot at
  // least as new as them.
  const current =
    rows.length > 0 || surveyJobId
      ? await readReviewParent(reader, parent.id)
      : parent;
  // A sealed plan that selected nothing has no item rows to find it by, so
  // either the terminal state or its survey child proves it ran.
  const skipped = current.deepReviewTerminalState === "skipped";
  if (rows.length === 0 && !skipped && !surveyJobId) return null;
  const items = rows.map((row) => ({
    itemId: row.id,
    path: row.path,
    changeType: row.changeType,
    changedLineCount: row.changedLineCount,
    state: row.state,
    childJobId: row.childJobId,
    fingerprint: row.fingerprint,
    reason: row.reason,
  }));
  items.sort(compareSealedItems);
  return sealedReviewPlan({
    parentJobId: parent.id,
    ruleConfigDigest: current.ruleConfigDigest ?? rulebookCorpusDigest(),
    skipped,
    items,
    surveyJobId,
  });
}

/** Assembles the plan's counted view, derived only from its item rows. */
function sealedReviewPlan(input: {
  parentJobId: string;
  ruleConfigDigest: string;
  skipped: boolean;
  items: SealedReviewItem[];
  surveyJobId: string | null;
}): SealedReviewPlan {
  // Counted by whether a child was dispatched, not by item state: states move
  // on as the run progresses, and the denominator must not move with them.
  const selectedCount = input.items.filter(
    (item) => item.childJobId !== null,
  ).length;
  return {
    parentJobId: input.parentJobId,
    ruleConfigDigest: input.ruleConfigDigest,
    terminalState: input.skipped ? "skipped" : null,
    items: input.items,
    surveyJobId: input.surveyJobId,
    itemCount: input.items.length,
    selectedCount,
    waivedCount: input.items.length - selectedCount,
  };
}

/**
 * Returns a blob only when its bytes can actually be read.
 *
 * A blob still uploading, or one whose upload failed, is not source: treating
 * it as source would dispatch a scout with nothing to read and record the
 * failure as the file's fault.
 */
function readySourceBlob(blobs: Map<string, BlobRow>, id: string | null) {
  if (!id) return null;
  const blob = blobs.get(id);
  return blob && blob.state === "ready" ? blob : null;
}

/** Loads the snapshot's changed files with the blobs they resolve to. */
async function loadPlanFiles(reader: Reader, snapshotId: string) {
  // Deliberately unlimited: this read is the coverage denominator, so a row
  // left behind here is a file that is neither reviewed nor recorded as
  // waived while the run still reports having covered everything.
  const files = await reader.query.snapshotFiles.findMany({
    where: eq(snapshotFiles.snapshotId, snapshotId),
    orderBy: [asc(snapshotFiles.path)],
  });
  const blobIds = [
    ...new Set(
      files.flatMap((file) =>
        [file.currentBlobId, file.previousBlobId].filter(
          (id): id is string => id !== null,
        ),
      ),
    ),
  ];
  const blobs =
    blobIds.length > 0
      ? await reader.query.sourceBlobs.findMany({
          where: inArray(sourceBlobs.id, blobIds),
        })
      : [];
  const byId = new Map(blobs.map((blob) => [blob.id, blob]));
  return files.map<PlanFile>((file) => {
    const currentBlob = readySourceBlob(byId, file.currentBlobId);
    const previousBlob = readySourceBlob(byId, file.previousBlobId);
    return {
      currentBlob,
      previousBlob,
      candidate: {
        path: file.path,
        changeType: file.changeType,
        isBinary: file.isBinary,
        skipReason:
          file.skipReason === "too_large" ? file.skipReason : undefined,
        // `snapshot_file` carries no byte count of its own. Explicit source
        // exclusions are preserved separately above.
        sourceBytes: currentBlob?.byteLength ?? 0,
        hasCurrentSource: currentBlob !== null,
        hasPreviousSource: previousBlob !== null,
        changedLineCount: file.additions + file.deletions,
      },
    };
  });
}

/**
 * Returns the source-policy waiver for one selected file, or null.
 *
 * Sealing is the last point at which a file can be refused before a child job
 * exists for it, and a detected secret should not be dispatched anywhere. The
 * scout's read tools re-apply the same decision, so this is the outer of two
 * gates.
 */
async function sourcePolicyReason(
  file: PlanFile,
): Promise<ReviewExcludeReason | null> {
  const blob = file.currentBlob ?? file.previousBlob;
  let source = "";
  if (blob) {
    try {
      source = await readSourceText(blob);
    } catch {
      // Unreadable bytes can be neither cleared for the policy nor reviewed,
      // so the file is reported as the missing source it turned out to be.
      return "no_source";
    }
  }
  const decision = sourcePolicyDecision(file.candidate.path, source);
  return decision.allowed ? null : decision.reason;
}

/**
 * Splits the snapshot's files into those a run would dispatch and those it
 * waives, before any source is read.
 *
 * Shared by sealing and by the pre-launch preview so the two cannot disagree
 * about which files a run covers. A compliance run only reviews files that at
 * least one file rule applies to.
 */
function partitionPlanCandidates(
  files: readonly PlanFile[],
  parent: Pick<ReviewParentJob, "reviewPurpose" | "reviewRules">,
  options: Pick<SealReviewPlanOptions, "maxSourceBytes">,
) {
  const complianceRules = parent.reviewRules ?? [];
  const allCandidates = files.map((file) => file.candidate);
  const withoutApplicableRule =
    parent.reviewPurpose === "compliance"
      ? allCandidates.filter(
          (file) =>
            applicableRepositoryRules(complianceRules, file.path, "file")
              .length === 0,
        )
      : [];
  const withoutApplicableRulePaths = new Set(
    withoutApplicableRule.map(({ path }) => path),
  );
  const selection = selectReviewFiles(
    allCandidates.filter(({ path }) => !withoutApplicableRulePaths.has(path)),
    { maxSourceBytes: options.maxSourceBytes ?? DEFAULT_MAX_SOURCE_BYTES },
  );
  return {
    selected: selection.selected,
    waived: [
      ...selection.waived,
      ...withoutApplicableRule.map((file) => ({
        file,
        reason: "no_applicable_rule" as const,
      })),
    ] satisfies WaivedPlanFile[],
  };
}

/**
 * Reports whether a plan gets the cross-file survey agent: any run that
 * reviews a file does, and so does a compliance run with a repository rule.
 */
function planNeedsSurvey(
  selectedCount: number,
  parent: Pick<ReviewParentJob, "reviewPurpose" | "reviewRules">,
) {
  return (
    selectedCount > 0 ||
    (parent.reviewPurpose === "compliance" &&
      (parent.reviewRules ?? []).some((rule) => rule.scope === "repository"))
  );
}

export interface ReviewPlanPreview {
  /**
   * Files a run would dispatch an agent for, with their source size and the
   * changed-line count that decides when the run reaches them.
   */
  selected: Array<{
    path: string;
    sourceBytes: number;
    changedLineCount: number;
  }>;
  /** Files a run would record as waived, with the reason it would give. */
  waived: Array<{ path: string; reason: ReviewExcludeReason }>;
  /** Whether the run would also dispatch the cross-file survey agent. */
  survey: boolean;
}

/**
 * Predicts the plan a run of this snapshot would seal, without sealing it.
 *
 * Path rules, including the protected-path half of the source policy, are
 * applied exactly as sealing applies them. A secret found inside a file's
 * source is not: detecting one means reading every file, so such a file is
 * counted as selected here and waived only when the run seals its plan.
 */
export async function previewReviewPlan(
  reader: Reader,
  input: Pick<ReviewParentJob, "snapshotId" | "reviewPurpose" | "reviewRules">,
): Promise<ReviewPlanPreview> {
  const files = await loadPlanFiles(reader, input.snapshotId);
  const selection = partitionPlanCandidates(files, input, {});
  const preview: ReviewPlanPreview = {
    survey: false,
    selected: [],
    waived: selection.waived.map(({ file, reason }) => ({
      path: file.path,
      reason,
    })),
  };
  for (const file of selection.selected) {
    const decision = sourcePolicyDecision(file.path, "");
    if (decision.allowed) {
      preview.selected.push({
        path: file.path,
        sourceBytes: file.sourceBytes,
        changedLineCount: file.changedLineCount,
      });
    } else {
      preview.waived.push({ path: file.path, reason: decision.reason });
    }
  }
  preview.survey = planNeedsSurvey(preview.selected.length, input);
  return preview;
}

/**
 * Freezes the coverage denominator and creates every child job at once.
 *
 * The whole plan is one transaction under one advisory lock, taken before any
 * concurrency exists, so a denominator can never grow while agents are running
 * and a replayed step reseals nothing. Selecting no file is a `skipped` run
 * rather than an error: selection happens in the first durable step, long
 * after the mutation that started the job has returned.
 */
export async function sealReviewPlan(
  db: Database,
  parentJobId: string,
  options: SealReviewPlanOptions = {},
): Promise<SealedReviewPlan> {
  const parent = await readReviewParent(db, parentJobId);
  const alreadySealed = await readSealedPlan(db, parent);
  if (alreadySealed) return alreadySealed;
  const ruleConfigDigest = parent.ruleConfigDigest ?? rulebookCorpusDigest();
  const [files, repository] = await Promise.all([
    loadPlanFiles(db, parent.snapshotId),
    readReviewedRepository(db, parent.pullRequestId),
  ]);
  const byPath = new Map(files.map((file) => [file.candidate.path, file]));
  /** Derives the reuse key of one file of this plan. */
  const fingerprintOf = ({ path }: ReviewCandidateFile) => {
    const file = byPath.get(path);
    return reviewItemFingerprint({
      workspaceId: parent.workspaceId,
      provider: parent.provider,
      model: parent.model,
      agentVersion: parent.agentVersion,
      minimumSeverity: repository.reviewMinimumSeverity,
      path,
      currentBlobDigest: file?.currentBlob?.digest ?? null,
      previousBlobDigest: file?.previousBlob?.digest ?? null,
      ruleConfigDigest,
    });
  };
  const selection = partitionPlanCandidates(files, parent, options);
  const waived: WaivedPlanFile[] = [...selection.waived];
  const selected: ReviewCandidateFile[] = [];
  // Read outside the transaction: the source is object storage I/O, which has
  // no business holding a database transaction open. Only the decision is
  // kept, so the bytes in flight are bounded by the window rather than by the
  // size of the pull request.
  const decisions = await mapWithLimit(
    selection.selected,
    SOURCE_POLICY_CONCURRENCY,
    async (candidate) => {
      const file = byPath.get(candidate.path);
      const reason = file ? await sourcePolicyReason(file) : "no_source";
      return { candidate, reason };
    },
  );
  for (const { candidate, reason } of decisions) {
    if (reason) waived.push({ file: candidate, reason });
    else selected.push(candidate);
  }
  const reviewed = await reviewedFingerprints(db, parent);
  // Somebody who asks again when nothing is left to review wants a new look.
  const startsOver =
    !parent.automatic &&
    selected.every((candidate) => reviewed.has(fingerprintOf(candidate)));
  const startedAt = options.now ?? new Date();
  return db.transaction(async (tx) => {
    await tx.execute(
      sql`select pg_advisory_xact_lock(hashtext(${`deep-review:plan:${parentJobId}`}))`,
    );
    // The row lock orders this seal against a stop: `ai.cancel` writes the
    // parent row before it closes the tree, so either the stop lands first and
    // is seen here, or it waits until the children below exist and closes them.
    const [lock] = await tx
      .select({ status: aiJobs.status, cancelledAt: aiJobs.cancelledAt })
      .from(aiJobs)
      .where(eq(aiJobs.id, parentJobId))
      .for("update");
    if (!lock || lock.cancelledAt || STOPPED_PARENT_STATUSES.has(lock.status)) {
      return sealedReviewPlan({
        parentJobId,
        ruleConfigDigest,
        skipped: true,
        items: [],
        surveyJobId: null,
      });
    }
    const current = await readReviewParent(tx, parentJobId);
    const raced = await readSealedPlan(tx, current);
    if (raced) return raced;
    const rows: (typeof aiReviewItems.$inferInsert)[] = [];
    const items: SealedReviewItem[] = [];
    /** Records one item row and the sealed view the caller receives. */
    const addItem = (
      candidate: ReviewCandidateFile,
      state: "selected" | "reused" | "waived",
      childJobId: string | null,
      reason: ReviewExcludeReason | null,
    ) => {
      const fingerprint = fingerprintOf(candidate);
      const item: SealedReviewItem = {
        itemId: randomUUID(),
        path: candidate.path,
        changeType: candidate.changeType,
        changedLineCount: candidate.changedLineCount,
        state,
        childJobId,
        fingerprint,
        // The reason is stored as its own code, not as a sentence: the run
        // summary and the UI group waivers by it, and a sentence would have
        // to be parsed back into one.
        reason,
      };
      items.push(item);
      rows.push({
        id: item.itemId,
        parentJobId,
        workspaceId: current.workspaceId,
        childJobId,
        path: item.path,
        changeType: item.changeType,
        changedLineCount: item.changedLineCount,
        state: item.state,
        reason: item.reason,
        fingerprint,
      });
    };
    // Ids are generated here rather than returned by the insert, so item rows
    // can name their child before the bounded batches are written under the
    // plan advisory lock.
    const childRows: (typeof aiJobs.$inferInsert)[] = [];
    for (const candidate of selected) {
      const childId = randomUUID();
      const reused = !startsOver && reviewed.has(fingerprintOf(candidate));
      // A reused file has a job as well: the findings that carry over from
      // its earlier review have to name one.
      childRows.push(
        reviewChildJobRow({
          parent: current,
          kind: "review_file",
          ruleConfigDigest,
          id: childId,
          completedAt: reused ? startedAt : undefined,
        }),
      );
      addItem(candidate, reused ? "reused" : "selected", childId, null);
    }
    for (const entry of waived) {
      addItem(entry.file, "waived", null, entry.reason);
    }
    const needsSurvey = planNeedsSurvey(selected.length, current);
    const surveyJobId = needsSurvey ? randomUUID() : null;
    if (surveyJobId) {
      childRows.push(
        reviewChildJobRow({
          parent: current,
          kind: "review_survey",
          ruleConfigDigest,
          id: surveyJobId,
        }),
      );
    }
    for (
      let offset = 0;
      offset < childRows.length;
      offset += CHILD_JOB_INSERT_BATCH_SIZE
    ) {
      await tx
        .insert(aiJobs)
        .values(childRows.slice(offset, offset + CHILD_JOB_INSERT_BATCH_SIZE));
    }
    for (
      let offset = 0;
      offset < rows.length;
      offset += REVIEW_ITEM_INSERT_BATCH_SIZE
    ) {
      await tx
        .insert(aiReviewItems)
        .values(rows.slice(offset, offset + REVIEW_ITEM_INSERT_BATCH_SIZE))
        // Replay is free: the unique index on (parentJobId, path) is what the
        // denominator's identity is, so a second attempt writes nothing.
        .onConflictDoNothing({
          target: [aiReviewItems.parentJobId, aiReviewItems.path],
        });
    }
    await tx
      .update(aiJobs)
      .set({
        // Load-bearing, and written nowhere else on this path: `startAiJob`
        // leaves the parent queued until this worker begins, the UI polls every
        // non-terminal state, and the wall-clock limit has no anchor to measure
        // from without `startedAt`.
        status: "running",
        startedAt: current.startedAt ?? startedAt,
        progress: 1,
        ruleConfigDigest,
        deepReviewTerminalState: needsSurvey ? null : "skipped",
      })
      .where(
        and(
          eq(aiJobs.id, parentJobId),
          inArray(aiJobs.status, ["queued", "running"]),
        ),
      );
    items.sort(compareSealedItems);
    return sealedReviewPlan({
      parentJobId,
      ruleConfigDigest,
      skipped: !needsSurvey,
      items,
      surveyJobId,
    });
  });
}
