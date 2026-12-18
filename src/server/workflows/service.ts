import "server-only";

import {
  and,
  asc,
  desc,
  eq,
  inArray,
  isNotNull,
  notInArray,
  sql,
} from "drizzle-orm";
import { getRun, start } from "workflow/api";
import {
  aiJobs,
  pullRequests,
  repositories,
  repositoryBranchMonitors,
  repositoryBranchSyncRuns,
  reviewSnapshots,
  syncQueueRequests,
  syncRuns,
  workflowRuns,
} from "@/drizzle/schema";
import type { db as database } from "~/server/db";
import type { ReviewQueueSource } from "~/server/review/queue";
import {
  automaticSyncsWait,
  deferralOverdue,
  deferredStart,
  FOLLOW_UPS_AT_QUIET_PERIOD,
  followUpQuietMs,
} from "~/server/sync/coalescing";
import { aiJobWorkflow } from "./ai-job";
import {
  type DeferredSyncKind,
  deferredSyncStartWorkflow,
} from "./deferred-sync-start";
import { pullRequestReviewWorkflow } from "./pull-request-review";
import {
  recoverAbandonedPullRequestSyncs,
  recoverAbandonedRepositorySyncs,
} from "./recovery";
import { repositoryBranchSyncWorkflow } from "./repository-branch-sync";
import { ensureWorkflowRunLink, workflowStartLockKey } from "./run-link";
import {
  establishReservedWorkflow,
  newWorkflowStartLease,
  reserveWorkflowStart,
} from "./start-reservation";
import { syncPullRequestWorkflow } from "./sync-pull-request";

type Database = typeof database;

/** The answer to a synchronization request that a waiting run absorbed. */
interface DeferredSyncResult {
  status: "queued" | "running" | "completed" | "failed" | "cancelled";
  syncId: string;
  workflowRunId: null;
}

/**
 * Starts one idempotent durable synchronization of a monitored branch.
 *
 * A deferred request comes from a background check nobody is watching: it
 * waits until the branch has stopped moving and joins a run that is already
 * waiting. Any other request starts the run at once, including one that is
 * waiting. A branch has at most one queued or running run at any time.
 */
export async function startRepositoryBranchSync(
  db: Database,
  input: {
    workspaceId: string;
    monitorId: string;
    force?: boolean;
    defer?: boolean;
  },
) {
  // A run whose workflow died would otherwise be rejoined forever.
  await recoverAbandonedRepositorySyncs(db, {
    workspaceId: input.workspaceId,
    monitorId: input.monitorId,
  });
  if (input.defer && !input.force && automaticSyncsWait()) {
    const deferred = await deferRepositoryBranchSync(db, input);
    if (deferred) return deferred;
  }
  return startRepositoryBranchSyncNow(db, input);
}

/**
 * Records a background check on the branch's waiting run, or opens one.
 *
 * Returns nothing when the check must start a run now instead: the waiting
 * run outlived the timer meant to start it, or no timer could be started.
 */
async function deferRepositoryBranchSync(
  db: Database,
  input: { workspaceId: string; monitorId: string },
): Promise<DeferredSyncResult | undefined> {
  const now = new Date();
  const outcome = await db.transaction(async (tx) => {
    await tx.execute(
      sql`select pg_advisory_xact_lock(hashtext(${`repository-sync-workflow:${input.monitorId}`}))`,
    );
    const monitor = await tx.query.repositoryBranchMonitors.findFirst({
      where: and(
        eq(repositoryBranchMonitors.id, input.monitorId),
        eq(repositoryBranchMonitors.workspaceId, input.workspaceId),
      ),
      columns: { id: true },
    });
    if (!monitor) throw new Error("Repository monitor not found");
    const active = await tx.query.repositoryBranchSyncRuns.findFirst({
      where: and(
        eq(repositoryBranchSyncRuns.monitorId, input.monitorId),
        inArray(repositoryBranchSyncRuns.status, ["queued", "running"]),
      ),
      orderBy: [desc(repositoryBranchSyncRuns.createdAt)],
    });
    if (active && startIsOwedNow(active, now)) return undefined;
    if (active?.deferredUntil) {
      await tx
        .update(repositoryBranchSyncRuns)
        .set({
          deferredUntil: deferredStart({
            openedAt: active.createdAt,
            requestedAt: now,
            current: active.deferredUntil,
          }),
        })
        .where(eq(repositoryBranchSyncRuns.id, active.id));
    }
    // A run already capturing the branch is joined: the next check after it
    // publishes finds any newer head and opens the run that reads it.
    if (active) {
      return {
        created: false,
        result: { status: active.status, syncId: active.id },
      };
    }
    const [run] = await tx
      .insert(repositoryBranchSyncRuns)
      .values({
        workspaceId: input.workspaceId,
        monitorId: input.monitorId,
        createdAt: now,
        deferredUntil: deferredStart({ openedAt: now, requestedAt: now }),
      })
      .returning();
    if (!run)
      throw new Error("Could not create repository synchronization run");
    return { created: true, result: { status: run.status, syncId: run.id } };
  });
  if (!outcome) return undefined;
  if (
    outcome.created &&
    !(await startDeferredTimer("sync_repository_branch", outcome.result.syncId))
  ) {
    return undefined;
  }
  return { ...outcome.result, workflowRunId: null };
}

/** Starts the durable timer that starts a waiting run, reporting success. */
async function startDeferredTimer(kind: DeferredSyncKind, runId: string) {
  try {
    await start(deferredSyncStartWorkflow, [kind, runId]);
    return true;
  } catch {
    // The caller starts the run itself instead of leaving it waiting.
    return false;
  }
}

/** The waiting run a timer or recovery meant to start is no longer waiting. */
class WaitingRunGoneError extends Error {
  override name = "WaitingRunGoneError";
}

/** A request pushed the waiting run's start back after its timer woke. */
class WaitingRunPostponedError extends Error {
  override name = "WaitingRunPostponedError";
  readonly wakeAt: number;

  /** Records when the timer must look again. */
  constructor(deferredUntil: Date) {
    super("The waiting run's start was pushed back");
    this.wakeAt = deferredUntil.getTime();
  }
}

/**
 * Identifies the waiting run a timer or recovery starts, and by when its
 * start time must have passed; without `dueBy` it starts regardless.
 */
interface WaitingRunStart {
  runId: string;
  dueBy?: Date;
}

/**
 * Confirms, under the run's locks, that the run a timer or recovery woke for
 * is still waiting and due: a request may have started it or pushed its start
 * back since the run was read.
 */
function assertWaitingRunDue(
  active: { id: string; deferredUntil: Date | null } | undefined,
  waiting: WaitingRunStart,
) {
  if (active?.id !== waiting.runId || !active.deferredUntil) {
    throw new WaitingRunGoneError();
  }
  if (waiting.dueBy && active.deferredUntil > waiting.dueBy) {
    throw new WaitingRunPostponedError(active.deferredUntil);
  }
}

/**
 * Reports whether a request must start an active run itself rather than join
 * it: a waiting run whose timer evidently died, or a run whose starter died
 * before linking a workflow and let its start lease lapse.
 */
function startIsOwedNow(
  run: {
    status: string;
    deferredUntil: Date | null;
    workflowRunId: string | null;
    workflowStartLeaseExpiresAt: Date | null;
  },
  now: Date,
) {
  if (run.deferredUntil) return deferralOverdue(run.deferredUntil, now);
  return (
    run.status === "queued" &&
    !run.workflowRunId &&
    (!run.workflowStartLeaseExpiresAt || run.workflowStartLeaseExpiresAt <= now)
  );
}

/** Starts or joins the branch's run without waiting for the branch to settle. */
function startRepositoryBranchSyncNow(
  db: Database,
  input: {
    workspaceId: string;
    monitorId: string;
    force?: boolean;
    onlyWaiting?: WaitingRunStart;
  },
) {
  // Reservation polling repeats once the run's start time has been cleared.
  let waitingChecked = false;
  return establishReservedWorkflow({
    reserve: () =>
      db.transaction(async (tx) => {
        await tx.execute(
          sql`select pg_advisory_xact_lock(hashtext(${`repository-sync-workflow:${input.monitorId}`}))`,
        );
        const monitor = await tx.query.repositoryBranchMonitors.findFirst({
          where: and(
            eq(repositoryBranchMonitors.id, input.monitorId),
            eq(repositoryBranchMonitors.workspaceId, input.workspaceId),
          ),
        });
        if (!monitor) throw new Error("Repository monitor not found");
        const active = await tx.query.repositoryBranchSyncRuns.findFirst({
          where: and(
            eq(repositoryBranchSyncRuns.monitorId, input.monitorId),
            inArray(repositoryBranchSyncRuns.status, ["queued", "running"]),
          ),
          orderBy: [desc(repositoryBranchSyncRuns.createdAt)],
        });
        if (input.onlyWaiting && !waitingChecked) {
          assertWaitingRunDue(active, input.onlyWaiting);
          waitingChecked = true;
        }
        if (active?.deferredUntil) {
          // Linking takes the workflow-start lock before it writes the run.
          await tx.execute(
            sql`select pg_advisory_xact_lock(hashtext(${workflowStartLockKey("sync_repository_branch", active.id)}))`,
          );
          await tx
            .update(repositoryBranchSyncRuns)
            .set({
              deferredUntil: null,
              // A forced check recaptures the branch the waiting run reads.
              ...(input.force ? { force: true } : {}),
            })
            .where(eq(repositoryBranchSyncRuns.id, active.id));
        }
        if (active) {
          return reserveWorkflowStart({
            lock: () =>
              tx.execute(
                sql`select pg_advisory_xact_lock(hashtext(${workflowStartLockKey("sync_repository_branch", active.id)}))`,
              ),
            load: () =>
              tx.query.repositoryBranchSyncRuns.findFirst({
                where: eq(repositoryBranchSyncRuns.id, active.id),
              }),
            missingMessage: "Repository synchronization run not found",
            linked: async (current, workflowRunId) => {
              const workflow = await tx.query.workflowRuns.findFirst({
                where: eq(workflowRuns.id, workflowRunId),
              });
              return workflow
                ? {
                    status: current.status,
                    syncId: current.id,
                    workflowRunId: workflow.providerRunId,
                  }
                : undefined;
            },
            claim: async (current, lease) => {
              await tx
                .update(repositoryBranchSyncRuns)
                .set({
                  workflowStartToken: lease.startToken,
                  workflowStartLeaseExpiresAt: lease.leaseExpiresAt,
                })
                .where(eq(repositoryBranchSyncRuns.id, current.id));
              return { status: current.status, syncId: current.id };
            },
          });
        }
        const lease = newWorkflowStartLease();
        const [run] = await tx
          .insert(repositoryBranchSyncRuns)
          .values({
            workspaceId: input.workspaceId,
            monitorId: input.monitorId,
            force: input.force ?? false,
            workflowStartToken: lease.startToken,
            workflowStartLeaseExpiresAt: lease.leaseExpiresAt,
          })
          .returning();
        if (!run)
          throw new Error("Could not create repository synchronization run");
        return {
          state: "claimed" as const,
          claim: { status: "queued" as const, syncId: run.id },
          ...lease,
        };
      }),
    start: async (claim, startToken) =>
      (await start(repositoryBranchSyncWorkflow, [claim.syncId, startToken]))
        .runId,
    link: async (claim, startToken, providerRunId) =>
      Boolean(
        await ensureWorkflowRunLink(db, {
          kind: "sync_repository_branch",
          targetId: claim.syncId,
          providerRunId,
          startToken,
        }),
      ),
    fail: async (claim, startToken, cause) => {
      await db
        .update(repositoryBranchSyncRuns)
        .set({
          status: "failed",
          error:
            cause instanceof Error
              ? cause.message.slice(0, 300)
              : "Workflow start failed",
          completedAt: new Date(),
          workflowStartLeaseExpiresAt: null,
        })
        .where(
          and(
            eq(repositoryBranchSyncRuns.id, claim.syncId),
            eq(repositoryBranchSyncRuns.status, "queued"),
            eq(repositoryBranchSyncRuns.workflowStartToken, startToken),
          ),
        );
    },
    result: (claim, workflowRunId) => ({ ...claim, workflowRunId }),
  });
}

interface PullRequestSyncRequest {
  workspaceId: string;
  repositoryId: string;
  pullRequestNumber: number;
  verifySources?: boolean;
  queue?: {
    userId: string;
    source: ReviewQueueSource;
    explicit: boolean;
  };
  /**
   * Waits until the pull request has stopped moving. Set for requests nobody
   * is waiting on: provider webhooks and background revision checks.
   */
  defer?: boolean;
  /** When the change behind a deferred request happened, if before now. */
  requestedAt?: Date;
  /**
   * A reviewer asked for this: the run starts at once and reads every push
   * that arrives while it analyzes before it ends.
   */
  reviewer?: boolean;
  /** How many automatic follow-ups in a row this request continues. */
  followUpCount?: number;
  /**
   * Start only this waiting run: its timer must not start or join another
   * run once its own was started, cancelled or ended, nor start it before a
   * later request's start time.
   */
  onlyWaiting?: WaitingRunStart;
  /**
   * The ended run whose recorded follow-up this request opens. It is taken
   * from that run in the same transaction that opens or joins the follow-up,
   * so callers racing over one ended run open it once.
   */
  followUpOf?: FollowUpHandoff;
}

/** An ended run's follow-up request, as the caller handing it over read it. */
interface FollowUpHandoff {
  syncId: string;
  requestedAt: Date;
  /** Set once a transaction that opens or joins the follow-up took it. */
  taken?: boolean;
}

/** Another caller already opened the follow-up an ended run asked for. */
export class FollowUpAlreadyOpenedError extends Error {
  override name = "FollowUpAlreadyOpenedError";
}

/**
 * Takes an ended run's follow-up request inside the transaction that opens
 * or joins its follow-up, once per handoff.
 */
async function takeFollowUpRequest(
  tx: Parameters<Parameters<Database["transaction"]>[0]>[0],
  handoff: FollowUpHandoff | undefined,
) {
  if (!handoff || handoff.taken) return;
  const taken = await tx
    .update(syncRuns)
    .set({ followUpRequestedAt: null })
    .where(
      and(
        eq(syncRuns.id, handoff.syncId),
        eq(syncRuns.followUpRequestedAt, handoff.requestedAt),
      ),
    )
    .returning({ id: syncRuns.id });
  if (taken.length === 0) throw new FollowUpAlreadyOpenedError();
  handoff.taken = true;
}

/**
 * Starts an idempotent durable pull-request synchronization.
 *
 * A pull request has at most one queued or running run. A deferred request
 * opens a run that waits until no request has arrived for the quiet period,
 * pushes a waiting run's start back, or asks a running analysis for one
 * follow-up run once it ends. Any other request starts the run at once,
 * including one that is waiting, so a reviewer never waits for the quiet
 * period.
 */
export async function startPullRequestSync(
  db: Database,
  input: PullRequestSyncRequest,
) {
  // A run whose workflow died would otherwise absorb every later request.
  await recoverAbandonedPullRequestSyncs(db, {
    workspaceId: input.workspaceId,
    repositoryId: input.repositoryId,
    pullRequestNumber: input.pullRequestNumber,
  });
  if (input.defer && !input.verifySources && automaticSyncsWait()) {
    const deferred = await deferPullRequestSync(db, input);
    if (deferred) return deferred;
  }
  return startPullRequestSyncNow(db, input);
}

/**
 * Records a deferred request on the pull request's run, or opens one.
 *
 * Returns nothing when the request must start a run now instead: the waiting
 * run outlived the timer meant to start it, or no timer could be started.
 */
async function deferPullRequestSync(
  db: Database,
  input: PullRequestSyncRequest,
): Promise<DeferredSyncResult | undefined> {
  const now = new Date();
  const requestedAt =
    input.requestedAt && input.requestedAt < now ? input.requestedAt : now;
  // A long chain waits its backed-off time from now, when the follow-up
  // opens, as well as the quiet period after the push.
  const notBefore =
    input.followUpCount && input.followUpCount > FOLLOW_UPS_AT_QUIET_PERIOD
      ? new Date(now.getTime() + followUpQuietMs(input.followUpCount))
      : undefined;
  const outcome = await db.transaction(async (tx) => {
    await tx.execute(
      sql`select pg_advisory_xact_lock(hashtext(${`sync-workflow:${input.repositoryId}:${input.pullRequestNumber}`}))`,
    );
    const repository = await tx.query.repositories.findFirst({
      where: and(
        eq(repositories.id, input.repositoryId),
        eq(repositories.workspaceId, input.workspaceId),
      ),
      columns: { id: true },
    });
    if (!repository) throw new Error("Repository not found");
    let active = await tx.query.syncRuns.findFirst({
      where: and(
        eq(syncRuns.repositoryId, input.repositoryId),
        eq(syncRuns.pullRequestNumber, input.pullRequestNumber),
        inArray(syncRuns.status, ["queued", "running"]),
      ),
      orderBy: [desc(syncRuns.createdAt)],
    });
    if (active) {
      // The same lock order as a reservation: start lock, then the row.
      await tx.execute(
        sql`select pg_advisory_xact_lock(hashtext(${workflowStartLockKey("sync_pull_request", active.id)}))`,
      );
      await tx.execute(
        sql`select id from ${syncRuns} where id = ${active.id} for update`,
      );
      active = await tx.query.syncRuns.findFirst({
        where: and(
          eq(syncRuns.id, active.id),
          inArray(syncRuns.status, ["queued", "running"]),
        ),
      });
    }
    if (active && startIsOwedNow(active, now)) return undefined;
    // A pull request nobody has seen yet is analyzed at once, so it reaches
    // the queues without waiting; only a moving head is worth waiting for.
    if (!active && !(await pullRequestHasSnapshot(tx, input))) {
      return undefined;
    }
    await takeFollowUpRequest(tx, input.followUpOf);
    let run = active;
    let created = false;
    if (!run) {
      [run] = await tx
        .insert(syncRuns)
        .values({
          workspaceId: input.workspaceId,
          repositoryId: input.repositoryId,
          pullRequestNumber: input.pullRequestNumber,
          createdAt: now,
          deferredUntil: deferredStart({
            openedAt: now,
            requestedAt,
            notBefore,
          }),
          followUpCount: input.followUpCount ?? null,
        })
        .returning();
      if (!run) throw new Error("Could not create synchronization run");
      created = true;
    } else if (run.deferredUntil) {
      await tx
        .update(syncRuns)
        .set({
          deferredUntil: deferredStart({
            openedAt: run.createdAt,
            requestedAt,
            current: run.deferredUntil,
            notBefore,
          }),
        })
        .where(eq(syncRuns.id, run.id));
    } else if (run.status === "running" && run.reviewerRequestedAt) {
      // A reviewer is waiting on this run: it reads the newer head before it
      // ends instead of handing it to a follow-up.
      await tx
        .update(syncRuns)
        .set({ requestVersion: sql`${syncRuns.requestVersion} + 1` })
        .where(eq(syncRuns.id, run.id));
    } else if (run.status === "running") {
      // The analysis may already have read an older head. The run asks for
      // one follow-up when it ends rather than analyzing again at once.
      await tx
        .update(syncRuns)
        .set({
          followUpRequestedAt: sql`greatest(${syncRuns.followUpRequestedAt}, ${requestedAt.toISOString()}::timestamptz)`,
        })
        .where(eq(syncRuns.id, run.id));
    }
    // A queued run that is starting reads the newest head when it begins.
    // Whichever run a follow-up joins continues its chain, so the run after
    // it waits as long as the chain has earned.
    if (input.followUpCount && !created) {
      await tx
        .update(syncRuns)
        .set({
          followUpCount: sql`greatest(coalesce(${syncRuns.followUpCount}, 0), ${input.followUpCount})`,
        })
        .where(eq(syncRuns.id, run.id));
    }
    if (input.queue) {
      await tx
        .insert(syncQueueRequests)
        .values({
          syncRunId: run.id,
          userId: input.queue.userId,
          source: input.queue.source,
          explicit: input.queue.explicit,
        })
        .onConflictDoUpdate({
          target: [syncQueueRequests.syncRunId, syncQueueRequests.userId],
          set: {
            source: input.queue.source,
            explicit: sql`${syncQueueRequests.explicit} or ${input.queue.explicit}`,
          },
        });
    }
    return { created, result: { status: run.status, syncId: run.id } };
  });
  if (!outcome) return undefined;
  if (
    outcome.created &&
    !(await startDeferredTimer("sync_pull_request", outcome.result.syncId))
  ) {
    return undefined;
  }
  return { ...outcome.result, workflowRunId: null };
}

/** Reports whether the pull request already has a review snapshot. */
async function pullRequestHasSnapshot(
  tx: Parameters<Parameters<Database["transaction"]>[0]>[0],
  input: { repositoryId: string; pullRequestNumber: number },
) {
  const [snapshot] = await tx
    .select({ id: reviewSnapshots.id })
    .from(reviewSnapshots)
    .innerJoin(pullRequests, eq(reviewSnapshots.pullRequestId, pullRequests.id))
    .where(
      and(
        eq(pullRequests.repositoryId, input.repositoryId),
        eq(pullRequests.number, input.pullRequestNumber),
      ),
    )
    .limit(1);
  return Boolean(snapshot);
}

/** Starts or joins the pull request's run without waiting for it to settle. */
function startPullRequestSyncNow(db: Database, input: PullRequestSyncRequest) {
  let recordedActiveId: string | undefined;
  // Reservation polling repeats once the run's start time has been cleared.
  let waitingChecked = false;
  return establishReservedWorkflow({
    reserve: () =>
      db.transaction(async (tx) => {
        await tx.execute(
          sql`select pg_advisory_xact_lock(hashtext(${`sync-workflow:${input.repositoryId}:${input.pullRequestNumber}`}))`,
        );
        const repository = await tx.query.repositories.findFirst({
          where: and(
            eq(repositories.id, input.repositoryId),
            eq(repositories.workspaceId, input.workspaceId),
          ),
        });
        if (!repository) throw new Error("Repository not found");
        /** Takes the advisory lock that guards starting and linking one run. */
        const lockWorkflowStart = (syncId: string) =>
          tx.execute(
            sql`select pg_advisory_xact_lock(hashtext(${workflowStartLockKey("sync_pull_request", syncId)}))`,
          );
        let active = await tx.query.syncRuns.findFirst({
          where: and(
            eq(syncRuns.repositoryId, input.repositoryId),
            eq(syncRuns.pullRequestNumber, input.pullRequestNumber),
            inArray(syncRuns.status, ["queued", "running"]),
          ),
          orderBy: [desc(syncRuns.createdAt)],
        });
        if (active) {
          // Linking a durable run takes the workflow-start lock before it
          // writes this row, so the reservation takes them in the same order.
          await lockWorkflowStart(active.id);
          await tx.execute(
            sql`select id from ${syncRuns} where id = ${active.id} for update`,
          );
          active = await tx.query.syncRuns.findFirst({
            where: and(
              eq(syncRuns.id, active.id),
              inArray(syncRuns.status, ["queued", "running"]),
            ),
          });
        }
        if (input.onlyWaiting && !waitingChecked) {
          assertWaitingRunDue(active, input.onlyWaiting);
          waitingChecked = true;
        }
        await takeFollowUpRequest(tx, input.followUpOf);
        if (active?.deferredUntil) {
          await tx
            .update(syncRuns)
            .set({ deferredUntil: null })
            .where(eq(syncRuns.id, active.id));
        }
        if (active) {
          // Record each caller once, even if reservation polling repeats.
          if (recordedActiveId !== active.id) {
            await tx
              .update(syncRuns)
              .set({
                requestVersion: sql`${syncRuns.requestVersion} + 1`,
                verifySources: sql`${syncRuns.verifySources} or ${input.verifySources ?? false}`,
                ...(input.reviewer ? { reviewerRequestedAt: new Date() } : {}),
                ...(input.followUpCount
                  ? {
                      followUpCount: sql`greatest(coalesce(${syncRuns.followUpCount}, 0), ${input.followUpCount})`,
                    }
                  : {}),
              })
              .where(eq(syncRuns.id, active.id));
            recordedActiveId = active.id;
          }
          return reserveWorkflowStart({
            lock: () => lockWorkflowStart(active.id),
            load: () =>
              tx.query.syncRuns.findFirst({
                where: eq(syncRuns.id, active.id),
              }),
            missingMessage: "Synchronization run not found",
            prepare: async (current) => {
              if (!input.queue) return;
              await tx
                .insert(syncQueueRequests)
                .values({
                  syncRunId: current.id,
                  userId: input.queue.userId,
                  source: input.queue.source,
                  explicit: input.queue.explicit,
                })
                .onConflictDoUpdate({
                  target: [
                    syncQueueRequests.syncRunId,
                    syncQueueRequests.userId,
                  ],
                  set: {
                    source: input.queue.source,
                    explicit: sql`${syncQueueRequests.explicit} or ${input.queue.explicit}`,
                  },
                });
            },
            linked: async (current, workflowRunId) => {
              const workflow = await tx.query.workflowRuns.findFirst({
                where: eq(workflowRuns.id, workflowRunId),
              });
              return workflow
                ? {
                    status: current.status,
                    syncId: current.id,
                    workflowRunId: workflow.providerRunId,
                  }
                : undefined;
            },
            claim: async (current, lease) => {
              await tx
                .update(syncRuns)
                .set({
                  workflowStartToken: lease.startToken,
                  workflowStartLeaseExpiresAt: lease.leaseExpiresAt,
                })
                .where(eq(syncRuns.id, current.id));
              return { status: current.status, syncId: current.id };
            },
          });
        }
        const lease = newWorkflowStartLease();
        const [sync] = await tx
          .insert(syncRuns)
          .values({
            workspaceId: input.workspaceId,
            repositoryId: input.repositoryId,
            pullRequestNumber: input.pullRequestNumber,
            verifySources: input.verifySources ?? false,
            reviewerRequestedAt: input.reviewer ? new Date() : null,
            followUpCount: input.followUpCount ?? null,
            workflowStartToken: lease.startToken,
            workflowStartLeaseExpiresAt: lease.leaseExpiresAt,
          })
          .returning();
        if (!sync) throw new Error("Could not create synchronization run");
        if (input.queue) {
          await tx.insert(syncQueueRequests).values({
            syncRunId: sync.id,
            userId: input.queue.userId,
            source: input.queue.source,
            explicit: input.queue.explicit,
          });
        }
        return {
          state: "claimed" as const,
          claim: { status: "queued" as const, syncId: sync.id },
          ...lease,
        };
      }),
    start: async (claim, startToken) =>
      (await start(syncPullRequestWorkflow, [claim.syncId, startToken])).runId,
    link: async (claim, startToken, providerRunId) =>
      Boolean(
        await ensureWorkflowRunLink(db, {
          kind: "sync_pull_request",
          targetId: claim.syncId,
          providerRunId,
          startToken,
        }),
      ),
    fail: async (claim, startToken, cause) => {
      const failed = await db
        .update(syncRuns)
        .set({
          status: "failed",
          error:
            cause instanceof Error ? cause.message : "Workflow start failed",
          completedAt: new Date(),
          workflowStartLeaseExpiresAt: null,
        })
        .where(
          and(
            eq(syncRuns.id, claim.syncId),
            eq(syncRuns.status, "queued"),
            eq(syncRuns.workflowStartToken, startToken),
          ),
        )
        .returning({ id: syncRuns.id });
      if (input.followUpOf?.taken) {
        // The ended run asks for its follow-up again, for a later pass.
        await db
          .update(syncRuns)
          .set({
            followUpRequestedAt: sql`greatest(${syncRuns.followUpRequestedAt}, ${input.followUpOf.requestedAt.toISOString()}::timestamptz)`,
          })
          .where(eq(syncRuns.id, input.followUpOf.syncId));
      }
      if (failed.length > 0) await settleQuietly(db, claim.syncId);
    },
    result: (claim, workflowRunId) => ({ ...claim, workflowRunId }),
  });
}

/**
 * Starts a waiting run once its start time has passed.
 *
 * Reports when to look again while the run is still waiting. A run no longer
 * waiting was started by a request that would not wait, or has ended.
 */
export async function startDeferredSyncIfDue(
  db: Database,
  input: { kind: DeferredSyncKind; runId: string; regardless?: boolean },
): Promise<{ syncId: string; started: boolean; wakeAt?: number }> {
  const now = new Date();
  if (input.kind === "sync_pull_request") {
    const run = await db.query.syncRuns.findFirst({
      where: eq(syncRuns.id, input.runId),
    });
    if (!run?.deferredUntil || run.status !== "queued") {
      return { syncId: input.runId, started: false };
    }
    if (!input.regardless && run.deferredUntil > now) {
      return {
        syncId: run.id,
        started: false,
        wakeAt: run.deferredUntil.getTime(),
      };
    }
    try {
      const started = await startPullRequestSyncNow(db, {
        workspaceId: run.workspaceId,
        repositoryId: run.repositoryId,
        pullRequestNumber: run.pullRequestNumber,
        onlyWaiting: {
          runId: run.id,
          dueBy: input.regardless ? undefined : now,
        },
      });
      return { syncId: started.syncId, started: true };
    } catch (cause) {
      return waitingRunNotStarted(run.id, cause);
    }
  }
  const run = await db.query.repositoryBranchSyncRuns.findFirst({
    where: eq(repositoryBranchSyncRuns.id, input.runId),
  });
  if (!run?.deferredUntil || run.status !== "queued") {
    return { syncId: input.runId, started: false };
  }
  if (!input.regardless && run.deferredUntil > now) {
    return {
      syncId: run.id,
      started: false,
      wakeAt: run.deferredUntil.getTime(),
    };
  }
  try {
    const started = await startRepositoryBranchSyncNow(db, {
      workspaceId: run.workspaceId,
      monitorId: run.monitorId,
      onlyWaiting: { runId: run.id, dueBy: input.regardless ? undefined : now },
    });
    return { syncId: started.syncId, started: true };
  } catch (cause) {
    return waitingRunNotStarted(run.id, cause);
  }
}

/**
 * Answers a timer whose waiting run was found, under its locks, started,
 * ended, or pushed back; any other failure is thrown for a retry.
 */
function waitingRunNotStarted(syncId: string, cause: unknown) {
  if (cause instanceof WaitingRunGoneError) {
    return { syncId, started: false };
  }
  if (cause instanceof WaitingRunPostponedError) {
    return { syncId, started: false, wakeAt: cause.wakeAt };
  }
  throw cause;
}

/**
 * Opens the one follow-up run that pushes during an ended run asked for.
 *
 * The follow-up waits for a full quiet period after the last of those pushes
 * and carries the automatic queue requests the ended run received, so the
 * reviewers' queues move to the head it reads. Calling it again for the same
 * run, however concurrently, opens nothing more. A merged or closed pull
 * request gets no follow-up. `immediate` starts it at once, for a check
 * someone asked for by hand.
 */
export async function startPullRequestSyncFollowUp(
  db: Database,
  syncId: string,
  options: { immediate?: boolean } = {},
) {
  const run = await db.query.syncRuns.findFirst({
    where: eq(syncRuns.id, syncId),
  });
  if (
    !run?.followUpRequestedAt ||
    run.status === "queued" ||
    run.status === "running"
  ) {
    return undefined;
  }
  const pullRequest = await db.query.pullRequests.findFirst({
    columns: { state: true },
    where: and(
      eq(pullRequests.repositoryId, run.repositoryId),
      eq(pullRequests.number, run.pullRequestNumber),
    ),
  });
  if (pullRequest?.state === "merged" || pullRequest?.state === "closed") {
    // Nobody reviews the head of an ended pull request.
    await clearFollowUpRequest(db, run.id, run.followUpRequestedAt);
    return undefined;
  }
  const requests = await db.query.syncQueueRequests.findMany({
    where: and(
      eq(syncQueueRequests.syncRunId, run.id),
      eq(syncQueueRequests.explicit, false),
    ),
  });
  const [first, ...rest] = requests;
  const followUpCount = (run.followUpCount ?? 0) + 1;
  // A reviewer's run reads the newer head at once, unless the reviewer
  // cancelled it or the pull request keeps moving faster than it can be
  // analyzed; then the follow-up waits like any automatic one.
  const reviewer =
    Boolean(run.reviewerRequestedAt) &&
    run.status !== "cancelled" &&
    followUpCount <= FOLLOW_UPS_AT_QUIET_PERIOD;
  let followUp: Awaited<ReturnType<typeof startPullRequestSync>>;
  try {
    followUp = await startPullRequestSync(db, {
      workspaceId: run.workspaceId,
      repositoryId: run.repositoryId,
      pullRequestNumber: run.pullRequestNumber,
      defer: !reviewer && !options.immediate,
      reviewer,
      followUpCount,
      requestedAt: run.followUpRequestedAt,
      followUpOf: { syncId: run.id, requestedAt: run.followUpRequestedAt },
      queue: first && {
        userId: first.userId,
        source: first.source,
        explicit: false,
      },
    });
  } catch (cause) {
    if (cause instanceof FollowUpAlreadyOpenedError) return undefined;
    throw cause;
  }
  if (rest.length > 0) {
    await db
      .insert(syncQueueRequests)
      .values(
        rest.map((request) => ({
          syncRunId: followUp.syncId,
          userId: request.userId,
          source: request.source,
          explicit: false,
        })),
      )
      .onConflictDoNothing({
        target: [syncQueueRequests.syncRunId, syncQueueRequests.userId],
      });
  }
  return followUp;
}

/** Clears a follow-up request unless a newer one replaced it meanwhile. */
async function clearFollowUpRequest(
  db: Database,
  syncId: string,
  requestedAt: Date,
) {
  await db
    .update(syncRuns)
    .set({ followUpRequestedAt: null })
    .where(
      and(
        eq(syncRuns.id, syncId),
        eq(syncRuns.followUpRequestedAt, requestedAt),
      ),
    );
}

/**
 * Opens the follow-ups that ended runs of a repository still ask for.
 *
 * Settling a run opens its follow-up, but a run can end where settling never
 * finishes: a worker lost mid-step, or a follow-up start that kept failing.
 * The request stays recorded on the run until a follow-up is open, so a later
 * pass opens it. Oldest first, a pass pages past requests that fail, so ones
 * that keep failing never hold back the rest. Reports how many it opened.
 */
export async function reopenPendingFollowUps(
  db: Database,
  scope: { repositoryId?: string; deadline?: number } = {},
) {
  let opened = 0;
  const attempted: string[] = [];
  while (
    opened < PENDING_FOLLOW_UPS_PER_PASS &&
    attempted.length < PENDING_FOLLOW_UPS_ATTEMPTED_PER_PASS
  ) {
    const page = await db
      .select({ id: syncRuns.id })
      .from(syncRuns)
      .where(
        and(
          scope.repositoryId
            ? eq(syncRuns.repositoryId, scope.repositoryId)
            : undefined,
          isNotNull(syncRuns.followUpRequestedAt),
          inArray(syncRuns.status, ["completed", "failed", "cancelled"]),
          attempted.length > 0 ? notInArray(syncRuns.id, attempted) : undefined,
        ),
      )
      .orderBy(asc(syncRuns.followUpRequestedAt), asc(syncRuns.id))
      .limit(PENDING_FOLLOW_UPS_PER_PASS);
    for (const run of page) {
      if (scope.deadline !== undefined && Date.now() >= scope.deadline) {
        return opened;
      }
      attempted.push(run.id);
      try {
        if (await startPullRequestSyncFollowUp(db, run.id)) opened += 1;
      } catch {
        // The request stays recorded for a later pass.
      }
      if (opened >= PENDING_FOLLOW_UPS_PER_PASS) break;
    }
    if (page.length < PENDING_FOLLOW_UPS_PER_PASS) break;
  }
  return opened;
}

/** How many follow-ups one pass opens at most. */
const PENDING_FOLLOW_UPS_PER_PASS = 10;
/** How many pending requests one pass tries at most, failures included. */
const PENDING_FOLLOW_UPS_ATTEMPTED_PER_PASS = 100;

/**
 * Settles a run that ended outside its workflow, keeping its ending's outcome
 * whatever settling does.
 *
 * Its follow-up is opened here; repository maintenance is left due rather
 * than run inside the request or job that ended it.
 */
export async function settleQuietly(db: Database, syncId: string) {
  try {
    const { settleEndedPullRequestSync } = await import("./sync-settlement");
    await settleEndedPullRequestSync(db, syncId, { maintain: "later" });
  } catch {
    // Intake reopens a follow-up the latest run still asks for, and the next
    // run to end maintains the repository.
  }
}

/**
 * Cancels the waiting runs of a pull request that was merged or closed.
 *
 * Nobody reviews the head of an ended pull request, so a run still waiting
 * for its pushes to settle reads nothing; its timer then finds it ended. A
 * run already started is left to finish.
 */
export async function cancelWaitingPullRequestSyncs(
  db: Database,
  input: { repositoryIds: string[]; pullRequestNumber: number },
) {
  if (input.repositoryIds.length === 0) return 0;
  const cancelled = await db
    .update(syncRuns)
    .set({
      status: "cancelled",
      completedAt: new Date(),
      deferredUntil: null,
      followUpRequestedAt: null,
    })
    .where(
      and(
        inArray(syncRuns.repositoryId, input.repositoryIds),
        eq(syncRuns.pullRequestNumber, input.pullRequestNumber),
        eq(syncRuns.status, "queued"),
        isNotNull(syncRuns.deferredUntil),
      ),
    )
    .returning({ id: syncRuns.id });
  return cancelled.length;
}

/** Starts one AI workflow exactly once and links its durable run to the job. */
export async function startAiJob(db: Database, jobId: string) {
  return establishReservedWorkflow({
    reserve: () =>
      db.transaction(async (tx) => {
        return reserveWorkflowStart({
          lock: () =>
            tx.execute(
              sql`select pg_advisory_xact_lock(hashtext(${workflowStartLockKey("ai_job", jobId)}))`,
            ),
          load: () =>
            tx.query.aiJobs.findFirst({
              where: eq(aiJobs.id, jobId),
            }),
          missingMessage: "AI job not found",
          linked: async (_job, workflowRunId) => {
            const existing = await tx.query.workflowRuns.findFirst({
              where: eq(workflowRuns.id, workflowRunId),
            });
            if (!existing) throw new Error("AI workflow link is invalid");
            return { jobId, workflowRunId: existing.providerRunId };
          },
          claim: async (job, lease) => {
            if (
              job.status !== "queued" &&
              job.status !== "waiting_for_provider"
            ) {
              throw new Error(`Cannot start an AI job in ${job.status} state`);
            }
            await tx
              .update(aiJobs)
              .set({
                // Keep the public state honest while the embedded worker has
                // not started this workflow. executeAiTurn moves the job to
                // running and then waiting_for_provider at the actual model
                // boundary.
                status: "queued",
                workflowStartToken: lease.startToken,
                workflowStartLeaseExpiresAt: lease.leaseExpiresAt,
              })
              .where(eq(aiJobs.id, job.id));
            return {
              jobId,
              isDeepReview: job.kind === "review" && job.unitVersionId === null,
            };
          },
        });
      }),
    start: async (claim, startToken) =>
      (
        await (claim.isDeepReview
          ? start(pullRequestReviewWorkflow, [claim.jobId, startToken])
          : start(aiJobWorkflow, [claim.jobId, startToken]))
      ).runId,
    link: async (claim, startToken, providerRunId) =>
      Boolean(
        await ensureWorkflowRunLink(db, {
          kind: "ai_job",
          targetId: claim.jobId,
          providerRunId,
          startToken,
        }),
      ),
    fail: async (claim, startToken, cause) => {
      const [owned] = await db
        .update(aiJobs)
        .set({
          status: "failed",
          completionReason: "provider_failure",
          error: cause instanceof Error ? cause.message : "AI provider failed",
          completedAt: new Date(),
          workflowStartLeaseExpiresAt: null,
        })
        .where(
          and(
            eq(aiJobs.id, claim.jobId),
            eq(aiJobs.status, "queued"),
            eq(aiJobs.workflowStartToken, startToken),
          ),
        )
        .returning({ id: aiJobs.id });
      if (owned) {
        const { failAiJob } = await import("~/server/ai/agent-loop");
        await failAiJob(db, claim.jobId, cause);
      }
    },
    result: (claim, workflowRunId) => ({
      jobId: claim.jobId,
      workflowRunId,
    }),
  });
}

/** Cancels a durable run and records the application terminal state. */
export async function cancelWorkflowRun(db: Database, providerRunId: string) {
  const workflow = await db.query.workflowRuns.findFirst({
    where: eq(workflowRuns.providerRunId, providerRunId),
  });
  if (!workflow) throw new Error("Workflow run not found");
  await getRun(providerRunId).cancel();
  await db
    .update(workflowRuns)
    .set({ status: "cancelled", completedAt: new Date() })
    .where(eq(workflowRuns.id, workflow.id));
}
