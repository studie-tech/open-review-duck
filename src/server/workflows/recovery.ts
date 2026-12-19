import "server-only";

import {
  type AnyColumn,
  and,
  asc,
  eq,
  gt,
  inArray,
  isNotNull,
  isNull,
  lt,
  notInArray,
  or,
  type SQL,
  sql,
} from "drizzle-orm";
import { getRun } from "workflow/api";
import { WorkflowRunNotFoundError } from "workflow/internal/errors";
import {
  aiJobs,
  aiReviewItems,
  repositoryBranchMonitors,
  repositoryBranchSyncRuns,
  syncRuns,
  workflowRuns,
} from "@/drizzle/schema";
import type { db as database } from "~/server/db";
import { deferralOverdue } from "~/server/sync/coalescing";
import { type WorkflowKind, workflowStartLockKey } from "./run-link";

type Database = typeof database;

/**
 * How long a run is left alone before its liveness is examined at all.
 *
 * A run is created before its durable workflow is linked, so a younger run
 * without a link is ordinarily a start still in progress rather than a loss.
 */
export const WORKFLOW_RECOVERY_GRACE_MS = 2 * 60_000;

/**
 * How long a synchronization may go without starting a new attempt.
 *
 * One attempt runs inside one function invocation, which the platform stops
 * after at most thirty minutes, and every attempt stamps a new start time on
 * the workflow mirror. A run that has neither finished nor restarted for this
 * long is not coming back, whatever the durable world still reports for it.
 */
export const SYNC_RUN_MAX_SILENCE_MS = 2 * 60 * 60_000;

/** How long an AI run may stay live; long deep reviews finish well inside it. */
export const AI_JOB_MAX_AGE_MS = 24 * 60 * 60_000;

const RECOVERY_BATCH_SIZE = 50;

/**
 * How many candidates one pass examines at most.
 *
 * Candidates are read oldest first in pages, so live runs at the head of the
 * queue cannot keep an abandoned run behind them from being examined.
 */
const RECOVERY_MAX_CANDIDATES = 200;

/**
 * A keyset position in creation order.
 *
 * `createdAt` is the database's own text form of the timestamp: a JavaScript
 * date keeps only milliseconds, so a page ending inside a millisecond would
 * otherwise start the next page before its own last row.
 */
interface RecoveryCursor {
  createdAt: string;
  id: string;
}

/** Reads a creation time at full database precision for a keyset cursor. */
function cursorCreatedAt(createdAt: AnyColumn) {
  return sql<string>`${createdAt}::text`;
}

/** Reads candidates oldest first, page by page, up to the pass limit. */
async function* recoveryCandidates<Row>(
  page: (after: RecoveryCursor | undefined) => Promise<Row[]>,
  key: (row: Row) => RecoveryCursor,
) {
  let after: RecoveryCursor | undefined;
  for (
    let examined = 0;
    examined < RECOVERY_MAX_CANDIDATES;
    examined += RECOVERY_BATCH_SIZE
  ) {
    const rows = await page(after);
    yield* rows;
    const last = rows.at(-1);
    if (!last || rows.length < RECOVERY_BATCH_SIZE) return;
    after = key(last);
  }
}

/** Selects rows strictly after a keyset position ordered by creation. */
function afterKey(
  columns: { createdAt: AnyColumn; id: AnyColumn },
  after: RecoveryCursor | undefined,
): SQL | undefined {
  if (!after) return undefined;
  const createdAt = sql`${after.createdAt}::timestamptz`;
  return or(
    sql`${columns.createdAt} > ${createdAt}`,
    and(sql`${columns.createdAt} = ${createdAt}`, gt(columns.id, after.id)),
  );
}

/** Returns the most recent of the instants a run is known to have been active. */
function latestActivity(...instants: (Date | null | undefined)[]) {
  return new Date(
    Math.max(
      ...instants.map(
        (instant) => instant?.getTime() ?? Number.NEGATIVE_INFINITY,
      ),
    ),
  );
}

/**
 * Starts a run that is still waiting for its subject to settle once its timer
 * has evidently been lost.
 *
 * A waiting run has neither a workflow nor a lease, only the durable timer
 * that starts it. If that timer never started, ran out of retries, or woke
 * far too late, the request it holds is still owed: the run is started,
 * never failed, because the head it waits for is already recorded and no
 * later state check would ask for it again. Reports whether the run is
 * waiting at all, so recovery leaves it alone either way.
 */
async function startOverdueWaitingRun(
  db: Database,
  kind: "sync_pull_request" | "sync_repository_branch",
  run: { id: string; status: string; deferredUntil: Date | null },
  now: Date,
) {
  if (run.status !== "queued" || !run.deferredUntil) return false;
  if (!deferralOverdue(run.deferredUntil, now)) return true;
  try {
    const { startDeferredSyncIfDue } = await import("./service");
    await startDeferredSyncIfDue(db, { kind, runId: run.id });
  } catch {
    // The next recovery pass or request starts it.
  }
  return true;
}

export const ABANDONED_REPOSITORY_SYNC_MESSAGE =
  "Repository synchronization stopped before it finished, usually because the repository took longer than one run allows. Check again to retry.";
export const ABANDONED_PULL_REQUEST_SYNC_MESSAGE =
  "Synchronization stopped before it finished. Sync again to retry.";
export const ABANDONED_AI_JOB_MESSAGE =
  "The AI run stopped before it finished. Start it again to retry.";

export type WorkflowLiveness = "alive" | "ended" | "unknown";

/** Asks the durable world whether a run can still make progress. */
export async function workflowRunLiveness(
  providerRunId: string,
): Promise<WorkflowLiveness> {
  try {
    const status = await getRun(providerRunId).status;
    return status === "pending" || status === "running" ? "alive" : "ended";
  } catch (cause) {
    return WorkflowRunNotFoundError.is(cause) ? "ended" : "unknown";
  }
}

interface RecoveryCandidate {
  providerRunId: string | null;
  workflowStartLeaseExpiresAt: Date | null;
  lastActivityAt: Date;
}

/**
 * Decides whether an application run has lost the workflow that drives it.
 *
 * The durable world is authoritative when it says a run ended, because the
 * application row is then a mirror nothing will ever update again. When it
 * reports the run alive, or cannot be reached, only a bounded silence ends
 * it: a killed invocation leaves the world's run open while every retry would
 * still have restarted the attempt.
 */
export async function runIsAbandoned(
  candidate: RecoveryCandidate,
  options: {
    now: Date;
    maxSilenceMs: number;
    liveness?: (providerRunId: string) => Promise<WorkflowLiveness>;
  },
) {
  const silentFor = options.now.getTime() - candidate.lastActivityAt.getTime();
  if (!candidate.providerRunId) {
    // An unlinked run is only abandoned once no starter holds its lease.
    return (
      !candidate.workflowStartLeaseExpiresAt ||
      candidate.workflowStartLeaseExpiresAt <= options.now
    );
  }
  if (silentFor >= options.maxSilenceMs) return true;
  const liveness = await (options.liveness ?? workflowRunLiveness)(
    candidate.providerRunId,
  );
  return liveness === "ended";
}

/** Stops a durable run that outlived its silence bound, if it still exists. */
async function cancelQuietly(providerRunId: string | null) {
  if (!providerRunId) return;
  try {
    await getRun(providerRunId).cancel();
  } catch {
    // The run may already have ended; the application row is closed either way.
  }
}

/** Marks the mirrored workflow row of an abandoned application run failed. */
async function failWorkflowMirror(
  tx: Parameters<Parameters<Database["transaction"]>[0]>[0],
  workflowRunId: string | null,
  error: string,
) {
  if (!workflowRunId) return;
  await tx
    .update(workflowRuns)
    .set({ status: "failed", error, completedAt: new Date() })
    .where(
      and(
        eq(workflowRuns.id, workflowRunId),
        inArray(workflowRuns.status, ["queued", "running"]),
      ),
    );
}

/**
 * Takes the locks that order recovery against starting and linking one run.
 *
 * `scopeKey` is the lock a starter takes before it locks the run row, so
 * recovery and a start never hold one lock each while waiting on the other.
 */
async function lockWorkflowTarget(
  tx: Parameters<Parameters<Database["transaction"]>[0]>[0],
  kind: WorkflowKind,
  targetId: string,
  scopeKey?: string,
) {
  if (scopeKey) {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${scopeKey}))`);
  }
  await tx.execute(
    sql`select pg_advisory_xact_lock(hashtext(${workflowStartLockKey(kind, targetId)}))`,
  );
}

/** Returns whether a row changed after it was judged abandoned. */
function changedSince(
  before: {
    status: string;
    workflowRunId: string | null;
    workflowStartLeaseExpiresAt: Date | null;
    startedAt: Date | null;
  },
  after:
    | {
        status: string;
        workflowRunId: string | null;
        workflowStartLeaseExpiresAt: Date | null;
        startedAt: Date | null;
      }
    | undefined,
) {
  return (
    !after ||
    (after.status !== "queued" && after.status !== "running") ||
    after.status !== before.status ||
    after.workflowRunId !== before.workflowRunId ||
    after.workflowStartLeaseExpiresAt?.getTime() !==
      before.workflowStartLeaseExpiresAt?.getTime() ||
    after.startedAt?.getTime() !== before.startedAt?.getTime()
  );
}

/**
 * Fails repository branch syncs whose durable workflow can no longer finish.
 *
 * A failed run releases its monitor, so the next scheduled check or a manual
 * check starts a fresh synchronization instead of rejoining the lost one.
 */
export async function recoverAbandonedRepositorySyncs(
  db: Database,
  scope: { workspaceId?: string; monitorId?: string } = {},
  options: {
    now?: Date;
    liveness?: (providerRunId: string) => Promise<WorkflowLiveness>;
  } = {},
) {
  const now = options.now ?? new Date();
  const candidates = recoveryCandidates(
    (after) =>
      db
        .select({
          run: repositoryBranchSyncRuns,
          providerRunId: workflowRuns.providerRunId,
          attemptStartedAt: workflowRuns.startedAt,
          cursor: cursorCreatedAt(repositoryBranchSyncRuns.createdAt),
        })
        .from(repositoryBranchSyncRuns)
        .leftJoin(
          workflowRuns,
          eq(workflowRuns.id, repositoryBranchSyncRuns.workflowRunId),
        )
        .where(
          and(
            scope.workspaceId
              ? eq(repositoryBranchSyncRuns.workspaceId, scope.workspaceId)
              : undefined,
            scope.monitorId
              ? eq(repositoryBranchSyncRuns.monitorId, scope.monitorId)
              : undefined,
            inArray(repositoryBranchSyncRuns.status, ["queued", "running"]),
            lt(
              repositoryBranchSyncRuns.createdAt,
              new Date(now.getTime() - WORKFLOW_RECOVERY_GRACE_MS),
            ),
            afterKey(repositoryBranchSyncRuns, after),
          ),
        )
        .orderBy(
          asc(repositoryBranchSyncRuns.createdAt),
          asc(repositoryBranchSyncRuns.id),
        )
        .limit(RECOVERY_BATCH_SIZE),
    ({ run, cursor }) => ({ createdAt: cursor, id: run.id }),
  );

  let recovered = 0;
  for await (const { run, providerRunId, attemptStartedAt } of candidates) {
    if (await startOverdueWaitingRun(db, "sync_repository_branch", run, now)) {
      continue;
    }
    const lastActivityAt = latestActivity(
      run.createdAt,
      run.startedAt,
      attemptStartedAt,
    );
    const abandoned = await runIsAbandoned(
      {
        providerRunId,
        workflowStartLeaseExpiresAt: run.workflowStartLeaseExpiresAt,
        lastActivityAt,
      },
      { now, maxSilenceMs: SYNC_RUN_MAX_SILENCE_MS, ...options },
    );
    if (!abandoned) continue;
    const failed = await db.transaction(async (tx) => {
      await lockWorkflowTarget(
        tx,
        "sync_repository_branch",
        run.id,
        `repository-sync-workflow:${run.monitorId}`,
      );
      const current = await tx.query.repositoryBranchSyncRuns.findFirst({
        where: eq(repositoryBranchSyncRuns.id, run.id),
      });
      if (changedSince(run, current)) return false;
      const completedAt = new Date();
      await tx
        .update(repositoryBranchSyncRuns)
        .set({
          status: "failed",
          error: ABANDONED_REPOSITORY_SYNC_MESSAGE,
          completedAt,
          // A delayed starter or retry presenting the old token is fenced.
          workflowStartToken: null,
          workflowStartLeaseExpiresAt: null,
        })
        .where(eq(repositoryBranchSyncRuns.id, run.id));
      await tx
        .update(repositoryBranchMonitors)
        .set({ lastError: ABANDONED_REPOSITORY_SYNC_MESSAGE })
        .where(eq(repositoryBranchMonitors.id, run.monitorId));
      await failWorkflowMirror(
        tx,
        run.workflowRunId,
        ABANDONED_REPOSITORY_SYNC_MESSAGE,
      );
      return true;
    });
    if (!failed) continue;
    recovered += 1;
    await cancelQuietly(providerRunId);
  }
  return recovered;
}

/** Fails pull-request syncs whose durable workflow can no longer finish. */
export async function recoverAbandonedPullRequestSyncs(
  db: Database,
  scope: {
    workspaceId?: string;
    repositoryId?: string;
    pullRequestNumber?: number;
  } = {},
  options: {
    now?: Date;
    liveness?: (providerRunId: string) => Promise<WorkflowLiveness>;
    /** Stops examining candidates once this time has passed. */
    deadline?: number;
  } = {},
) {
  const now = options.now ?? new Date();
  const candidates = recoveryCandidates(
    (after) =>
      db
        .select({
          run: syncRuns,
          providerRunId: workflowRuns.providerRunId,
          attemptStartedAt: workflowRuns.startedAt,
          cursor: cursorCreatedAt(syncRuns.createdAt),
        })
        .from(syncRuns)
        .leftJoin(workflowRuns, eq(workflowRuns.id, syncRuns.workflowRunId))
        .where(
          and(
            scope.workspaceId
              ? eq(syncRuns.workspaceId, scope.workspaceId)
              : undefined,
            scope.repositoryId
              ? eq(syncRuns.repositoryId, scope.repositoryId)
              : undefined,
            scope.pullRequestNumber === undefined
              ? undefined
              : eq(syncRuns.pullRequestNumber, scope.pullRequestNumber),
            inArray(syncRuns.status, ["queued", "running"]),
            lt(
              syncRuns.createdAt,
              new Date(now.getTime() - WORKFLOW_RECOVERY_GRACE_MS),
            ),
            afterKey(syncRuns, after),
          ),
        )
        .orderBy(asc(syncRuns.createdAt), asc(syncRuns.id))
        .limit(RECOVERY_BATCH_SIZE),
    ({ run, cursor }) => ({ createdAt: cursor, id: run.id }),
  );

  let recovered = 0;
  for await (const { run, providerRunId, attemptStartedAt } of candidates) {
    if (options.deadline !== undefined && Date.now() >= options.deadline) {
      break;
    }
    if (await startOverdueWaitingRun(db, "sync_pull_request", run, now)) {
      continue;
    }
    const abandoned = await runIsAbandoned(
      {
        providerRunId,
        workflowStartLeaseExpiresAt: run.workflowStartLeaseExpiresAt,
        // The run keeps its first start time across attempts; the workflow
        // mirror records when the latest attempt began.
        lastActivityAt: latestActivity(
          run.createdAt,
          run.startedAt,
          attemptStartedAt,
        ),
      },
      { now, maxSilenceMs: SYNC_RUN_MAX_SILENCE_MS, ...options },
    );
    if (!abandoned) continue;
    const failed = await db.transaction(async (tx) => {
      await lockWorkflowTarget(
        tx,
        "sync_pull_request",
        run.id,
        `sync-workflow:${run.repositoryId}:${run.pullRequestNumber}`,
      );
      const current = await tx.query.syncRuns.findFirst({
        where: eq(syncRuns.id, run.id),
      });
      // A retry keeps the run's first start time but counts a new attempt,
      // and the attempt it starts is not abandoned.
      if (changedSince(run, current) || current?.attempt !== run.attempt) {
        return false;
      }
      const closed = await tx
        .update(syncRuns)
        .set({
          status: "failed",
          error: ABANDONED_PULL_REQUEST_SYNC_MESSAGE,
          completedAt: new Date(),
          workflowStartToken: null,
          workflowStartLeaseExpiresAt: null,
        })
        .where(and(eq(syncRuns.id, run.id), eq(syncRuns.attempt, run.attempt)))
        .returning({ id: syncRuns.id });
      if (closed.length === 0) return false;
      await failWorkflowMirror(
        tx,
        run.workflowRunId,
        ABANDONED_PULL_REQUEST_SYNC_MESSAGE,
      );
      return true;
    });
    if (!failed) continue;
    recovered += 1;
    await cancelQuietly(providerRunId);
    const { settleQuietly } = await import("./service");
    await settleQuietly(db, run.id);
  }
  return recovered;
}

const LIVE_AI_JOB_STATUSES = [
  "queued",
  "running",
  "waiting_for_provider",
  "streaming",
] as const;

/**
 * Fails workflow-driven AI runs whose durable workflow can no longer finish.
 *
 * Examined are runs linked to a durable workflow and runs a starter claimed
 * but never linked; streamed answers are owned by the request that serves
 * them, carry neither, and are left alone. A run recovery already closed but
 * whose quota settlement or workflow mirror did not follow is finished too.
 */
export async function recoverAbandonedAiJobs(
  db: Database,
  scope: { workspaceId?: string; pullRequestId?: string } = {},
  options: {
    now?: Date;
    liveness?: (providerRunId: string) => Promise<WorkflowLiveness>;
  } = {},
) {
  const now = options.now ?? new Date();
  const candidates = recoveryCandidates(
    (after) =>
      db
        .select({
          job: aiJobs,
          providerRunId: workflowRuns.providerRunId,
          cursor: cursorCreatedAt(aiJobs.createdAt),
        })
        .from(aiJobs)
        .leftJoin(workflowRuns, eq(workflowRuns.id, aiJobs.workflowRunId))
        .where(
          and(
            scope.workspaceId
              ? eq(aiJobs.workspaceId, scope.workspaceId)
              : undefined,
            scope.pullRequestId
              ? eq(aiJobs.pullRequestId, scope.pullRequestId)
              : undefined,
            isNull(aiJobs.parentJobId),
            or(
              and(
                inArray(aiJobs.status, [...LIVE_AI_JOB_STATUSES]),
                or(
                  isNotNull(aiJobs.workflowRunId),
                  isNotNull(aiJobs.workflowStartLeaseExpiresAt),
                ),
              ),
              and(
                notInArray(aiJobs.status, [...LIVE_AI_JOB_STATUSES]),
                isNull(aiJobs.workflowStartToken),
                inArray(workflowRuns.status, ["queued", "running"]),
              ),
            ),
            lt(
              aiJobs.createdAt,
              new Date(now.getTime() - WORKFLOW_RECOVERY_GRACE_MS),
            ),
            afterKey(aiJobs, after),
          ),
        )
        .orderBy(asc(aiJobs.createdAt), asc(aiJobs.id))
        .limit(RECOVERY_BATCH_SIZE),
    ({ job, cursor }) => ({ createdAt: cursor, id: job.id }),
  );

  let recovered = 0;
  for await (const { job, providerRunId } of candidates) {
    if (!isLiveAiJob(job.status)) {
      // Closed by an earlier pass that stopped before settling it.
      await settleAbandonedAiJob(db, job);
      recovered += 1;
      continue;
    }
    const abandoned = await runIsAbandoned(
      {
        providerRunId,
        workflowStartLeaseExpiresAt: job.workflowStartLeaseExpiresAt,
        lastActivityAt: job.createdAt,
      },
      { now, maxSilenceMs: AI_JOB_MAX_AGE_MS, ...options },
    );
    if (!abandoned) continue;
    const owned = await db.transaction(async (tx) => {
      await lockWorkflowTarget(tx, "ai_job", job.id);
      const current = await tx.query.aiJobs.findFirst({
        columns: {
          status: true,
          workflowRunId: true,
          workflowStartLeaseExpiresAt: true,
        },
        where: eq(aiJobs.id, job.id),
      });
      if (
        !current ||
        current.workflowRunId !== job.workflowRunId ||
        current.workflowStartLeaseExpiresAt?.getTime() !==
          job.workflowStartLeaseExpiresAt?.getTime() ||
        !isLiveAiJob(current.status)
      ) {
        return false;
      }
      // Fences the old workflow: its next step sees a foreign start token and
      // stops before it calls a model or writes the job again.
      await tx
        .update(aiJobs)
        .set({ workflowStartToken: null, workflowStartLeaseExpiresAt: null })
        .where(eq(aiJobs.id, job.id));
      if (!job.workflowRunId) {
        // A start that never linked has no workflow or tree to close, and a
        // new start waits on the lock held here, so it closes in one unit.
        await failAbandonedAiJob(tx, job.id);
        const { settleAiJobQuota } = await import("~/server/ai/service");
        await settleAiJobQuota(tx, job.id);
      }
      return true;
    });
    if (!owned) continue;
    recovered += 1;
    if (!job.workflowRunId) continue;
    await cancelQuietly(providerRunId);
    await closeAbandonedAiJob(db, job);
  }
  return recovered;
}

/** Reports whether an AI run status is one a workflow may still advance. */
function isLiveAiJob(status: string) {
  return (LIVE_AI_JOB_STATUSES as readonly string[]).includes(status);
}

/** Fails a live AI run and its live children with the abandonment reason. */
async function failAbandonedAiJob(
  db: Database | Parameters<Parameters<Database["transaction"]>[0]>[0],
  jobId: string,
) {
  const failed = {
    status: "failed" as const,
    completionReason: "provider_failure" as const,
    error: ABANDONED_AI_JOB_MESSAGE,
    completedAt: new Date(),
  };
  await db
    .update(aiJobs)
    .set(failed)
    .where(
      and(
        eq(aiJobs.parentJobId, jobId),
        inArray(aiJobs.status, [...LIVE_AI_JOB_STATUSES]),
      ),
    );
  await db
    .update(aiJobs)
    .set(failed)
    .where(
      and(
        eq(aiJobs.id, jobId),
        inArray(aiJobs.status, [...LIVE_AI_JOB_STATUSES]),
      ),
    );
}

/**
 * Ends an abandoned AI run and, for a deep review, the tree it owns.
 *
 * A deep review whose plan was sealed closes the way the workflow itself
 * would after losing files: its unreviewed files are recorded as failed
 * coverage and the run finalizes with that partial result. A run that never
 * sealed a plan has nothing to report and fails outright.
 */
async function closeAbandonedAiJob(
  db: Database,
  job: typeof aiJobs.$inferSelect,
) {
  const sealedPlan =
    job.kind === "review" && job.unitVersionId === null
      ? await db.query.aiReviewItems.findFirst({
          columns: { id: true },
          where: eq(aiReviewItems.parentJobId, job.id),
        })
      : undefined;
  if (sealedPlan) {
    const { failDeepReviewTree } = await import("~/server/review/deep/cancel");
    await failDeepReviewTree(db, job.id, ABANDONED_AI_JOB_MESSAGE);
  } else {
    await failAbandonedAiJob(db, job.id);
  }
  await settleAbandonedAiJob(db, job);
}

/**
 * Settles a closed abandoned run's quota and then fails its workflow mirror.
 *
 * The quota settles after the run closed so it counts the children's tokens
 * that finalize rolls up. The open mirror is what marks the closure as
 * unfinished, so it is failed last and a pass that stops before it is
 * resumed by the next one.
 */
async function settleAbandonedAiJob(
  db: Database,
  job: typeof aiJobs.$inferSelect,
) {
  const { settleAiJobQuota } = await import("~/server/ai/service");
  await settleAiJobQuota(db, job.id);
  await db.transaction((tx) =>
    failWorkflowMirror(tx, job.workflowRunId, ABANDONED_AI_JOB_MESSAGE),
  );
}

export const ORPHANED_WORKFLOW_MESSAGE =
  "The run this record mirrors no longer belongs to any synchronization or AI run.";

/**
 * Closes open workflow mirrors that no live application run drives any more.
 *
 * Recovery reaches a mirror through the run that links it, so a mirror whose
 * run was deleted, or whose run finished under a newer workflow, would stay
 * open forever; those are failed. A worker can also die between finishing a
 * run and its mirror, and the retry that repairs the mirror may never come;
 * those take the status their run ended with. Every kind of run ends or is
 * recovered well inside a day, so only mirrors older than that are touched.
 */
export async function closeOrphanedWorkflowMirrors(
  db: Database,
  scope: { workspaceId?: string } = {},
  options: { now?: Date } = {},
) {
  const now = options.now ?? new Date();
  const stale = and(
    scope.workspaceId
      ? eq(workflowRuns.workspaceId, scope.workspaceId)
      : undefined,
    inArray(workflowRuns.status, ["queued", "running"]),
    lt(workflowRuns.createdAt, new Date(now.getTime() - AI_JOB_MAX_AGE_MS)),
  );
  const runTables = [
    ["ai_job", aiJobs],
    ["sync_pull_request", syncRuns],
    ["sync_repository_branch", repositoryBranchSyncRuns],
  ] as const;
  /** Matches a mirror of `kind` that its run in `table` still links to. */
  const linked = (kind: WorkflowKind, table: (typeof runTables)[number][1]) =>
    sql`(${workflowRuns.kind} = ${kind} and exists (select 1 from ${table} where ${table.id} = ${workflowRuns.targetId} and ${table.workflowRunId} = ${workflowRuns.id}))`;
  const closed = await db
    .update(workflowRuns)
    .set({
      status: "failed",
      error: ORPHANED_WORKFLOW_MESSAGE,
      completedAt: now,
    })
    .where(
      and(
        stale,
        sql`not (${sql.join(
          runTables.map(([kind, table]) => linked(kind, table)),
          sql` or `,
        )})`,
      ),
    )
    .returning({ providerRunId: workflowRuns.providerRunId });
  for (const [kind, table] of runTables) {
    const settled = await db
      .update(workflowRuns)
      .set({
        status: sql`${table.status}::text::workflow_run_status`,
        completedAt: sql`coalesce(${table.completedAt}, ${now.toISOString()}::timestamptz)`,
      })
      .from(table)
      .where(
        and(
          stale,
          eq(workflowRuns.kind, kind),
          eq(table.id, workflowRuns.targetId),
          eq(table.workflowRunId, workflowRuns.id),
          inArray(table.status, ["completed", "failed", "cancelled"]),
        ),
      )
      .returning({ providerRunId: workflowRuns.providerRunId });
    closed.push(...settled);
  }
  for (const { providerRunId } of closed) await cancelQuietly(providerRunId);
  return closed.length;
}
