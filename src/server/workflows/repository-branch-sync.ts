import { and, eq, inArray } from "drizzle-orm";
import { FatalError, getWorkflowMetadata } from "workflow";
import {
  repositoryBranchMonitors,
  repositoryBranchSyncRuns,
  workflowRuns,
} from "@/drizzle/schema";
import { db } from "~/server/db";
import { ProviderError } from "~/server/providers/types";
import {
  pruneRepositoryBranchSnapshots,
  REPOSITORY_SYNC_PROGRESS,
  RepositorySyncTimeBudgetError,
  syncRepositoryBranch,
} from "~/server/repo-reviews/sync";
import { reviewSyncFailureDetails } from "~/server/sync/error";
import { ensureWorkflowRunLink, openWorkflowMirror } from "./run-link";

/** Extracts a safe bounded synchronization failure for durable storage. */
function failureText(cause: unknown) {
  if (cause instanceof ProviderError) return cause.message.slice(0, 300);
  if (!(cause instanceof Error)) return "Repository synchronization failed";
  const { message, code } = reviewSyncFailureDetails(cause);
  return (code ? `${message} (${code})` : message).slice(0, 300);
}

/** Reads when the platform stops this invocation, where the world knows it. */
async function invocationDeadline() {
  try {
    const { getWorld } = await import("workflow/runtime");
    const deadline = await (await getWorld()).getRuntimeDeadline?.();
    return deadline?.getTime();
  } catch {
    return undefined;
  }
}

/**
 * Selects a sync run while it is still open, so an overlapping attempt cannot
 * overwrite the outcome another attempt already recorded.
 */
function openSyncRun(syncId: string) {
  return and(
    eq(repositoryBranchSyncRuns.id, syncId),
    inArray(repositoryBranchSyncRuns.status, ["queued", "running"]),
  );
}

/**
 * The longest a finishing step spends removing expired snapshots, and the time
 * it keeps in hand to record the outcome afterwards.
 */
const PRUNE_BUDGET_MS = 5 * 60_000;
const COMPLETION_MARGIN_MS = 30_000;

/**
 * Durably captures one monitored repository branch.
 *
 * Capture and the work after publication are separate steps, so a retry of
 * the finishing work never repeats a capture that already published, and each
 * step reports back only identifiers and counts.
 */
export async function repositoryBranchSyncWorkflow(
  syncId: string,
  startToken?: string,
) {
  "use workflow";
  const { workflowRunId } = getWorkflowMetadata();
  try {
    const captured = await executeRepositoryBranchSync(
      syncId,
      workflowRunId,
      startToken,
    );
    if ("superseded" in captured) return captured;
    await finishRepositoryBranchSync(syncId, workflowRunId);
    return captured;
  } catch (cause) {
    await recordTerminalFailure(syncId, workflowRunId, failureText(cause));
    throw cause;
  }
}

/** Records a terminal workflow failure that exhausted step retries. */
async function recordTerminalFailure(
  syncId: string,
  providerRunId: string,
  error: string,
) {
  "use step";
  const updatedRuns = await db
    .update(repositoryBranchSyncRuns)
    .set({ status: "failed", error, completedAt: new Date() })
    .where(
      and(
        eq(repositoryBranchSyncRuns.id, syncId),
        inArray(repositoryBranchSyncRuns.status, ["queued", "running"]),
      ),
    )
    .returning({ monitorId: repositoryBranchSyncRuns.monitorId });
  const updatedRun = updatedRuns[0];
  if (updatedRun) {
    await db
      .update(repositoryBranchMonitors)
      .set({ lastCheckedAt: new Date(), lastError: error })
      .where(eq(repositoryBranchMonitors.id, updatedRun.monitorId));
  }
  await db
    .update(workflowRuns)
    .set({ status: "failed", error, completedAt: new Date() })
    .where(
      and(
        eq(workflowRuns.providerRunId, providerRunId),
        inArray(workflowRuns.status, ["queued", "running"]),
      ),
    );
}

/**
 * Captures and publishes the branch snapshot behind a repository sync run.
 *
 * An attempt that starts after an earlier one already published the current
 * head resumes from that snapshot instead of capturing the branch again.
 */
async function executeRepositoryBranchSync(
  syncId: string,
  providerRunId: string,
  startToken?: string,
) {
  "use step";
  const workflow = await ensureWorkflowRunLink(db, {
    kind: "sync_repository_branch",
    targetId: syncId,
    providerRunId,
    startToken,
  });
  if (!workflow) return { syncId, superseded: true as const };
  const run = await db.query.repositoryBranchSyncRuns.findFirst({
    where: eq(repositoryBranchSyncRuns.id, syncId),
  });
  if (!run) throw new Error("Repository synchronization run not found");
  await db
    .update(repositoryBranchSyncRuns)
    .set({
      status: "running",
      progress: REPOSITORY_SYNC_PROGRESS.fetching,
      error: null,
      startedAt: new Date(),
      completedAt: null,
    })
    .where(eq(repositoryBranchSyncRuns.id, run.id));
  await db
    .update(workflowRuns)
    .set({
      status: "running",
      error: null,
      startedAt: new Date(),
      completedAt: null,
    })
    .where(eq(workflowRuns.id, workflow.id));
  try {
    const result = await syncRepositoryBranch(db, run.monitorId, {
      force: run.force,
      deadline: await invocationDeadline(),
      publishedSince: run.createdAt,
      onProgress: async (progress) => {
        await db
          .update(repositoryBranchSyncRuns)
          .set({ progress })
          .where(openSyncRun(run.id));
      },
    });
    return { ...result, syncId };
  } catch (cause) {
    const error = failureText(cause);
    const failedRuns = await db
      .update(repositoryBranchSyncRuns)
      .set({ status: "failed", error, completedAt: new Date() })
      .where(openSyncRun(run.id))
      .returning({ id: repositoryBranchSyncRuns.id });
    if (failedRuns.length > 0) {
      await db
        .update(repositoryBranchMonitors)
        .set({ lastCheckedAt: new Date(), lastError: error })
        .where(eq(repositoryBranchMonitors.id, run.monitorId));
    }
    await db
      .update(workflowRuns)
      .set({ status: "failed", error, completedAt: new Date() })
      .where(openWorkflowMirror(workflow.id));
    // A stage too large for a whole run would run out of time again; one left
    // short by slow earlier stages may finish in a fresh invocation.
    if (cause instanceof RepositorySyncTimeBudgetError && cause.exceedsRun) {
      throw new FatalError(error);
    }
    throw cause;
  }
}

/**
 * Removes expired snapshots and completes a run whose snapshot is published.
 *
 * Removal stops at its own budget, so a branch with many expired snapshots
 * cannot keep the run from completing; the next run continues the removal.
 */
async function finishRepositoryBranchSync(
  syncId: string,
  providerRunId: string,
) {
  "use step";
  const workflow = await ensureWorkflowRunLink(db, {
    kind: "sync_repository_branch",
    targetId: syncId,
    providerRunId,
  });
  const run = await db.query.repositoryBranchSyncRuns.findFirst({
    where: eq(repositoryBranchSyncRuns.id, syncId),
  });
  if (!run) throw new Error("Repository synchronization run not found");
  if (run.status === "completed") return;
  await db
    .update(repositoryBranchSyncRuns)
    .set({ progress: REPOSITORY_SYNC_PROGRESS.finishing })
    .where(eq(repositoryBranchSyncRuns.id, run.id));
  const invocationEnd = await invocationDeadline();
  const pruneDeadline = Math.min(
    Date.now() + PRUNE_BUDGET_MS,
    invocationEnd === undefined
      ? Number.POSITIVE_INFINITY
      : invocationEnd - COMPLETION_MARGIN_MS,
  );
  await pruneRepositoryBranchSnapshots(db, run.monitorId, pruneDeadline);
  await db.transaction(async (tx) => {
    await tx
      .update(repositoryBranchSyncRuns)
      .set({
        status: "completed",
        progress: REPOSITORY_SYNC_PROGRESS.completed,
        error: null,
        completedAt: new Date(),
      })
      .where(eq(repositoryBranchSyncRuns.id, run.id));
    await tx
      .update(workflowRuns)
      .set({ status: "completed", error: null, completedAt: new Date() })
      .where(eq(workflowRuns.id, workflow.id));
  });
}
