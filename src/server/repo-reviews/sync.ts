import "server-only";

import { and, desc, eq, inArray, isNull, sql } from "drizzle-orm";
import {
  providerConnections,
  pullRequests,
  repositories,
  repositoryBranchMonitors,
  reviewSnapshots,
  reviewUnitDependencies,
  reviewUnits,
  reviewWaits,
  signOffs,
  snapshotFiles,
  sourceBlobs,
} from "@/drizzle/schema";
import { mapWithLimit } from "~/lib/concurrency";
import { REPOSITORY_SYNC_PROGRESS } from "~/lib/repository-sync-progress";
import {
  analyzeFiles,
  CURRENT_ANALYSIS_VERSION,
  changedFileLineCounts,
  reconcileSignOffs,
} from "~/server/analysis/engine";
import { sha256 } from "~/server/analysis/hash";
import { languageAdapterForFile } from "~/server/analysis/parsers";
import {
  type TreeSitterLanguage,
  withPreparedTreeSitterLanguages,
} from "~/server/analysis/tree-sitter";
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
} from "~/server/storage/source-blobs";
import {
  persistSnapshotAnalysis,
  prepareSnapshotAnalysis,
} from "~/server/sync/persist-snapshot-analysis";
import { pruneExpiredReviewSnapshots } from "~/server/sync/retention";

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
  content?: string;
  isBinary: boolean;
}

/** Counts displayed source lines without the trailing-newline phantom row. */
function countLines(content: string) {
  if (!content) return 0;
  const lines = content.split("\n");
  return lines.at(-1) === "" ? lines.length - 1 : lines.length;
}

/** Loads the current files from the preceding full-tree snapshot. */
async function previousRepositoryFiles(
  db: Database,
  snapshotId: string | undefined,
) {
  if (!snapshotId) return new Map<string, PreviousRepositoryFile>();
  const files = await db.query.snapshotFiles.findMany({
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
      where: inArray(sourceBlobs.id, chunk),
    }),
  );
  const blobById = new Map(blobs.map((blob) => [blob.id, blob]));
  const loaded = await mapWithLimit(currentFiles, 4, async (file) => {
    const blob = file.currentBlobId
      ? blobById.get(file.currentBlobId)
      : undefined;
    const unavailable = {
      path: file.path,
      content: undefined,
      isBinary: file.isBinary,
    };
    if (file.isBinary || file.skipReason || blob?.state !== "ready") {
      return unavailable;
    }
    try {
      return {
        path: file.path,
        content: await readSourceText(blob),
        isBinary: false,
      };
    } catch {
      return unavailable;
    }
  });
  return new Map(
    loaded.flatMap((file) => (file ? [[file.path, file] as const] : [])),
  );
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
      current.push(
        ...orderedPaths.slice(offset).map(
          (path): SourceFile => ({
            path,
            content: "",
            skipReason: "too_large",
            binaryHash: `${input.ref}:${path}`,
            changeType: previous.has(path) ? "modified" : "added",
            reviewWholeFile: true,
          }),
        ),
      );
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
        return {
          path,
          content,
          previousContent: prior?.content,
          previousSourceUnavailable: Boolean(
            prior && prior.content === undefined,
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
  const deleted = [...previous.values()].flatMap((file): SourceFile[] => {
    if (currentPathSet.has(file.path)) return [];
    const bytes =
      file.content === undefined ? 0 : Buffer.byteLength(file.content);
    if (
      file.content !== undefined &&
      !exhausted &&
      !file.isBinary &&
      usedBytes + bytes <= comparisonBudget
    ) {
      usedBytes += bytes;
      return [
        {
          path: file.path,
          content: file.content,
          changeType: "deleted",
          reviewWholeFile: true,
        },
      ];
    }
    return [
      {
        path: file.path,
        content: "",
        isBinary: file.isBinary,
        skipReason: file.isBinary ? undefined : "too_large",
        binaryHash: `deleted:${input.monitorId}:${file.path}`,
        changeType: "deleted",
        reviewWholeFile: true,
      },
    ];
  });
  return [...current, ...deleted];
}

/** Converts persisted units back to the analysis shape used by sign-off carry. */
async function previousAnalysisUnits(
  db: Database,
  units: Array<typeof reviewUnits.$inferSelect>,
) {
  if (units.length === 0) return [];
  const dependencies = await selectByIdsInChunks(
    units.map((unit) => unit.id),
    (chunk) =>
      db
        .select()
        .from(reviewUnitDependencies)
        .where(inArray(reviewUnitDependencies.unitId, chunk)),
  );
  const stableKeyById = new Map(units.map((unit) => [unit.id, unit.stableKey]));
  const dependenciesByUnit = new Map<string, string[]>();
  for (const dependency of dependencies) {
    const stableKey = stableKeyById.get(dependency.dependencyId);
    if (!stableKey) continue;
    dependenciesByUnit.set(dependency.unitId, [
      ...(dependenciesByUnit.get(dependency.unitId) ?? []),
      stableKey,
    ]);
  }
  return units.map(
    (unit): AnalyzedUnit => ({
      stableKey: unit.stableKey,
      path: unit.path,
      language: unit.language as AnalyzedUnit["language"],
      kind: unit.kind,
      name: unit.name,
      signature: unit.signature ?? undefined,
      startLine: unit.startLine,
      endLine: unit.endLine,
      source: "",
      previousSource: undefined,
      relatedRanges: unit.relatedRanges ?? undefined,
      contentHash: unit.contentHash,
      semanticHash: unit.semanticHash,
      changeType: unit.changeType,
      complexity: unit.complexity,
      changedLineCount: unit.changedLineCount,
      dependencies: dependenciesByUnit.get(unit.id) ?? [],
      depth: unit.depth,
      reviewOrder: unit.reviewOrder,
    }),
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
 * Analyzes a full tree with repository-stable semantic identity.
 *
 * PR analysis includes change type in semantic identity. A living repository
 * snapshot instead keeps identity stable across its initial "added" capture
 * and later "modified" captures, while still invalidating changed source. The
 * hash is written onto the analyzed units rather than onto copies, so a large
 * tree is not held twice while it is stored and published.
 */
function repositoryAnalysis(files: SourceFile[]) {
  const analysis = analyzeFiles(files);
  for (const unit of analysis.units) {
    unit.semanticHash = sha256(
      `${unit.language}\0${unit.kind}\0${unit.signature ?? ""}\0${unit.source}`,
    );
  }
  return analysis;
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

/** Synchronizes one monitored branch into a complete immutable review snapshot. */
export async function syncRepositoryBranch(
  db: Database,
  monitorId: string,
  options?: {
    force?: boolean;
    onProgress?: (progress: number) => Promise<void>;
    /** Epoch milliseconds at which the hosting invocation is stopped. */
    deadline?: number;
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
  const provider = await providerForConnection(db, scope.connection);
  const previousSnapshot = await db.query.reviewSnapshots.findFirst({
    where: eq(reviewSnapshots.pullRequestId, scope.monitor.pullRequestId),
    orderBy: [desc(reviewSnapshots.version)],
  });
  await options?.onProgress?.(REPOSITORY_SYNC_PROGRESS.fetching);
  const branch = await provider.getBranch(
    scope.repository.externalId,
    scope.monitor.branch,
  );
  if (!options?.force && snapshotReadsHead(previousSnapshot, branch.sha)) {
    await db
      .update(repositoryBranchMonitors)
      .set({ lastCheckedAt: new Date(), lastError: null })
      .where(eq(repositoryBranchMonitors.id, monitorId));
    const units = await db.$count(
      reviewUnits,
      and(
        eq(reviewUnits.snapshotId, previousSnapshot.id),
        sql`${reviewUnits.kind} <> 'file'`,
      ),
    );
    return {
      pullRequestId: scope.monitor.pullRequestId,
      snapshotId: previousSnapshot.id,
      snapshotCreated: false,
      unitCount: units,
      changedUnitCount: 0,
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
  const analysis = await withPreparedTreeSitterLanguages(
    files
      .map((file) => languageAdapterForFile(file)?.language)
      .filter((language): language is TreeSitterLanguage =>
        Boolean(language && language !== "text"),
      ),
    () => repositoryAnalysis(files),
  );
  ensureTimeRemaining(options?.deadline, "storing", files.length, startedAt);
  await options?.onProgress?.(REPOSITORY_SYNC_PROGRESS.storing);
  let storedFileCount = 0;
  let lastStorageProgress: number = REPOSITORY_SYNC_PROGRESS.storing;
  let storageProgressWrites = Promise.resolve();
  const { knownBlobs, prepared } = await prepareSourceBlobs(
    db,
    scope.repository.workspaceId,
    files,
  );
  const storedFiles = await mapWithLimit(prepared, 4, async (entry) => {
    const { file, current, previous } = entry;
    const [currentBlob, previousBlob] = await Promise.all([
      persistSourceBlob(db, {
        workspaceId: scope.repository.workspaceId,
        bytes: Buffer.from(current.content),
        digest: current.digest,
        knownBlobs,
      }),
      previous === undefined
        ? undefined
        : persistSourceBlob(db, {
            workspaceId: scope.repository.workspaceId,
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
        options?.onProgress?.(nextStorageProgress),
      );
      await storageProgressWrites;
    }
    return { file, currentBlob, previousBlob };
  });
  const previousUnits = previousSnapshot
    ? await db.query.reviewUnits.findMany({
        where: eq(reviewUnits.snapshotId, previousSnapshot.id),
      })
    : [];
  const priorAnalysis = await previousAnalysisUnits(db, previousUnits);
  const reviewImpact = new Map(
    reconcileSignOffs(priorAnalysis, analysis.units).map(
      ({ unit, requiresReview }) => [unit.stableKey, requiresReview],
    ),
  );
  const priorByKey = new Map(
    previousUnits.map((unit) => [unit.stableKey, unit]),
  );
  const previousUnitIds = previousUnits.map((unit) => unit.id);
  const priorSignOffs = await selectByIdsInChunks(previousUnitIds, (chunk) =>
    db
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
    db.select().from(reviewWaits).where(inArray(reviewWaits.unitId, chunk)),
  );
  const waitsByUnit = new Map<string, typeof priorWaits>();
  for (const wait of priorWaits) {
    waitsByUnit.set(wait.unitId, [
      ...(waitsByUnit.get(wait.unitId) ?? []),
      wait,
    ]);
  }

  const storedFileByPath = new Map(
    storedFiles.map((file) => [file.file.path, file]),
  );
  // Source ranges and the concept layout are pure computation over the
  // analysis, so they are settled before publication holds the branch lock.
  const preparedAnalysis = prepareSnapshotAnalysis(
    analysis.units,
    files,
    storedFileByPath,
  );
  ensureTimeRemaining(
    options?.deadline,
    "saving",
    analysis.units.length,
    startedAt,
  );
  await options?.onProgress?.(REPOSITORY_SYNC_PROGRESS.saving);
  const result = await db.transaction(async (tx) => {
    await tx.execute(
      sql`select pg_advisory_xact_lock(hashtext(${`repository-branch:${monitorId}`}))`,
    );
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
        changedUnitCount: 0,
        headSha: confirmed.sha,
      };
    }
    if (currentSnapshot?.id !== previousSnapshot?.id) {
      throw new Error(
        "A newer repository synchronization completed while review state was loading",
      );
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
        additions: files
          .filter(({ changeType }) => changeType !== "deleted")
          .reduce(
            (total, file) =>
              total +
              Math.max(
                0,
                countLines(file.content) -
                  countLines(file.previousContent ?? ""),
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
                  countLines(file.previousContent ?? "") -
                    countLines(file.content),
                )),
          0,
        ),
        changedFiles: repositoryChangedFileCount(files),
        lastSyncedAt: new Date(),
      })
      .where(eq(pullRequests.id, latestMonitor.pullRequestId))
      .returning();
    if (!pullRequest) throw new Error("Repository review subject not found");

    const [snapshot] = await tx
      .insert(reviewSnapshots)
      .values({
        pullRequestId: pullRequest.id,
        headSha: confirmed.sha,
        baseSha: previousSnapshot?.headSha ?? confirmed.sha,
        version: (currentSnapshot?.version ?? 0) + 1,
        analysisVersion: CURRENT_ANALYSIS_VERSION,
      })
      .returning();
    if (!snapshot) throw new Error("Could not create repository snapshot");

    const languageByPath = new Map<string, string>();
    for (const unit of analysis.units) {
      if (!languageByPath.has(unit.path)) {
        languageByPath.set(unit.path, unit.language);
      }
    }
    const snapshotFileValues = storedFiles.map(
      ({ file, currentBlob, previousBlob }) => {
        return {
          snapshotId: snapshot.id,
          path: file.path,
          previousPath: file.previousPath,
          language: languageByPath.get(file.path) ?? "text",
          changeType: file.changeType ?? "modified",
          currentBlobId: currentBlob?.id,
          previousBlobId: previousBlob?.id,
          ...changedFileLineCounts(file),
          isBinary: Boolean(file.isBinary),
          skipReason: file.skipReason,
        };
      },
    );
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
      units: analysis.units,
      prepared: preparedAnalysis,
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
    const reviewableUnits = insertedUnits.filter(({ kind }) => kind !== "file");
    return {
      pullRequestId: pullRequest.id,
      snapshotId: snapshot.id,
      snapshotCreated: true,
      unitCount: reviewableUnits.length,
      changedUnitCount: reviewableUnits.filter(
        (unit) => unit.requiresReReview || !priorByKey.has(unit.stableKey),
      ).length,
      headSha: confirmed.sha,
    };
  });

  try {
    await pruneExpiredReviewSnapshots(db, scope.repository.id);
  } catch {
    // Retention is maintenance rather than part of a successful branch sync.
  }
  return result;
}
