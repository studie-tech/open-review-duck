import { and, eq, inArray, ne, sql } from "drizzle-orm";
import { getWorkflowMetadata } from "workflow";
import {
  pullRequests,
  syncQueueRequests,
  syncRuns,
  workflowRuns,
} from "@/drizzle/schema";
import { SYNC_PROGRESS } from "~/lib/sync-progress";
import { db } from "~/server/db";
import { ProviderError } from "~/server/providers/types";
import { assignPullRequestToQueue } from "~/server/review/queue";
import { queueForTeam } from "~/server/review/shared-queue";
import { reviewSyncFailureDetails } from "~/server/sync/error";
import { PullRequestEndedError, syncPullRequest } from "~/server/sync/service";
import { ensureWorkflowRunLink } from "./run-link";

/**
 * Names the failure a run ended on without keeping the query that carried it.
 *
 * A rejected statement arrives wrapped in an error whose message is the whole
 * statement and every value bound to it: private source, at a size the column
 * recording it was never meant to hold. The cause underneath that wrapper is
 * the part that says what actually went wrong, and it is the part a reviewer's
 * guidance can be read from. A provider failure already arrives named and
 * bounded, and the status it carries is what that guidance turns on, so it is
 * kept exactly as the provider stated it.
 */
function synchronizationFailureText(cause: unknown) {
  if (cause instanceof ProviderError) return cause.message.slice(0, 300);
  if (!(cause instanceof Error)) return "Synchronization failed";
  const { message, code } = reviewSyncFailureDetails(cause);
  return code ? `${message} (${code})` : message;
}

/** Durably synchronizes one pull request using identifier-only workflow state. */
export async function syncPullRequestWorkflow(
  syncId: string,
  startToken?: string,
) {
  "use workflow";
  const { workflowRunId } = getWorkflowMetadata();
  try {
    const result = await executeSynchronization(
      syncId,
      workflowRunId,
      startToken,
    );
    if (!("superseded" in result)) {
      await startReviewOfNewRevision(syncId);
      await reportOnNewRevision(syncId);
      await finishSynchronizationMaintenance(syncId);
    }
    return result;
  } catch (cause) {
    await recordTerminalSynchronizationFailure(
      syncId,
      workflowRunId,
      synchronizationFailureText(cause),
    );
    throw cause;
  }
}

/**
 * Starts the automatic review a published revision calls for.
 *
 * The revision is already usable, so a review that cannot start is recorded on
 * the repository and never fails the synchronization.
 */
async function startReviewOfNewRevision(syncId: string) {
  try {
    await startAutomaticReviewAfterSync(syncId);
  } catch {
    // `startAutomaticReview` recorded why before the step gave up.
  }
}

/** Runs the automatic review start as its own retryable step. */
async function startAutomaticReviewAfterSync(syncId: string) {
  "use step";
  const sync = await db.query.syncRuns.findFirst({
    columns: { repositoryId: true, pullRequestNumber: true },
    where: eq(syncRuns.id, syncId),
  });
  if (!sync) return;
  const { startAutomaticReview } = await import(
    "~/server/review/automatic-review"
  );
  await startAutomaticReview(db, sync);
}

/**
 * Reports the merge check on a published revision, which has none yet.
 *
 * Like the review above, it never fails the synchronization: the check is
 * brought up to date again when the pull request is reviewed or opened.
 */
async function reportOnNewRevision(syncId: string) {
  try {
    await updateMergeCheckAfterSync(syncId);
  } catch {
    // The failed step was logged by the workflow.
  }
}

/** Runs the merge check of a published revision as its own retryable step. */
async function updateMergeCheckAfterSync(syncId: string) {
  "use step";
  const [synced] = await db
    .select({ pullRequestId: pullRequests.id })
    .from(syncRuns)
    .innerJoin(
      pullRequests,
      and(
        eq(pullRequests.repositoryId, syncRuns.repositoryId),
        eq(pullRequests.number, syncRuns.pullRequestNumber),
      ),
    )
    .where(eq(syncRuns.id, syncId))
    .limit(1);
  if (!synced) return;
  const { updateMergeCheck } = await import("~/server/review/merge-check");
  await updateMergeCheck(db, synced.pullRequestId);
}

/** Records a workflow-level failure when a step exhausts retries without re-entering application code. */
async function recordTerminalSynchronizationFailure(
  syncId: string,
  providerRunId: string,
  error: string,
) {
  "use step";
  await db
    .update(syncRuns)
    .set({ status: "failed", error, completedAt: new Date() })
    .where(
      and(
        eq(syncRuns.id, syncId),
        inArray(syncRuns.status, ["queued", "running"]),
      ),
    );
  await db
    .update(workflowRuns)
    .set({ status: "failed", error, completedAt: new Date() })
    .where(
      and(
        eq(workflowRuns.providerRunId, providerRunId),
        inArray(workflowRuns.status, ["queued", "running"]),
      ),
    );
  await settleEndedRun(syncId);
}

/** Runs one coarse, idempotent synchronization step from persisted identity. */
async function executeSynchronization(
  syncId: string,
  providerRunId: string,
  startToken?: string,
) {
  "use step";
  const workflow = await ensureWorkflowRunLink(db, {
    kind: "sync_pull_request",
    targetId: syncId,
    providerRunId,
    startToken,
  });
  if (!workflow) return { syncId, superseded: true as const };
  const sync = await db.query.syncRuns.findFirst({
    where: eq(syncRuns.id, syncId),
  });
  if (!sync) throw new Error("Synchronization run not found");
  if (sync.status === "completed") {
    // A worker can die between the two status writes. Reentering the step
    // repairs its mirror without publishing or downloading the source again.
    await db
      .update(workflowRuns)
      .set({ status: "completed", completedAt: sync.completedAt ?? new Date() })
      .where(eq(workflowRuns.id, workflow.id));
    return {
      syncId,
      snapshotId: sync.resultSnapshotId,
      snapshotCreated: sync.snapshotCreated,
    };
  }
  if (sync.status === "failed" || sync.status === "cancelled")
    return { syncId, superseded: true as const };
  const started = await db
    .update(syncRuns)
    .set({
      status: "running",
      progress: SYNC_PROGRESS.fetching,
      startedAt: sync.startedAt ?? new Date(),
      attempt: sql`${syncRuns.attempt} + 1`,
      error: null,
    })
    .where(
      and(
        eq(syncRuns.id, sync.id),
        inArray(syncRuns.status, ["queued", "running"]),
      ),
    )
    .returning();
  if (!started.length) return { syncId, superseded: true as const };
  await db
    .update(workflowRuns)
    .set({ status: "running", startedAt: new Date() })
    .where(eq(workflowRuns.id, workflow.id));
  // The request version the latest pass read: a failure leaves anything
  // asked for after it to a follow-up instead of dropping it.
  const read = { version: sync.requestVersion };
  try {
    return await analyzeLatestRevision(sync, workflow.id, read);
  } catch (cause) {
    await recordUnreadRequests(sync.id, read.version);
    throw cause;
  }
}

/**
 * Analyzes the newest revision, draining requests that arrive meanwhile, and
 * completes the run with its snapshot.
 */
async function analyzeLatestRevision(
  sync: typeof syncRuns.$inferSelect,
  workflowRunId: string,
  read: { version: number },
) {
  const syncId = sync.id;
  let requestVersion = sync.requestVersion;
  let verifySources = sync.verifySources;
  let reviewer = Boolean(sync.reviewerRequestedAt);
  let result: Awaited<ReturnType<typeof syncPullRequest>> | undefined;
  // Bounded draining coalesces pushes; completed source and extraction are
  // private durable checkpoints, so another pass fetches only cache misses.
  for (let pass = 0; pass < 4; pass++) {
    read.version = requestVersion;
    // This pass reads the newest head, which covers every push before it.
    await db
      .update(syncRuns)
      .set({ followUpRequestedAt: null })
      .where(eq(syncRuns.id, sync.id));
    try {
      result = await syncPullRequest(
        db,
        sync.repositoryId,
        sync.pullRequestNumber,
        {
          deferRetention: true,
          confirmLatest: true,
          analyzeEnded: reviewer,
          onNewerRevision: () => requestNewerRevision(sync.id),
          verifySources,
          onMetrics: async (metrics) => {
            await db
              .update(syncRuns)
              .set({ metrics })
              .where(eq(syncRuns.id, sync.id));
          },
          onProgress: async (progress) => {
            await db
              .update(syncRuns)
              .set({ progress })
              .where(eq(syncRuns.id, sync.id));
          },
        },
      );
    } catch (cause) {
      if (!(cause instanceof PullRequestEndedError)) throw cause;
      return completeEndedSynchronization(sync.id, workflowRunId);
    }
    const latest = await db.query.syncRuns.findFirst({
      where: eq(syncRuns.id, syncId),
    });
    if (latest?.requestVersion === requestVersion) break;
    requestVersion = latest?.requestVersion ?? requestVersion;
    verifySources = latest?.verifySources ?? verifySources;
    reviewer = reviewer || Boolean(latest?.reviewerRequestedAt);
    if (pass === 3) {
      // A pull request still moving after every pass publishes what it read
      // and hands the rest to a follow-up, instead of failing and retrying.
      await recordUnreadRequests(sync.id, read.version);
    }
  }
  if (!result) throw new Error("Synchronization produced no result");
  await db
    .update(syncRuns)
    .set({ progress: SYNC_PROGRESS.addingToQueue })
    .where(eq(syncRuns.id, sync.id));
  const queueRequests = await db.query.syncQueueRequests.findMany({
    where: eq(syncQueueRequests.syncRunId, sync.id),
  });
  for (const request of queueRequests) {
    await assignPullRequestToQueue(db, {
      pullRequestId: result.pullRequest.id,
      userId: request.userId,
      source: request.source,
      headSha: result.pullRequest.headSha,
      explicit: request.explicit,
    });
  }
  await queueForTeam(db, {
    pullRequestId: result.pullRequest.id,
    headSha: result.pullRequest.headSha,
  });
  const completed = await db
    .update(syncRuns)
    .set({
      status: "completed",
      progress: SYNC_PROGRESS.completed,
      completedAt: new Date(),
      resultSnapshotId: result.snapshot.id,
      snapshotCreated: result.snapshotCreated,
    })
    // A request racing the last metadata check must keep this owner active.
    .where(
      and(
        eq(syncRuns.id, sync.id),
        eq(syncRuns.requestVersion, requestVersion),
        eq(syncRuns.status, "running"),
      ),
    )
    .returning();
  if (!completed.length)
    throw new Error("A newer synchronization request is pending");
  await db
    .update(workflowRuns)
    .set({ status: "completed", completedAt: new Date() })
    .where(eq(workflowRuns.id, workflowRunId));
  return {
    snapshotCreated: result.snapshotCreated,
    snapshotId: result.snapshot.id,
    syncId,
    unitCount: result.unitCount,
  };
}

/**
 * Asks for a follow-up when a run fails after requests it never read.
 *
 * A reviewer's run that keeps being pushed to can run out of passes or
 * retries; the newest head is still owed, and settling the failed run opens
 * it at once. A retried step clears the request again when its first pass
 * reads the newest head.
 */
async function recordUnreadRequests(syncId: string, readVersion: number) {
  await db
    .update(syncRuns)
    .set({
      followUpRequestedAt: sql`coalesce(${syncRuns.followUpRequestedAt}, ${new Date().toISOString()}::timestamptz)`,
    })
    .where(
      and(eq(syncRuns.id, syncId), ne(syncRuns.requestVersion, readVersion)),
    );
}

/**
 * Records that the pull request moved past the head this pass analyzed.
 *
 * A run a reviewer asked for drains another pass at once, so it never ends
 * on an older head. Any other run asks for one follow-up run that waits for
 * the pushes to settle.
 */
async function requestNewerRevision(syncId: string) {
  await db
    .update(syncRuns)
    .set({
      requestVersion: sql`case when ${syncRuns.reviewerRequestedAt} is null then ${syncRuns.requestVersion} else ${syncRuns.requestVersion} + 1 end`,
      followUpRequestedAt: sql`case when ${syncRuns.reviewerRequestedAt} is null then coalesce(${syncRuns.followUpRequestedAt}, ${new Date().toISOString()}::timestamptz) else ${syncRuns.followUpRequestedAt} end`,
    })
    .where(eq(syncRuns.id, syncId));
}

/** Completes a run whose pull request had already ended, publishing nothing. */
async function completeEndedSynchronization(
  syncId: string,
  workflowRunId: string,
) {
  await db
    .update(syncRuns)
    .set({
      status: "completed",
      progress: SYNC_PROGRESS.completed,
      completedAt: new Date(),
      snapshotCreated: false,
      followUpRequestedAt: null,
    })
    .where(and(eq(syncRuns.id, syncId), eq(syncRuns.status, "running")));
  await db
    .update(workflowRuns)
    .set({ status: "completed", completedAt: new Date() })
    .where(eq(workflowRuns.id, workflowRunId));
  return { syncId, snapshotCreated: false, snapshotId: null, unitCount: 0 };
}

/** Runs maintenance separately so its retries never replay source publication. */
async function finishSynchronizationMaintenance(syncId: string) {
  "use step";
  await settleEndedRun(syncId);
}

/**
 * Opens the follow-up this run's pushes asked for and maintains the
 * repository if this run was the last in flight. A failure is thrown, so the
 * step is retried rather than the follow-up being lost.
 */
async function settleEndedRun(syncId: string) {
  const { settleEndedPullRequestSync } = await import("./sync-settlement");
  await settleEndedPullRequestSync(db, syncId, { maintain: "now" });
}
