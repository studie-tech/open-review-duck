import { and, desc, eq } from "drizzle-orm";
import {
  providerConnections,
  pullRequests,
  repositories,
  reviewSnapshots,
  snapshotFiles,
} from "@/drizzle/schema";
import { mapWithLimit } from "~/lib/concurrency";
import { pullRequestParticipantColumns } from "~/lib/pull-request-involvement";
import { SYNC_PROGRESS } from "~/lib/sync-progress";
import {
  CURRENT_ANALYSIS_VERSION,
  changedFileLineCounts,
} from "~/server/analysis/engine";
import { applySourceBudget } from "~/server/analysis/source-budget";
import type { db as database } from "~/server/db";
import { observeOperation } from "~/server/observability/sentry";
import { providerForConnection } from "~/server/providers/credentials";
import { publishedUnitStorage } from "~/server/review/unit-storage-mode";
import { reviewSnapshotSourcesAvailable } from "~/server/storage/snapshot-sources";
import {
  persistSourceBlob,
  prepareSourceBlobs,
} from "~/server/storage/source-blobs";
import { pruneReviewSnapshotsAndDrain } from "~/server/workflows/retention-drain-start";
import { startUnitStorageBackfillQuietly } from "~/server/workflows/unit-storage-backfill-start";
import { createSyncArtifactCache } from "./artifact-cache";
import { analyzeFilesIncrementally } from "./incremental-analysis";
import {
  loadPriorUnits,
  type PriorUnit,
  persistSnapshotAnalysis,
  prepareSnapshotAnalysis,
  publishUnitVersions,
  snapshotFileUnitColumns,
  snapshotReviewableUnitCount,
  snapshotUnitVersionsByDigest,
} from "./persist-snapshot-analysis";
import {
  lockSnapshotPublication,
  snapshotPublicationLockKey,
} from "./publication-lock";
import {
  assertCompleteChangedFileSet,
  reviewSnapshotCanBeReused,
  revisionAfterAnalysis,
} from "./revision";

type Database = typeof database;

const PULL_REQUEST_SOURCE_BUDGET_BYTES = 50_000_000;

/**
 * A pull request that was merged or closed before its synchronization began.
 *
 * Its state is recorded, but nothing is analyzed unless a reviewer asked
 * for it: nobody waits on the head of a pull request that has already ended.
 */
export class PullRequestEndedError extends Error {
  override name = "PullRequestEndedError";

  /** Names the state the pull request ended in. */
  constructor(readonly state: "merged" | "closed") {
    super(`The pull request is ${state}; it was not analyzed`);
  }
}

/** Synchronizes provider data and review state for one pull request. */
export async function syncPullRequest(
  db: Database,
  repositoryId: string,
  number: number,
  options?: {
    onProgress?: (progress: number) => Promise<void>;
    deferRetention?: boolean;
    confirmLatest?: boolean;
    /**
     * Called instead of failing when `confirmLatest` finds new commits on the
     * pull request after analysis, so the caller can analyze the newer head
     * later rather than at once.
     */
    onNewerRevision?: () => Promise<void>;
    /**
     * Analyze even when the pull request has already been merged or closed,
     * as for a reviewer who asked to see it.
     */
    analyzeEnded?: boolean;
    verifySources?: boolean;
    onMetrics?: (metrics: {
      sourceReused: number;
      sourceDownloaded: number;
      analysisReused: number;
      analysisExtracted: number;
      elapsedMilliseconds: number;
    }) => Promise<void>;
  },
) {
  const startedAt = performance.now();
  const repository = await db.query.repositories.findFirst({
    where: eq(repositories.id, repositoryId),
  });
  if (!repository) throw new Error("Repository not found");
  const observedPullRequest = await db.query.pullRequests.findFirst({
    where: and(
      eq(pullRequests.repositoryId, repositoryId),
      eq(pullRequests.number, number),
    ),
  });
  const connection = await db.query.providerConnections.findFirst({
    where: eq(providerConnections.id, repository.connectionId),
  });
  if (!connection) throw new Error("Provider connection not found");
  const provider = await providerForConnection(db, connection);
  const preexistingSnapshotQuery = observedPullRequest
    ? db.query.reviewSnapshots.findFirst({
        where: eq(reviewSnapshots.pullRequestId, observedPullRequest.id),
        orderBy: [desc(reviewSnapshots.version)],
      })
    : Promise.resolve(undefined);
  let preexistingSourcesAvailable: boolean | undefined;
  await options?.onProgress?.(SYNC_PROGRESS.fetching);
  const [preexistingSnapshot, remote] = await Promise.all([
    preexistingSnapshotQuery,
    observeOperation("provider.fetch-pull-request-metadata", "provider", () =>
      provider.getPullRequest(repository.externalId, number),
    ),
  ]);

  // A manual poll is usually a no-op. Confirm that the prepared snapshot is
  // still renderable, then update provider metadata without downloading and
  // parsing every changed file again.
  const retentionCutoff = new Date(
    Date.now() - repository.sourceRetentionDays * 86_400_000,
  );
  if (
    observedPullRequest &&
    preexistingSnapshot &&
    reviewSnapshotCanBeReused(
      preexistingSnapshot,
      remote,
      CURRENT_ANALYSIS_VERSION,
      retentionCutoff,
    )
  ) {
    preexistingSourcesAvailable = await reviewSnapshotSourcesAvailable(
      db,
      preexistingSnapshot.id,
      { trustRecentVerification: !options?.verifySources },
    );
    if (preexistingSourcesAvailable) {
      const [pullRequest] = await db
        .update(pullRequests)
        .set({
          externalId: remote.externalId,
          number: remote.number,
          title: remote.title,
          description: remote.description,
          authorLogin: remote.authorLogin,
          authorAvatarUrl: remote.authorAvatarUrl,
          ...pullRequestParticipantColumns(remote),
          sourceBranch: remote.sourceBranch,
          targetBranch: remote.targetBranch,
          state: remote.state,
          webUrl: remote.webUrl,
          additions: remote.additions,
          deletions: remote.deletions,
          changedFiles: remote.changedFiles,
          labels: remote.labels,
          lastSyncedAt: new Date(),
        })
        .where(
          and(
            eq(pullRequests.id, observedPullRequest.id),
            eq(pullRequests.headSha, remote.headSha),
            eq(pullRequests.baseSha, remote.baseSha),
          ),
        )
        .returning();
      if (!pullRequest) {
        throw new Error(
          "A newer pull request synchronization completed while metadata was loading; synchronize again",
        );
      }
      // Counted before the metrics callback, whose work cannot change it.
      const unitCount = await snapshotReviewableUnitCount(
        db,
        preexistingSnapshot.id,
      );
      await options?.onMetrics?.({
        sourceReused: 0,
        sourceDownloaded: 0,
        analysisReused: 0,
        analysisExtracted: 0,
        elapsedMilliseconds: Math.round(performance.now() - startedAt),
      });
      return {
        pullRequest,
        snapshot: preexistingSnapshot,
        unitCount,
        changedUnitCount: 0,
        snapshotCreated: false,
        unsupportedFiles: [],
      };
    }
  }

  if (
    !options?.analyzeEnded &&
    (remote.state === "merged" || remote.state === "closed")
  ) {
    if (observedPullRequest) {
      await db
        .update(pullRequests)
        .set({ state: remote.state, lastSyncedAt: new Date() })
        .where(eq(pullRequests.id, observedPullRequest.id));
    }
    throw new PullRequestEndedError(remote.state);
  }

  const cache = await createSyncArtifactCache(
    db,
    repositoryId,
    repository.workspaceId,
    repository.sourceRetentionDays,
  );
  const files = await observeOperation(
    "provider.fetch-pull-request-files",
    "provider",
    () =>
      provider.getChangedFiles(repository.externalId, number, {
        maximumSourceBytes: PULL_REQUEST_SOURCE_BUDGET_BYTES,
        loadSource: (identity, load, validate) =>
          cache.loadSource(
            JSON.stringify([connection.id, repository.externalId, identity]),
            load,
            validate,
          ),
      }),
  );
  const confirmedRemote = await observeOperation(
    "provider.confirm-revision",
    "provider",
    () => provider.getPullRequest(repository.externalId, number),
  );
  if (
    confirmedRemote.headSha !== remote.headSha ||
    confirmedRemote.baseSha !== remote.baseSha
  ) {
    throw new Error(
      "Pull request changed while its files were downloading; synchronize again",
    );
  }
  assertCompleteChangedFileSet(confirmedRemote, files.length);
  const budgetedFiles = applySourceBudget(
    files,
    PULL_REQUEST_SOURCE_BUDGET_BYTES,
  );
  await options?.onProgress?.(SYNC_PROGRESS.analyzing);
  const analysis = await observeOperation(
    "tree-sitter.analyze-pull-request",
    "analysis",
    () => analyzeFilesIncrementally(budgetedFiles, cache),
  );
  await options?.onProgress?.(SYNC_PROGRESS.storingSources);
  const { knownBlobs, prepared } = await prepareSourceBlobs(
    db,
    repository.workspaceId,
    budgetedFiles,
  );
  const storedFiles = await mapWithLimit(prepared, 4, async (entry) => {
    const { file, current, previous } = entry;
    const [currentBlob, previousBlob] = await Promise.all([
      persistSourceBlob(db, {
        workspaceId: repository.workspaceId,
        bytes: Buffer.from(current.content),
        digest: current.digest,
        knownBlobs,
      }),
      previous === undefined
        ? undefined
        : persistSourceBlob(db, {
            workspaceId: repository.workspaceId,
            bytes: Buffer.from(previous.content),
            digest: previous.digest,
            knownBlobs,
          }),
    ]);
    return { file, currentBlob, previousBlob };
  });
  await options?.onMetrics?.({
    ...cache.metrics,
    elapsedMilliseconds: Math.round(performance.now() - startedAt),
  });
  const changedFileCount = Math.max(confirmedRemote.changedFiles, files.length);
  const [previousUnits, previousVersions] = await Promise.all([
    loadPriorUnits(db, preexistingSnapshot),
    snapshotUnitVersionsByDigest(db, preexistingSnapshot?.id),
  ]);
  preexistingSourcesAvailable ??= false;

  const storedFileByPath = new Map(
    storedFiles.map((file) => [file.file.path, file]),
  );
  const preparedAnalysis = await prepareSnapshotAnalysis(
    analysis.units,
    budgetedFiles,
    storedFileByPath,
  );
  const lineCounts = new Map(
    budgetedFiles.map((file) => [file.path, changedFileLineCounts(file)]),
  );
  await options?.onProgress?.(SYNC_PROGRESS.savingSnapshot);
  const result = await db.transaction(async (tx) => {
    await lockSnapshotPublication(
      tx,
      snapshotPublicationLockKey({
        repositoryId,
        number,
        externalId: confirmedRemote.externalId,
      }),
    );
    const latestPullRequest = await tx.query.pullRequests.findFirst({
      where: and(
        eq(pullRequests.repositoryId, repositoryId),
        eq(pullRequests.number, number),
      ),
    });
    const observedRevision = `${observedPullRequest?.headSha ?? ""}:${observedPullRequest?.baseSha ?? ""}`;
    const latestRevision = `${latestPullRequest?.headSha ?? ""}:${latestPullRequest?.baseSha ?? ""}`;
    const fetchedRevision = `${confirmedRemote.headSha}:${confirmedRemote.baseSha}`;
    if (
      latestRevision !== observedRevision &&
      latestRevision !== fetchedRevision
    ) {
      throw new Error(
        "A newer pull request synchronization completed while files were downloading; synchronize again",
      );
    }

    const [pullRequest] = await tx
      .insert(pullRequests)
      .values({
        repositoryId,
        externalId: confirmedRemote.externalId,
        number: confirmedRemote.number,
        title: confirmedRemote.title,
        description: confirmedRemote.description,
        authorLogin: confirmedRemote.authorLogin,
        authorAvatarUrl: confirmedRemote.authorAvatarUrl,
        ...pullRequestParticipantColumns(confirmedRemote),
        sourceBranch: confirmedRemote.sourceBranch,
        targetBranch: confirmedRemote.targetBranch,
        headSha: confirmedRemote.headSha,
        baseSha: confirmedRemote.baseSha,
        state: confirmedRemote.state,
        webUrl: confirmedRemote.webUrl,
        additions: confirmedRemote.additions,
        deletions: confirmedRemote.deletions,
        changedFiles: changedFileCount,
        labels: confirmedRemote.labels,
        lastSyncedAt: new Date(),
      })
      .onConflictDoUpdate({
        target: [pullRequests.repositoryId, pullRequests.externalId],
        set: {
          number: confirmedRemote.number,
          title: confirmedRemote.title,
          description: confirmedRemote.description,
          authorLogin: confirmedRemote.authorLogin,
          authorAvatarUrl: confirmedRemote.authorAvatarUrl,
          ...pullRequestParticipantColumns(confirmedRemote),
          sourceBranch: confirmedRemote.sourceBranch,
          targetBranch: confirmedRemote.targetBranch,
          headSha: confirmedRemote.headSha,
          baseSha: confirmedRemote.baseSha,
          state: confirmedRemote.state,
          webUrl: confirmedRemote.webUrl,
          additions: confirmedRemote.additions,
          deletions: confirmedRemote.deletions,
          changedFiles: changedFileCount,
          labels: confirmedRemote.labels,
          lastSyncedAt: new Date(),
        },
      })
      .returning();
    if (!pullRequest) throw new Error("Could not save pull request");
    const currentSnapshot = await tx.query.reviewSnapshots.findFirst({
      where: eq(reviewSnapshots.pullRequestId, pullRequest.id),
      orderBy: [desc(reviewSnapshots.version)],
    });
    if (
      currentSnapshot?.headSha === confirmedRemote.headSha &&
      currentSnapshot.baseSha === confirmedRemote.baseSha &&
      currentSnapshot.analysisVersion === CURRENT_ANALYSIS_VERSION &&
      currentSnapshot.createdAt >= retentionCutoff &&
      preexistingSourcesAvailable
    ) {
      return {
        pullRequest,
        snapshot: currentSnapshot,
        unitCount: analysis.units.filter(({ kind }) => kind !== "file").length,
        changedUnitCount: 0,
        snapshotCreated: false,
        unsupportedFiles: analysis.unsupportedFiles,
      };
    }

    if (currentSnapshot?.id !== preexistingSnapshot?.id) {
      throw new Error(
        "A newer synchronization completed while review state was loading",
      );
    }
    const priorByKey = new Map<string, PriorUnit>(
      previousUnits.map((unit) => [unit.stableKey, unit]),
    );
    // A unit needs another review when its semantics changed; see
    // reconcileSignOffs.
    const reviewImpact = new Map(
      analysis.units.map((unit) => [
        unit.stableKey,
        priorByKey.get(unit.stableKey)?.semanticHash !== unit.semanticHash,
      ]),
    );

    const unitStorage = publishedUnitStorage();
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
        headSha: confirmedRemote.headSha,
        baseSha: confirmedRemote.baseSha,
        version: (currentSnapshot?.version ?? 0) + 1,
        analysisVersion: CURRENT_ANALYSIS_VERSION,
        unitStorage,
        ...versions.counts,
      })
      .returning();
    if (!snapshot) throw new Error("Could not create review snapshot");

    const snapshotFileRows = await tx
      .insert(snapshotFiles)
      .values(
        storedFiles.map(({ file, currentBlob, previousBlob }) => {
          const representative = analysis.units.find(
            (unit) => unit.path === file.path,
          );
          return {
            snapshotId: snapshot.id,
            path: file.path,
            previousPath: file.previousPath,
            language: representative?.language ?? "text",
            changeType: file.changeType ?? "modified",
            currentBlobId: currentBlob?.id,
            previousBlobId: previousBlob?.id,
            ...lineCounts.get(file.path),
            isBinary: file.isBinary ?? false,
            skipReason: file.skipReason,
            ...snapshotFileUnitColumns(versions, file.path),
          };
        }),
      )
      .returning({ id: snapshotFiles.id, path: snapshotFiles.path });
    const counts = await persistSnapshotAnalysis(tx, {
      snapshotId: snapshot.id,
      pullRequestId: pullRequest.id,
      unitStorage,
      units: analysis.units,
      storedFileByPath,
      snapshotFileByPath: new Map(
        snapshotFileRows.map((file) => [file.path, file]),
      ),
      priorSnapshot: preexistingSnapshot,
      prepared: preparedAnalysis,
      priorByKey,
      reviewImpact,
      versions,
      partitionFiles: budgetedFiles,
      missingLayoutError:
        "The deterministic review concept layout was not saved",
      missingMemberError: (stableKey) =>
        `Review concept member ${stableKey} was not saved`,
    });

    return {
      pullRequest,
      snapshot,
      // Units new or changed in this revision, which is what the caller
      // reports. The snapshot's own changedUnitCount leaves new units out.
      ...counts,
      unsupportedFiles: analysis.unsupportedFiles,
      snapshotCreated: true,
    };
  });
  await options?.onMetrics?.({
    ...cache.metrics,
    elapsedMilliseconds: Math.round(performance.now() - startedAt),
  });
  if (options?.confirmLatest) {
    const latest = await provider.getPullRequest(repository.externalId, number);
    const moved = revisionAfterAnalysis(result.snapshot, latest, {
      followUps: Boolean(options.onNewerRevision),
    });
    if (moved === "follow-up") await options.onNewerRevision?.();
    if (moved === "retry") {
      throw new Error(
        "New commits arrived during analysis; retrying the latest revision",
      );
    }
  }
  if (!options?.deferRetention) {
    await cleanupPullRequestSources(db, repositoryId);
  }
  return result;
}

/** Runs best-effort retention after a workflow has made its result available. */
export async function cleanupPullRequestSources(
  db: Database,
  repositoryId: string,
  deadline?: number,
) {
  try {
    await pruneReviewSnapshotsAndDrain(db, repositoryId, deadline);
    await startUnitStorageBackfillQuietly(db);
  } catch (cause) {
    console.error("Source-retention cleanup will be retried", {
      name: cause instanceof Error ? cause.name : "UnknownError",
      code:
        typeof cause === "object" && cause && "code" in cause
          ? String(cause.code)
          : undefined,
    });
  }
}
