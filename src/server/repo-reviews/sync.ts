import "server-only";

import { and, asc, desc, eq, gt, inArray, isNull, sql } from "drizzle-orm";
import {
  providerConnections,
  pullRequests,
  repositories,
  repositoryBranchMonitors,
  reviewSnapshots,
  reviewUnits,
  reviewWaits,
  signOffs,
  snapshotFiles,
  sourceBlobs,
} from "@/drizzle/schema";
import { mapWithLimit } from "~/lib/concurrency";
import { REPOSITORY_SYNC_PROGRESS } from "~/lib/repository-sync-progress";
import {
  CURRENT_ANALYSIS_VERSION,
  changedFileLineCounts,
} from "~/server/analysis/engine";
import {
  type AnalyzedUnit,
  isLikelyBinaryFile,
  type SourceFile,
} from "~/server/analysis/types";
import type { db as database } from "~/server/db";
import { selectByIdsInChunks } from "~/server/db/select-in-chunks";
import { providerForConnection } from "~/server/providers/credentials";
import {
  persistSourceBlob,
  prepareSourceBlobs,
  readSourceText,
  sourceDigest,
} from "~/server/storage/source-blobs";
import {
  persistSnapshotAnalysis,
  prepareSnapshotAnalysis,
  publishUnitVersions,
  snapshotFileUnitColumns,
  snapshotUnitVersionsByDigest,
} from "~/server/sync/persist-snapshot-analysis";
import {
  lockSnapshotPublication,
  repositoryBranchExternalId,
} from "~/server/sync/publication-lock";
import { pruneReviewSnapshotsAndDrain } from "~/server/workflows/retention-drain-start";
import { startUnitStorageBackfillQuietly } from "~/server/workflows/unit-storage-backfill-start";
import { analyzeRepository } from "./isolated-analysis";

type Database = typeof database;

// A full-repository review should not turn the alphabetical tail of an
// ordinary codebase into "oversized" waivers merely because earlier sources
// filled a small aggregate allowance. Individual files remain bounded so one
// generated artifact cannot consume the whole snapshot budget.
export const REPOSITORY_SOURCE_BUDGET_BYTES = 100_000_000;
export const MAX_REPOSITORY_FILE_BYTES = 5 * 1024 * 1024;
const SNAPSHOT_FILE_INSERT_BATCH_SIZE = 500;

export { REPOSITORY_SYNC_PROGRESS } from "~/lib/repository-sync-progress";

const REPOSITORY_FILE_READ_BATCH_SIZE = 4;
const REPOSITORY_BULK_READ_BATCH_SIZE = 50;

/** Maps completed work into a bounded durable progress interval. */
function progressWithin(
  start: number,
  end: number,
  completed: number,
  total: number,
) {
  if (total <= 0) return end;
  return Math.min(end, start + Math.floor(((end - start) * completed) / total));
}

/** Counts known file changes without inventing diffs for unavailable sources. */
export function repositoryChangedFileCount(files: readonly SourceFile[]) {
  return files.filter(
    (file) =>
      file.changeType !== "modified" ||
      (!file.skipReason &&
        !file.isBinary &&
        (file.previousSourceUnavailable ||
          (file.previousContent !== undefined &&
            file.previousContent !== file.content))),
  ).length;
}

interface PreviousRepositoryFile {
  path: string;
  isBinary: boolean;
  /** The ready object holding the preceding text, when one was stored. */
  blob?: Pick<
    typeof sourceBlobs.$inferSelect,
    "state" | "objectKey" | "digest" | "encoding"
  >;
}

/** Counts displayed source lines without the trailing-newline phantom row. */
function countLines(content: string) {
  if (!content) return 0;
  const lines = content.split("\n");
  return lines.at(-1) === "" ? lines.length - 1 : lines.length;
}

/** Totals the lines a branch capture adds and removes, and its changed files. */
function branchLineCounts(files: readonly SourceFile[]) {
  return {
    additions: files
      .filter(({ changeType }) => changeType !== "deleted")
      .reduce(
        (total, file) =>
          total +
          Math.max(
            0,
            countLines(file.content) - countLines(file.previousContent ?? ""),
          ),
        0,
      ),
    deletions: files.reduce(
      (total, file) =>
        total +
        (file.changeType === "deleted"
          ? countLines(file.content)
          : Math.max(
              0,
              countLines(file.previousContent ?? "") - countLines(file.content),
            )),
      0,
    ),
    changedFiles: repositoryChangedFileCount(files),
  };
}

/**
 * Lets go of a capture's text once publication no longer reads it.
 *
 * Every stage before publication reads the tree's text: storage writes it,
 * and the layout matches unit names against unit sources and maps line ranges
 * to byte ranges. Publication reads only identities, ranges and counts, which
 * are settled by then, yet it is the longest stage, and the text — every file
 * on both sides, which each unit's source shares — would otherwise be held to
 * its end.
 */
function releaseSourceText(files: SourceFile[], units: AnalyzedUnit[]) {
  for (const file of files) {
    file.content = "";
    file.previousContent = undefined;
  }
  for (const unit of units) {
    unit.source = "";
    unit.previousSource = undefined;
  }
}

/**
 * Lists the current files of the preceding full-tree snapshot.
 *
 * Only where each preceding text is stored is loaded here. Nearly every file
 * of a branch is unchanged between two captures, so its preceding text is the
 * text just downloaded, and reading it back from storage would cost a request
 * and a second copy in memory for every file of the tree.
 */
async function previousRepositoryFiles(
  db: Database,
  snapshotId: string | undefined,
) {
  if (!snapshotId) return new Map<string, PreviousRepositoryFile>();
  const files = await db.query.snapshotFiles.findMany({
    columns: {
      path: true,
      changeType: true,
      currentBlobId: true,
      isBinary: true,
      skipReason: true,
    },
    where: eq(snapshotFiles.snapshotId, snapshotId),
  });
  const currentFiles = files.filter(
    (file) => file.changeType !== "deleted" && file.currentBlobId,
  );
  const blobIds = currentFiles.flatMap((file) =>
    file.currentBlobId ? [file.currentBlobId] : [],
  );
  const blobs = await selectByIdsInChunks(blobIds, (chunk) =>
    db.query.sourceBlobs.findMany({
      columns: {
        id: true,
        state: true,
        objectKey: true,
        digest: true,
        encoding: true,
      },
      where: inArray(sourceBlobs.id, chunk),
    }),
  );
  const blobById = new Map(blobs.map((blob) => [blob.id, blob]));
  return new Map(
    currentFiles.map((file) => {
      const blob = file.currentBlobId
        ? blobById.get(file.currentBlobId)
        : undefined;
      const readable =
        !file.isBinary && !file.skipReason && blob?.state === "ready";
      return [
        file.path,
        {
          path: file.path,
          isBinary: file.isBinary,
          blob: readable ? blob : undefined,
        },
      ] as const;
    }),
  );
}

/**
 * Resolves the text a file had in the preceding snapshot.
 *
 * Unchanged text is the downloaded text itself, recognized by its digest, so
 * it is neither read from storage nor held twice.
 */
async function previousText(
  prior: PreviousRepositoryFile,
  current?: { content: string; digest: string },
) {
  if (!prior.blob) return undefined;
  if (current && current.digest === prior.blob.digest) return current.content;
  try {
    return await readSourceText(prior.blob);
  } catch {
    return undefined;
  }
}

/** Downloads a complete branch tree and attaches its preceding revision. */
export async function downloadRepositoryFiles(
  db: Database,
  input: {
    monitorId: string;
    repositoryExternalId: string;
    ref: string;
    previousSnapshotId?: string;
    onProgress?: (progress: number) => Promise<void>;
  },
  provider: Awaited<ReturnType<typeof providerForConnection>>,
) {
  const [paths, previous] = await Promise.all([
    provider.listRepositoryFiles(input.repositoryExternalId, input.ref),
    previousRepositoryFiles(db, input.previousSnapshotId),
  ]);
  await input.onProgress?.(REPOSITORY_SYNC_PROGRESS.downloading);
  const orderedPaths = [...paths].sort((left, right) =>
    left.localeCompare(right),
  );
  const currentPathSet = new Set(orderedPaths);
  // Each current tree gets the configured 100,000,000-byte allowance.
  // Comparison may hold the preceding side as well, so its 200,000,000-byte
  // allowance does not silently halve current-tree coverage after first sync.
  const comparisonBudget = REPOSITORY_SOURCE_BUDGET_BYTES * 2;
  let usedBytes = 0;
  let currentBytes = 0;
  let exhausted = false;
  const current: SourceFile[] = [];
  let lastDownloadProgress: number = REPOSITORY_SYNC_PROGRESS.downloading;
  const fetchBatchSize = provider.getFileContents
    ? REPOSITORY_BULK_READ_BATCH_SIZE
    : REPOSITORY_FILE_READ_BATCH_SIZE;
  for (let offset = 0; offset < orderedPaths.length; offset += fetchBatchSize) {
    if (
      exhausted ||
      currentBytes >= REPOSITORY_SOURCE_BUDGET_BYTES ||
      usedBytes >= comparisonBudget
    ) {
      for (const path of orderedPaths.slice(offset)) {
        current.push({
          path,
          content: "",
          skipReason: "too_large",
          binaryHash: `${input.ref}:${path}`,
          changeType: previous.has(path) ? "modified" : "added",
          reviewWholeFile: true,
        });
      }
      break;
    }
    const batchPaths = orderedPaths.slice(offset, offset + fetchBatchSize);
    const readablePaths = batchPaths.filter(
      (path) => !isLikelyBinaryFile(path),
    );
    const bulkContents = provider.getFileContents
      ? await provider.getFileContents(
          input.repositoryExternalId,
          readablePaths,
          input.ref,
          MAX_REPOSITORY_FILE_BYTES,
        )
      : undefined;
    const bulkContentByPath = new Map(
      bulkContents?.map((file) => [file.path, file]),
    );
    const downloaded = await mapWithLimit(
      batchPaths,
      REPOSITORY_FILE_READ_BATCH_SIZE,
      async (path): Promise<SourceFile> => {
        const prior = previous.get(path);
        if (isLikelyBinaryFile(path)) {
          return {
            path,
            content: "",
            isBinary: true,
            binaryHash: `${input.ref}:${path}`,
            changeType: prior ? "modified" : "added",
            reviewWholeFile: true,
          };
        }
        const bulkContent = bulkContentByPath.get(path);
        if (bulkContent?.isBinary) {
          return {
            path,
            content: "",
            isBinary: true,
            binaryHash: `${input.ref}:${path}`,
            changeType: prior ? "modified" : "added",
            reviewWholeFile: true,
          };
        }
        const content = provider.getFileContents
          ? bulkContent?.content
          : await provider.getFileContent(
              input.repositoryExternalId,
              path,
              input.ref,
              MAX_REPOSITORY_FILE_BYTES,
            );
        if (content === undefined) {
          return {
            path,
            content: "",
            skipReason: "too_large",
            binaryHash: `${input.ref}:${path}`,
            changeType: prior ? "modified" : "added",
            reviewWholeFile: true,
          };
        }
        if (isLikelyBinaryFile(path, content)) {
          return {
            path,
            content: "",
            isBinary: true,
            binaryHash: `${input.ref}:${path}`,
            changeType: prior ? "modified" : "added",
            reviewWholeFile: true,
          };
        }
        const previousContent = prior
          ? await previousText(prior, {
              content,
              digest: sourceDigest(Buffer.from(content)),
            })
          : undefined;
        return {
          path,
          content,
          previousContent,
          previousSourceUnavailable: Boolean(
            prior && previousContent === undefined,
          ),
          changeType: prior ? "modified" : "added",
          reviewWholeFile: true,
        };
      },
    );
    for (const file of downloaded) {
      if (file.skipReason || file.isBinary) {
        current.push(file);
        continue;
      }
      if (exhausted) {
        current.push({
          ...file,
          content: "",
          previousContent: undefined,
          skipReason: "too_large",
          binaryHash: `${input.ref}:${file.path}`,
        });
        continue;
      }
      const fileCurrentBytes = Buffer.byteLength(file.content);
      const bytes =
        fileCurrentBytes + Buffer.byteLength(file.previousContent ?? "");
      if (
        currentBytes + fileCurrentBytes > REPOSITORY_SOURCE_BUDGET_BYTES ||
        usedBytes + bytes > comparisonBudget
      ) {
        exhausted = true;
        current.push({
          ...file,
          content: "",
          previousContent: undefined,
          skipReason: "too_large",
          binaryHash: `${input.ref}:${file.path}`,
        });
        continue;
      }
      currentBytes += fileCurrentBytes;
      usedBytes += bytes;
      current.push(file);
    }
    const nextDownloadProgress = progressWithin(
      REPOSITORY_SYNC_PROGRESS.downloading,
      REPOSITORY_SYNC_PROGRESS.analyzing - 1,
      Math.min(offset + batchPaths.length, orderedPaths.length),
      orderedPaths.length,
    );
    if (nextDownloadProgress > lastDownloadProgress) {
      lastDownloadProgress = nextDownloadProgress;
      await input.onProgress?.(nextDownloadProgress);
    }
  }
  const removed = [...previous.values()].filter(
    (file) => !currentPathSet.has(file.path),
  );
  const removedTexts = exhausted
    ? []
    : await mapWithLimit(
        removed,
        REPOSITORY_FILE_READ_BATCH_SIZE,
        async (file) => (file.isBinary ? undefined : previousText(file)),
      );
  const deleted = removed.map((file, index): SourceFile => {
    const content = removedTexts[index];
    const bytes = content === undefined ? 0 : Buffer.byteLength(content);
    if (
      content !== undefined &&
      !exhausted &&
      !file.isBinary &&
      usedBytes + bytes <= comparisonBudget
    ) {
      usedBytes += bytes;
      return {
        path: file.path,
        content,
        changeType: "deleted",
        reviewWholeFile: true,
      };
    }
    return {
      path: file.path,
      content: "",
      isBinary: file.isBinary,
      skipReason: file.isBinary ? undefined : "too_large",
      binaryHash: `deleted:${input.monitorId}:${file.path}`,
      changeType: "deleted",
      reviewWholeFile: true,
    };
  });
  return [...current, ...deleted];
}

/** Counts a snapshot's review units, leaving out whole-file context units. */
function reviewableUnitCount(db: Database, snapshotId: string) {
  return db.$count(
    reviewUnits,
    and(
      eq(reviewUnits.snapshotId, snapshotId),
      sql`${reviewUnits.kind} <> 'file'`,
    ),
  );
}

/**
 * Reports whether a snapshot already reads this head with the current
 * analysis. A snapshot of the same head from an older analysis does not: the
 * branch is read again so it picks up the newer segmentation.
 */
export function snapshotReadsHead<
  Snapshot extends { analysisVersion: number; headSha: string },
>(snapshot: Snapshot | undefined, headSha: string): snapshot is Snapshot {
  return (
    snapshot?.headSha === headSha &&
    snapshot.analysisVersion === CURRENT_ANALYSIS_VERSION
  );
}

/**
 * Milliseconds of invocation time a stage needs per file or unit it handles,
 * on top of a fixed allowance for its own round trips.
 */
const STAGE_TIME_PER_ITEM_MS = 5;
const STAGE_TIME_BASE_MS = 30_000;

const STAGE_WORK = {
  analyzing: { noun: "files", verb: "analyzed" },
  storing: { noun: "files", verb: "stored" },
  saving: { noun: "review units", verb: "saved" },
} as const;

/** A synchronization that cannot finish before its invocation is stopped. */
export class RepositorySyncTimeBudgetError extends Error {
  /**
   * Names the stage that would not finish and how much work it held.
   *
   * `exceedsRun` is set when the stage would not fit even in the time the
   * whole synchronization had, so another attempt cannot finish it either.
   */
  constructor(
    stage: keyof typeof STAGE_WORK,
    items: number,
    readonly exceedsRun: boolean,
  ) {
    const { noun, verb } = STAGE_WORK[stage];
    const work = `${items.toLocaleString("en-US")} ${noun} could not be ${verb}`;
    super(
      exceedsRun
        ? `This repository is too large to synchronize in one run: its ${work} within the run's time limit.`
        : `Synchronization ran out of time: its ${work} before this run's time limit.`,
    );
    this.name = "RepositorySyncTimeBudgetError";
  }
}

/**
 * Stops a sync that would be killed before finishing its next stage.
 *
 * A platform-killed invocation records nothing, so a sync that runs out of
 * time would otherwise vanish mid-stage. Failing here instead records why.
 * `startedAt` is when the synchronization began, which tells a stage too
 * large for any run apart from one left short by the stages before it.
 */
export function ensureTimeRemaining(
  deadline: number | undefined,
  stage: keyof typeof STAGE_WORK,
  items: number,
  startedAt = Date.now(),
) {
  if (deadline === undefined) return;
  const needed = STAGE_TIME_BASE_MS + items * STAGE_TIME_PER_ITEM_MS;
  if (deadline - Date.now() < needed) {
    throw new RepositorySyncTimeBudgetError(
      stage,
      items,
      deadline - startedAt < needed,
    );
  }
}

/** How many of the preceding snapshot's units one query reads. */
const PREVIOUS_UNIT_PAGE_SIZE = 10_000;

/**
 * Reads the preceding snapshot's unit identities a page at a time.
 *
 * Carrying review state forward compares only identities and hashes, so the
 * units are read without their source facts. A whole snapshot read in one
 * query is held twice while it arrives, once as the driver's rows and once as
 * the mapped result; pages along the snapshot's key index bound that to one
 * page.
 */
async function previousReviewUnits(db: Database, snapshotId: string) {
  const units: {
    id: string;
    stableKey: string;
    semanticHash: string;
    contentHash: string;
  }[] = [];
  let after: string | undefined;
  for (;;) {
    const page = await db
      .select({
        id: reviewUnits.id,
        stableKey: reviewUnits.stableKey,
        semanticHash: reviewUnits.semanticHash,
        contentHash: reviewUnits.contentHash,
      })
      .from(reviewUnits)
      .where(
        and(
          eq(reviewUnits.snapshotId, snapshotId),
          after === undefined ? undefined : gt(reviewUnits.stableKey, after),
        ),
      )
      .orderBy(asc(reviewUnits.stableKey))
      .limit(PREVIOUS_UNIT_PAGE_SIZE);
    for (const unit of page) units.push(unit);
    const last = page.at(-1);
    if (!last || page.length < PREVIOUS_UNIT_PAGE_SIZE) return units;
    after = last.stableKey;
  }
}

/**
 * Stores every file's text, and the text a changed file replaced, as
 * workspace source objects.
 *
 * The digests and known rows this needs are released when it returns, so
 * nothing but the stored rows outlives the stage.
 */
async function storeBranchSources(
  db: Database,
  workspaceId: string,
  files: SourceFile[],
  onProgress?: (progress: number) => Promise<void>,
) {
  let storedFileCount = 0;
  let lastStorageProgress: number = REPOSITORY_SYNC_PROGRESS.storing;
  let storageProgressWrites = Promise.resolve();
  const { knownBlobs, prepared } = await prepareSourceBlobs(
    db,
    workspaceId,
    files,
  );
  return mapWithLimit(prepared, 4, async (entry) => {
    const { file, current, previous } = entry;
    const [currentBlob, previousBlob] = await Promise.all([
      persistSourceBlob(db, {
        workspaceId,
        bytes: Buffer.from(current.content),
        digest: current.digest,
        knownBlobs,
      }),
      previous === undefined
        ? undefined
        : persistSourceBlob(db, {
            workspaceId,
            bytes: Buffer.from(previous.content),
            digest: previous.digest,
            knownBlobs,
          }),
    ]);
    storedFileCount += 1;
    const nextStorageProgress = progressWithin(
      REPOSITORY_SYNC_PROGRESS.storing,
      REPOSITORY_SYNC_PROGRESS.saving - 1,
      storedFileCount,
      files.length,
    );
    if (nextStorageProgress > lastStorageProgress) {
      lastStorageProgress = nextStorageProgress;
      storageProgressWrites = storageProgressWrites.then(() =>
        onProgress?.(nextStorageProgress),
      );
      await storageProgressWrites;
    }
    return { file, currentBlob, previousBlob };
  });
}

/** Synchronizes one monitored branch into a complete immutable review snapshot. */
export async function syncRepositoryBranch(
  db: Database,
  monitorId: string,
  options?: {
    force?: boolean;
    onProgress?: (progress: number) => Promise<void>;
    /** Epoch milliseconds at which the hosting invocation is stopped. */
    deadline?: number;
    /**
     * When the synchronization run began. A snapshot published since then
     * that reads the current head with the current analysis is this run's
     * own work, left by an attempt that stopped after publication, and is
     * returned instead of read again.
     */
    publishedSince?: Date;
  },
) {
  const startedAt = Date.now();
  const [scope] = await db
    .select({
      monitor: repositoryBranchMonitors,
      repository: repositories,
      connection: providerConnections,
    })
    .from(repositoryBranchMonitors)
    .innerJoin(
      repositories,
      eq(repositoryBranchMonitors.repositoryId, repositories.id),
    )
    .innerJoin(
      providerConnections,
      eq(repositories.connectionId, providerConnections.id),
    )
    .where(eq(repositoryBranchMonitors.id, monitorId))
    .limit(1);
  if (!scope) throw new Error("Repository branch monitor not found");
  const previousSnapshot = await db.query.reviewSnapshots.findFirst({
    where: eq(reviewSnapshots.pullRequestId, scope.monitor.pullRequestId),
    orderBy: [desc(reviewSnapshots.version)],
  });
  const provider = await providerForConnection(db, scope.connection);
  await options?.onProgress?.(REPOSITORY_SYNC_PROGRESS.fetching);
  const branch = await provider.getBranch(
    scope.repository.externalId,
    scope.monitor.branch,
  );
  // The snapshot must also read the head as it is now: one published since
  // the run began may have been read before a later push, by a capture that
  // started earlier, and returning it would complete the run on a stale head.
  if (
    options?.publishedSince &&
    snapshotReadsHead(previousSnapshot, branch.sha) &&
    previousSnapshot.createdAt >= options.publishedSince
  ) {
    return {
      pullRequestId: scope.monitor.pullRequestId,
      snapshotId: previousSnapshot.id,
      snapshotCreated: true,
      unitCount: await reviewableUnitCount(db, previousSnapshot.id),
      headSha: previousSnapshot.headSha,
    };
  }
  if (!options?.force && snapshotReadsHead(previousSnapshot, branch.sha)) {
    await db
      .update(repositoryBranchMonitors)
      .set({ lastCheckedAt: new Date(), lastError: null })
      .where(eq(repositoryBranchMonitors.id, monitorId));
    return {
      pullRequestId: scope.monitor.pullRequestId,
      snapshotId: previousSnapshot.id,
      snapshotCreated: false,
      unitCount: await reviewableUnitCount(db, previousSnapshot.id),
      headSha: branch.sha,
    };
  }

  await options?.onProgress?.(REPOSITORY_SYNC_PROGRESS.listing);

  const files = await downloadRepositoryFiles(
    db,
    {
      monitorId,
      repositoryExternalId: scope.repository.externalId,
      ref: branch.sha,
      previousSnapshotId: previousSnapshot?.id,
      onProgress: options?.onProgress,
    },
    provider,
  );
  const confirmed = await provider.getBranch(
    scope.repository.externalId,
    scope.monitor.branch,
  );
  if (confirmed.sha !== branch.sha) {
    throw new Error(
      "The monitored branch changed while its files were downloading; synchronize again",
    );
  }

  ensureTimeRemaining(options?.deadline, "analyzing", files.length, startedAt);
  await options?.onProgress?.(REPOSITORY_SYNC_PROGRESS.analyzing);
  const analysis = await analyzeRepository(files);
  ensureTimeRemaining(options?.deadline, "storing", files.length, startedAt);
  await options?.onProgress?.(REPOSITORY_SYNC_PROGRESS.storing);
  const storedFiles = await storeBranchSources(
    db,
    scope.repository.workspaceId,
    files,
    options?.onProgress,
  );
  const [previousUnits, previousVersions] = await Promise.all([
    previousSnapshot ? previousReviewUnits(db, previousSnapshot.id) : [],
    snapshotUnitVersionsByDigest(db, previousSnapshot?.id),
  ]);
  const priorByKey = new Map(
    previousUnits.map((unit) => [unit.stableKey, unit]),
  );
  // A sign-off belongs to its semantic unit; see reconcileSignOffs.
  const reviewImpact = new Map(
    analysis.units.map((unit) => [
      unit.stableKey,
      priorByKey.get(unit.stableKey)?.semanticHash !== unit.semanticHash,
    ]),
  );
  const storedFileByPath = new Map(
    storedFiles.map((file) => [file.file.path, file]),
  );
  // Source ranges and the concept layout are pure computation over the
  // analysis, so they are settled before publication holds the branch lock.
  const preparedAnalysis = await prepareSnapshotAnalysis(
    analysis.units,
    files,
    storedFileByPath,
  );
  const lineCounts = branchLineCounts(files);
  const languageByPath = new Map<string, string>();
  for (const unit of analysis.units) {
    if (!languageByPath.has(unit.path)) {
      languageByPath.set(unit.path, unit.language);
    }
  }
  const snapshotFileFacts = storedFiles.map(
    ({ file, currentBlob, previousBlob }) => ({
      path: file.path,
      previousPath: file.previousPath,
      language: languageByPath.get(file.path) ?? "text",
      changeType: file.changeType ?? "modified",
      currentBlobId: currentBlob?.id,
      previousBlobId: previousBlob?.id,
      ...changedFileLineCounts(file),
      isBinary: Boolean(file.isBinary),
      skipReason: file.skipReason,
    }),
  );
  languageByPath.clear();
  releaseSourceText(files, analysis.units);
  ensureTimeRemaining(
    options?.deadline,
    "saving",
    analysis.units.length,
    startedAt,
  );
  await options?.onProgress?.(REPOSITORY_SYNC_PROGRESS.saving);
  return db.transaction(async (tx) => {
    await lockSnapshotPublication(tx, repositoryBranchExternalId(monitorId));
    const latestMonitor = await tx.query.repositoryBranchMonitors.findFirst({
      where: eq(repositoryBranchMonitors.id, monitorId),
    });
    if (!latestMonitor) throw new Error("Repository branch monitor not found");
    if (
      latestMonitor.currentHeadSha &&
      latestMonitor.currentHeadSha !== scope.monitor.currentHeadSha &&
      latestMonitor.currentHeadSha !== confirmed.sha
    ) {
      throw new Error(
        "A newer repository synchronization completed while files were downloading",
      );
    }
    const currentSnapshot = await tx.query.reviewSnapshots.findFirst({
      where: eq(reviewSnapshots.pullRequestId, latestMonitor.pullRequestId),
      orderBy: [desc(reviewSnapshots.version)],
    });
    if (!options?.force && snapshotReadsHead(currentSnapshot, confirmed.sha)) {
      return {
        pullRequestId: latestMonitor.pullRequestId,
        snapshotId: currentSnapshot.id,
        snapshotCreated: false,
        unitCount: analysis.units.filter(({ kind }) => kind !== "file").length,
        headSha: confirmed.sha,
      };
    }
    if (currentSnapshot?.id !== previousSnapshot?.id) {
      throw new Error(
        "A newer repository synchronization completed while review state was loading",
      );
    }
    // Read the review state under the publication lock that sign-off and undo
    // paths wait for, so a review taken back during analysis is not copied
    // onto the new snapshot as active.
    const previousUnitIds = previousUnits.map((unit) => unit.id);
    const priorSignOffs = await selectByIdsInChunks(previousUnitIds, (chunk) =>
      tx
        .select()
        .from(signOffs)
        .where(
          and(inArray(signOffs.unitId, chunk), isNull(signOffs.invalidatedAt)),
        ),
    );
    const signOffsByUnit = new Map<string, typeof priorSignOffs>();
    for (const signOff of priorSignOffs) {
      signOffsByUnit.set(signOff.unitId, [
        ...(signOffsByUnit.get(signOff.unitId) ?? []),
        signOff,
      ]);
    }
    const priorWaits = await selectByIdsInChunks(previousUnitIds, (chunk) =>
      tx.select().from(reviewWaits).where(inArray(reviewWaits.unitId, chunk)),
    );
    const waitsByUnit = new Map<string, typeof priorWaits>();
    for (const wait of priorWaits) {
      waitsByUnit.set(wait.unitId, [
        ...(waitsByUnit.get(wait.unitId) ?? []),
        wait,
      ]);
    }

    const [pullRequest] = await tx
      .update(pullRequests)
      .set({
        title: `${scope.repository.owner}/${scope.repository.name} · ${scope.monitor.branch}`,
        description: `Monitored repository branch ${scope.monitor.branch}`,
        sourceBranch: scope.monitor.branch,
        targetBranch: scope.monitor.branch,
        headSha: confirmed.sha,
        baseSha: previousSnapshot?.headSha ?? confirmed.sha,
        webUrl: confirmed.webUrl,
        ...lineCounts,
        lastSyncedAt: new Date(),
      })
      .where(eq(pullRequests.id, latestMonitor.pullRequestId))
      .returning();
    if (!pullRequest) throw new Error("Repository review subject not found");

    const versions = await publishUnitVersions(tx, {
      pullRequestId: pullRequest.id,
      units: analysis.units,
      prepared: preparedAnalysis,
      storedFileByPath,
      priorByKey,
      reviewImpact,
      previousVersions,
    });
    const [snapshot] = await tx
      .insert(reviewSnapshots)
      .values({
        pullRequestId: pullRequest.id,
        headSha: confirmed.sha,
        baseSha: previousSnapshot?.headSha ?? confirmed.sha,
        version: (currentSnapshot?.version ?? 0) + 1,
        analysisVersion: CURRENT_ANALYSIS_VERSION,
        unitStorage: 2,
        ...versions.counts,
      })
      .returning();
    if (!snapshot) throw new Error("Could not create repository snapshot");

    const snapshotFileValues = snapshotFileFacts.map((facts) => ({
      snapshotId: snapshot.id,
      ...facts,
      ...snapshotFileUnitColumns(versions, facts.path),
    }));
    const snapshotFileRows: (typeof snapshotFiles.$inferSelect)[] = [];
    for (
      let offset = 0;
      offset < snapshotFileValues.length;
      offset += SNAPSHOT_FILE_INSERT_BATCH_SIZE
    ) {
      snapshotFileRows.push(
        ...(await tx
          .insert(snapshotFiles)
          .values(
            snapshotFileValues.slice(
              offset,
              offset + SNAPSHOT_FILE_INSERT_BATCH_SIZE,
            ),
          )
          .returning()),
      );
    }
    const snapshotFileByPath = new Map(
      snapshotFileRows.map((file) => [file.path, file]),
    );
    const insertedUnits = await persistSnapshotAnalysis(tx, {
      snapshotId: snapshot.id,
      pullRequestId: pullRequest.id,
      units: analysis.units,
      prepared: preparedAnalysis,
      versions,
      snapshotFileByPath,
      storedFileByPath,
      priorByKey,
      reviewImpact,
      signOffsByUnit,
      waitsByUnit,
      partitionFiles: files,
      missingLayoutError: "Repository review layout was not saved",
      missingMemberError: (stableKey) =>
        `Repository review unit ${stableKey} was not saved`,
    });
    await tx
      .update(repositoryBranchMonitors)
      .set({
        currentHeadSha: confirmed.sha,
        lastCheckedAt: new Date(),
        lastSyncedAt: new Date(),
        lastError: null,
      })
      .where(eq(repositoryBranchMonitors.id, monitorId));
    return {
      pullRequestId: pullRequest.id,
      snapshotId: snapshot.id,
      snapshotCreated: true,
      unitCount: insertedUnits.filter(({ kind }) => kind !== "file").length,
      headSha: confirmed.sha,
    };
  });
}

/**
 * Removes the branch's snapshots its repository no longer retains.
 *
 * Each removed snapshot cascades through tens of thousands of rows on a large
 * branch, so this runs apart from publication and stops at the deadline; the
 * next synchronization continues where it left off.
 */
export async function pruneRepositoryBranchSnapshots(
  db: Database,
  monitorId: string,
  deadline?: number,
) {
  try {
    const monitor = await db.query.repositoryBranchMonitors.findFirst({
      columns: { repositoryId: true },
      where: eq(repositoryBranchMonitors.id, monitorId),
    });
    if (!monitor) return 0;
    const sweep = await pruneReviewSnapshotsAndDrain(
      db,
      monitor.repositoryId,
      deadline,
    );
    await startUnitStorageBackfillQuietly(db);
    return sweep.deleted;
  } catch {
    // Retention is maintenance rather than part of a successful branch sync.
    return 0;
  }
}
