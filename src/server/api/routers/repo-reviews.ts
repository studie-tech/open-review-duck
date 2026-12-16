import { randomUUID } from "node:crypto";
import { TRPCError } from "@trpc/server";
import { and, desc, eq, getTableName, inArray, isNull, sql } from "drizzle-orm";
import {
  aiJobs,
  aiReviewItems,
  providerConnections,
  pullRequests,
  repositories,
  repositoryBranchMonitors,
  repositoryBranchSyncRuns,
  repositoryReviewRules,
  reviewSnapshots,
} from "@/drizzle/schema";
import { managedAiPlanTier, managedAiPlanUsage } from "~/server/ai/plan";
import { createAiJob, scheduleAiJob } from "~/server/ai/service";
import { mapAiStartError } from "~/server/ai/start-errors";
import type { db as database } from "~/server/db";
import { isLocalDeployment } from "~/server/deployment";
import { providerConnectionErrorMessage } from "~/server/providers/connection-error";
import { providerForConnection } from "~/server/providers/credentials";
import type { ProviderName, RepositoryBranch } from "~/server/providers/types";
import {
  REPOSITORY_RECONCILE_INTERVAL_MS,
  reconcileRepositoryBranchMonitors,
} from "~/server/repo-reviews/reconcile";
import {
  type RepositoryReviewRuleSnapshot,
  repositoryRuleDigest,
} from "~/server/repo-reviews/rules";
import { estimateRepositoryReviewRun } from "~/server/repo-reviews/run-estimate";
import { splitStoppedCoverage } from "~/server/repo-reviews/stopped-coverage";
import { deepReviewRunPayload } from "~/server/review/deep/payload";
import { DEEP_REVIEW_SURVEY_ITEM_PATH } from "~/server/review/deep/survey";
import {
  snapshotFileCounts,
  snapshotReviewProgress,
} from "~/server/review/progress";
import { enforceRateLimit } from "~/server/security/rate-limit";
import { repositoryBranchExternalId } from "~/server/sync/publication-lock";
import { startRepositoryBranchSync } from "~/server/workflows/service";
import { ensurePersonalWorkspace } from "~/server/workspaces/service";
import {
  addMonitorSchema,
  addRuleSchema,
  archiveRuleSchema,
  listBranchesSchema,
  monitorIdSchema,
  reportIdSchema,
  ruleScopeSchema,
  startRunSchema,
  updateRuleSchema,
} from "~/validators/repo-reviews";
import { createTRPCRouter, protectedProcedure } from "../trpc";

type Database = typeof database;

/** Authorizes a repository monitor and loads its provider scope. */
async function monitorScope(db: Database, userId: string, monitorId: string) {
  const workspace = await ensurePersonalWorkspace(db, userId);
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
    .where(
      and(
        eq(repositoryBranchMonitors.id, monitorId),
        eq(repositoryBranchMonitors.workspaceId, workspace.id),
      ),
    )
    .limit(1);
  if (!scope) throw new TRPCError({ code: "NOT_FOUND" });
  return { ...scope, workspace };
}

/** Converts a provider failure into bounded public API guidance. */
function publicProviderError(provider: ProviderName, cause: unknown) {
  return new TRPCError({
    code: "BAD_GATEWAY",
    message: providerConnectionErrorMessage(provider, cause),
    cause,
  });
}

/** Loads the newest review snapshot behind each repository monitor. */
function latestMonitorSnapshots(db: Database, pullRequestIds: string[]) {
  return db
    .selectDistinctOn([reviewSnapshots.pullRequestId], {
      id: reviewSnapshots.id,
      pullRequestId: reviewSnapshots.pullRequestId,
      version: reviewSnapshots.version,
      headSha: reviewSnapshots.headSha,
      createdAt: reviewSnapshots.createdAt,
    })
    .from(reviewSnapshots)
    .where(inArray(reviewSnapshots.pullRequestId, pullRequestIds))
    .orderBy(reviewSnapshots.pullRequestId, desc(reviewSnapshots.version));
}

/** Loads the in-flight branch sync run for each repository monitor. */
function activeMonitorSyncs(db: Database, monitorIds: string[]) {
  return db
    .selectDistinctOn([repositoryBranchSyncRuns.monitorId], {
      id: repositoryBranchSyncRuns.id,
      monitorId: repositoryBranchSyncRuns.monitorId,
      status: repositoryBranchSyncRuns.status,
      progress: repositoryBranchSyncRuns.progress,
      error: repositoryBranchSyncRuns.error,
    })
    .from(repositoryBranchSyncRuns)
    .where(
      and(
        inArray(repositoryBranchSyncRuns.monitorId, monitorIds),
        inArray(repositoryBranchSyncRuns.status, ["queued", "running"]),
        // A run waiting for the branch to settle is not checking anything
        // yet, and checking the branch by hand starts it at once.
        isNull(repositoryBranchSyncRuns.deferredUntil),
      ),
    )
    .orderBy(
      repositoryBranchSyncRuns.monitorId,
      desc(repositoryBranchSyncRuns.createdAt),
    );
}

/** Loads the newest code and compliance run of each monitor snapshot. */
async function latestMonitorRuns(
  db: Database,
  userId: string,
  pullRequestIds: string[],
  snapshotIds: string[],
) {
  if (snapshotIds.length === 0) return [];
  return await db
    .selectDistinctOn([aiJobs.pullRequestId, aiJobs.reviewPurpose], {
      id: aiJobs.id,
      pullRequestId: aiJobs.pullRequestId,
      status: aiJobs.status,
      progress: aiJobs.progress,
      reviewPurpose: aiJobs.reviewPurpose,
      createdAt: aiJobs.createdAt,
      completedAt: aiJobs.completedAt,
    })
    .from(aiJobs)
    .where(
      and(
        inArray(aiJobs.pullRequestId, pullRequestIds),
        inArray(aiJobs.snapshotId, snapshotIds),
        eq(aiJobs.userId, userId),
        eq(aiJobs.kind, "review"),
        eq(aiJobs.reviewScope, "repository_snapshot"),
        isNull(aiJobs.parentJobId),
        inArray(aiJobs.reviewPurpose, ["code", "compliance"]),
      ),
    )
    .orderBy(
      aiJobs.pullRequestId,
      aiJobs.reviewPurpose,
      desc(aiJobs.createdAt),
    );
}

/** Projects an in-flight sync run onto the shape the cockpit renders. */
function syncProgressView(
  run: Awaited<ReturnType<typeof activeMonitorSyncs>>[number] | undefined,
) {
  return run
    ? {
        id: run.id,
        status: run.status,
        progress: run.progress,
        error: run.error,
      }
    : null;
}

/** Loads the newest snapshot of a monitor, refusing before the first sync. */
async function latestMonitorSnapshot(db: Database, pullRequestId: string) {
  const snapshot = await db.query.reviewSnapshots.findFirst({
    where: eq(reviewSnapshots.pullRequestId, pullRequestId),
    orderBy: [desc(reviewSnapshots.version)],
  });
  if (!snapshot) {
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message: "Wait for the repository's first synchronization to finish.",
    });
  }
  return snapshot;
}

/**
 * Loads the enabled rules a run of this purpose applies, refusing a compliance
 * check that would have none.
 */
async function runRules(
  db: Database,
  monitorId: string,
  purpose: "code" | "compliance",
): Promise<RepositoryReviewRuleSnapshot[]> {
  if (purpose !== "compliance") return [];
  const rows = await db.query.repositoryReviewRules.findMany({
    columns: {
      id: true,
      version: true,
      title: true,
      instruction: true,
      pathGlob: true,
      scope: true,
      severity: true,
    },
    where: and(
      eq(repositoryReviewRules.monitorId, monitorId),
      eq(repositoryReviewRules.enabled, true),
      isNull(repositoryReviewRules.archivedAt),
    ),
  });
  if (rows.length === 0) {
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message: "Add and enable at least one compliance rule first.",
    });
  }
  return rows.map((row) => ({
    ...row,
    scope: ruleScopeSchema.parse(row.scope),
  }));
}

/** Keys the newest run of one monitor snapshot by pull request and purpose. */
function runsByPullRequestAndPurpose(
  runs: Awaited<ReturnType<typeof latestMonitorRuns>>,
) {
  return new Map(
    runs.map((run) => [`${run.pullRequestId}:${run.reviewPurpose}`, run]),
  );
}

/** Repository-monitor cockpit, rule management, and repository-scoped runs. */
export const repoReviewsRouter = createTRPCRouter({
  list: protectedProcedure.query(async ({ ctx }) => {
    const workspace = await ensurePersonalWorkspace(ctx.db, ctx.auth.userId);
    const rows = await ctx.db
      .select({
        id: repositoryBranchMonitors.id,
        branch: repositoryBranchMonitors.branch,
        currentHeadSha: repositoryBranchMonitors.currentHeadSha,
        lastCheckedAt: repositoryBranchMonitors.lastCheckedAt,
        lastSyncedAt: repositoryBranchMonitors.lastSyncedAt,
        lastError: repositoryBranchMonitors.lastError,
        createdAt: repositoryBranchMonitors.createdAt,
        pullRequestId: repositoryBranchMonitors.pullRequestId,
        repositoryId: repositories.id,
        repositoryOwner: repositories.owner,
        repositoryName: repositories.name,
        repositoryWebUrl: repositories.webUrl,
        provider: providerConnections.provider,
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
      .where(eq(repositoryBranchMonitors.workspaceId, workspace.id))
      .orderBy(desc(repositoryBranchMonitors.updatedAt));
    if (rows.length === 0) return [];

    const pullRequestIds = rows.map(({ pullRequestId }) => pullRequestId);
    const monitorIds = rows.map(({ id }) => id);
    const snapshots = await latestMonitorSnapshots(ctx.db, pullRequestIds);
    const snapshotIds = snapshots.map(({ id }) => id);
    const [progressBySnapshot, filesBySnapshot, activeSyncs, jobs] =
      await Promise.all([
        snapshotReviewProgress(ctx.db, ctx.auth.userId, snapshotIds),
        snapshotFileCounts(ctx.db, snapshotIds),
        activeMonitorSyncs(ctx.db, monitorIds),
        latestMonitorRuns(ctx.db, ctx.auth.userId, pullRequestIds, snapshotIds),
      ]);
    const snapshotByPullRequest = new Map(
      snapshots.map((snapshot) => [snapshot.pullRequestId, snapshot]),
    );
    const activeSyncByMonitor = new Map(
      activeSyncs.map((run) => [run.monitorId, run]),
    );
    const jobsByPullRequestAndPurpose = runsByPullRequestAndPurpose(jobs);

    return rows.map((row) => {
      const snapshot = snapshotByPullRequest.get(row.pullRequestId);
      const progress = snapshot
        ? progressBySnapshot.get(snapshot.id)
        : undefined;
      const files = snapshot ? (filesBySnapshot.get(snapshot.id) ?? 0) : 0;
      const total = progress?.total ?? 0;
      const signed = progress?.signed ?? 0;
      const reviewableFiles = progress?.reviewableFiles ?? 0;
      const activeSync = activeSyncByMonitor.get(row.id);
      return {
        ...row,
        snapshot: snapshot
          ? {
              id: snapshot.id,
              version: snapshot.version,
              headSha: snapshot.headSha,
              createdAt: snapshot.createdAt,
            }
          : null,
        progress: {
          total,
          signed,
          unseen: total - signed,
          changed: progress?.changed ?? 0,
        },
        coverage: {
          files,
          reviewableFiles,
          nonReviewableFiles: files - reviewableFiles,
        },
        activeSync: syncProgressView(activeSync),
        latestCodeRun:
          jobsByPullRequestAndPurpose.get(`${row.pullRequestId}:code`) ?? null,
        latestComplianceRun:
          jobsByPullRequestAndPurpose.get(`${row.pullRequestId}:compliance`) ??
          null,
      };
    });
  }),

  runProgress: protectedProcedure.query(async ({ ctx }) => {
    const workspace = await ensurePersonalWorkspace(ctx.db, ctx.auth.userId);
    const monitors = await ctx.db
      .select({
        id: repositoryBranchMonitors.id,
        pullRequestId: repositoryBranchMonitors.pullRequestId,
      })
      .from(repositoryBranchMonitors)
      .where(eq(repositoryBranchMonitors.workspaceId, workspace.id));
    if (monitors.length === 0) return [];

    const pullRequestIds = monitors.map(({ pullRequestId }) => pullRequestId);
    const snapshots = await latestMonitorSnapshots(ctx.db, pullRequestIds);
    const [activeSyncs, jobs] = await Promise.all([
      activeMonitorSyncs(
        ctx.db,
        monitors.map(({ id }) => id),
      ),
      latestMonitorRuns(
        ctx.db,
        ctx.auth.userId,
        pullRequestIds,
        snapshots.map(({ id }) => id),
      ),
    ]);
    const snapshotByPullRequest = new Map(
      snapshots.map((snapshot) => [snapshot.pullRequestId, snapshot]),
    );
    const activeSyncByMonitor = new Map(
      activeSyncs.map((run) => [run.monitorId, run]),
    );
    const jobsByPullRequestAndPurpose = runsByPullRequestAndPurpose(jobs);

    return monitors.map((monitor) => ({
      monitorId: monitor.id,
      snapshotId: snapshotByPullRequest.get(monitor.pullRequestId)?.id ?? null,
      activeSync: syncProgressView(activeSyncByMonitor.get(monitor.id)),
      latestCodeRun:
        jobsByPullRequestAndPurpose.get(`${monitor.pullRequestId}:code`) ??
        null,
      latestComplianceRun:
        jobsByPullRequestAndPurpose.get(
          `${monitor.pullRequestId}:compliance`,
        ) ?? null,
    }));
  }),

  get: protectedProcedure
    .input(monitorIdSchema)
    .query(async ({ ctx, input }) => {
      const workspace = await ensurePersonalWorkspace(ctx.db, ctx.auth.userId);
      const [monitor] = await ctx.db
        .select({
          id: repositoryBranchMonitors.id,
          branch: repositoryBranchMonitors.branch,
          pullRequestId: repositoryBranchMonitors.pullRequestId,
          repositoryOwner: repositories.owner,
          repositoryName: repositories.name,
        })
        .from(repositoryBranchMonitors)
        .innerJoin(
          repositories,
          eq(repositoryBranchMonitors.repositoryId, repositories.id),
        )
        .where(
          and(
            eq(repositoryBranchMonitors.id, input.monitorId),
            eq(repositoryBranchMonitors.workspaceId, workspace.id),
          ),
        )
        .limit(1);
      if (!monitor) throw new TRPCError({ code: "NOT_FOUND" });
      return monitor;
    }),

  listBranches: protectedProcedure
    .input(listBranchesSchema)
    .query(async ({ ctx, input }) => {
      const workspace = await ensurePersonalWorkspace(ctx.db, ctx.auth.userId);
      const [scope] = await ctx.db
        .select({ repository: repositories, connection: providerConnections })
        .from(repositories)
        .innerJoin(
          providerConnections,
          eq(repositories.connectionId, providerConnections.id),
        )
        .where(
          and(
            eq(repositories.id, input.repositoryId),
            eq(repositories.workspaceId, workspace.id),
          ),
        )
        .limit(1);
      if (!scope) throw new TRPCError({ code: "NOT_FOUND" });
      await enforceRateLimit(
        ctx.db,
        `repository-branches-list:${workspace.id}:${ctx.auth.userId}`,
        60,
        10 * 60_000,
      );
      try {
        const branches = await (
          await providerForConnection(ctx.db, scope.connection)
        ).listBranches(scope.repository.externalId);
        return branches.sort((left, right) => {
          if (left.isDefault !== right.isDefault)
            return left.isDefault ? -1 : 1;
          return left.name.localeCompare(right.name);
        });
      } catch (cause) {
        throw publicProviderError(scope.connection.provider, cause);
      }
    }),

  add: protectedProcedure
    .input(addMonitorSchema)
    .mutation(async ({ ctx, input }) => {
      const workspace = await ensurePersonalWorkspace(ctx.db, ctx.auth.userId);
      await enforceRateLimit(
        ctx.db,
        `repository-monitor-add:${workspace.id}:${ctx.auth.userId}`,
        20,
        10 * 60_000,
      );
      const [scope] = await ctx.db
        .select({ repository: repositories, connection: providerConnections })
        .from(repositories)
        .innerJoin(
          providerConnections,
          eq(repositories.connectionId, providerConnections.id),
        )
        .where(
          and(
            eq(repositories.id, input.repositoryId),
            eq(repositories.workspaceId, workspace.id),
          ),
        )
        .limit(1);
      if (!scope) throw new TRPCError({ code: "NOT_FOUND" });
      let branch: RepositoryBranch;
      try {
        branch = await (
          await providerForConnection(ctx.db, scope.connection)
        ).getBranch(scope.repository.externalId, input.branch);
      } catch (cause) {
        throw publicProviderError(scope.connection.provider, cause);
      }
      const monitorId = randomUUID();
      const pullRequestId = randomUUID();
      const monitor = await ctx.db.transaction(async (tx) => {
        await tx.execute(
          sql`select pg_advisory_xact_lock(hashtext(${`repository-monitor:${input.repositoryId}:${branch.name}`}))`,
        );
        const existing = await tx.query.repositoryBranchMonitors.findFirst({
          where: and(
            eq(repositoryBranchMonitors.repositoryId, input.repositoryId),
            eq(repositoryBranchMonitors.branch, branch.name),
          ),
        });
        if (existing) {
          throw new TRPCError({
            code: "CONFLICT",
            message: "That repository branch is already monitored.",
          });
        }
        await tx.insert(pullRequests).values({
          id: pullRequestId,
          repositoryId: scope.repository.id,
          externalId: repositoryBranchExternalId(monitorId),
          number: 0,
          title: `${scope.repository.owner}/${scope.repository.name} · ${branch.name}`,
          description: `Monitored repository branch ${branch.name}`,
          authorLogin: "Repository branch",
          sourceBranch: branch.name,
          targetBranch: branch.name,
          headSha: branch.sha,
          baseSha: branch.sha,
          state: "open",
          webUrl: branch.webUrl,
        });
        const [created] = await tx
          .insert(repositoryBranchMonitors)
          .values({
            id: monitorId,
            workspaceId: workspace.id,
            repositoryId: scope.repository.id,
            pullRequestId,
            branch: branch.name,
            createdBy: ctx.auth.userId,
          })
          .returning();
        if (!created) throw new Error("Could not create repository monitor");
        return created;
      });
      try {
        const sync = await startRepositoryBranchSync(ctx.db, {
          workspaceId: workspace.id,
          monitorId: monitor.id,
          force: true,
        });
        return { monitor, sync };
      } catch (cause) {
        const persistedSync =
          await ctx.db.query.repositoryBranchSyncRuns.findFirst({
            where: eq(repositoryBranchSyncRuns.monitorId, monitor.id),
            orderBy: [desc(repositoryBranchSyncRuns.createdAt)],
          });
        return {
          monitor,
          sync: {
            status: persistedSync?.status ?? ("failed" as const),
            syncId: persistedSync?.id ?? null,
            workflowRunId: persistedSync?.workflowRunId ?? null,
            error:
              persistedSync?.error ??
              (cause instanceof Error
                ? cause.message.slice(0, 300)
                : "Initial repository synchronization could not start"),
          },
        };
      }
    }),

  sync: protectedProcedure
    .input(monitorIdSchema)
    .mutation(async ({ ctx, input }) => {
      const scope = await monitorScope(
        ctx.db,
        ctx.auth.userId,
        input.monitorId,
      );
      await enforceRateLimit(
        ctx.db,
        `repository-monitor-sync:${scope.workspace.id}:${ctx.auth.userId}`,
        30,
        10 * 60_000,
      );
      // A manual check is the same check the schedule runs: an unchanged head
      // at the current analysis version keeps its snapshot, because the same
      // source must never be re-read as a new revision.
      return startRepositoryBranchSync(ctx.db, {
        workspaceId: scope.workspace.id,
        monitorId: input.monitorId,
      });
    }),

  reconcile: protectedProcedure.mutation(async ({ ctx }) => {
    const workspace = await ensurePersonalWorkspace(ctx.db, ctx.auth.userId);
    await enforceRateLimit(
      ctx.db,
      `repository-monitor-reconcile:${workspace.id}:${ctx.auth.userId}`,
      30,
      10 * 60_000,
    );
    return reconcileRepositoryBranchMonitors(ctx.db, {
      workspaceId: workspace.id,
      staleBefore: new Date(Date.now() - REPOSITORY_RECONCILE_INTERVAL_MS),
      limit: 100,
    });
  }),

  remove: protectedProcedure
    .input(monitorIdSchema)
    .mutation(async ({ ctx, input }) => {
      const scope = await monitorScope(
        ctx.db,
        ctx.auth.userId,
        input.monitorId,
      );
      // The review subject owns this monitor; deleting it intentionally
      // cascades through snapshots/jobs and then monitor rules/sync runs.
      await ctx.db
        .delete(pullRequests)
        .where(eq(pullRequests.id, scope.monitor.pullRequestId));
      return { removed: true };
    }),

  rules: protectedProcedure
    .input(monitorIdSchema)
    .query(async ({ ctx, input }) => {
      await monitorScope(ctx.db, ctx.auth.userId, input.monitorId);
      return ctx.db.query.repositoryReviewRules.findMany({
        where: and(
          eq(repositoryReviewRules.monitorId, input.monitorId),
          isNull(repositoryReviewRules.archivedAt),
        ),
        orderBy: [desc(repositoryReviewRules.updatedAt)],
      });
    }),

  addRule: protectedProcedure
    .input(addRuleSchema)
    .mutation(async ({ ctx, input }) => {
      const scope = await monitorScope(
        ctx.db,
        ctx.auth.userId,
        input.monitorId,
      );
      const [rule] = await ctx.db
        .insert(repositoryReviewRules)
        .values({
          workspaceId: scope.workspace.id,
          monitorId: input.monitorId,
          title: input.title,
          instruction: input.instruction,
          pathGlob: input.pathGlob,
          scope: input.scope,
          severity: input.severity,
          createdBy: ctx.auth.userId,
        })
        .returning();
      if (!rule) throw new Error("Could not create repository rule");
      return rule;
    }),

  updateRule: protectedProcedure
    .input(updateRuleSchema)
    .mutation(async ({ ctx, input }) => {
      await monitorScope(ctx.db, ctx.auth.userId, input.monitorId);
      const [updated] = await ctx.db
        .update(repositoryReviewRules)
        .set({
          title: input.title,
          instruction: input.instruction,
          pathGlob: input.pathGlob,
          scope: input.scope,
          severity: input.severity,
          enabled: input.enabled,
          version: sql`${repositoryReviewRules.version} + 1`,
        })
        .where(
          and(
            eq(repositoryReviewRules.id, input.ruleId),
            eq(repositoryReviewRules.monitorId, input.monitorId),
            isNull(repositoryReviewRules.archivedAt),
          ),
        )
        .returning();
      if (!updated) throw new TRPCError({ code: "NOT_FOUND" });
      return updated;
    }),

  archiveRule: protectedProcedure
    .input(archiveRuleSchema)
    .mutation(async ({ ctx, input }) => {
      await monitorScope(ctx.db, ctx.auth.userId, input.monitorId);
      const [archived] = await ctx.db
        .update(repositoryReviewRules)
        .set({ archivedAt: new Date(), enabled: false })
        .where(
          and(
            eq(repositoryReviewRules.id, input.ruleId),
            eq(repositoryReviewRules.monitorId, input.monitorId),
            isNull(repositoryReviewRules.archivedAt),
          ),
        )
        .returning({ id: repositoryReviewRules.id });
      if (!archived) throw new TRPCError({ code: "NOT_FOUND" });
      return archived;
    }),

  startRun: protectedProcedure
    .input(startRunSchema)
    .mutation(async ({ ctx, input }) => {
      const scope = await monitorScope(
        ctx.db,
        ctx.auth.userId,
        input.monitorId,
      );
      await enforceRateLimit(
        ctx.db,
        `repository-review-start:${scope.workspace.id}:${ctx.auth.userId}`,
        10,
        10 * 60_000,
      );
      await latestMonitorSnapshot(ctx.db, scope.monitor.pullRequestId);
      const rules = await runRules(ctx.db, input.monitorId, input.purpose);
      try {
        const planTier = managedAiPlanTier((feature) =>
          ctx.auth.has({ feature }),
        );
        const job = await createAiJob(ctx.db, {
          pullRequestId: scope.monitor.pullRequestId,
          kind: "review",
          userId: ctx.auth.userId,
          subscribed: planTier !== "free",
          planTier,
          reviewScope: "repository_snapshot",
          reviewPurpose: input.purpose,
          ruleConfigDigest:
            input.purpose === "compliance"
              ? repositoryRuleDigest(rules)
              : undefined,
          reviewRules: input.purpose === "compliance" ? rules : undefined,
        });
        const run = await scheduleAiJob(ctx.db, job.id);
        return { job, run };
      } catch (cause) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: mapAiStartError(
            cause,
            "Could not start the repository review. Try again.",
            ["Workspace monthly AI budget is exhausted"],
          ),
          cause,
        });
      }
    }),

  runEstimate: protectedProcedure
    .input(startRunSchema)
    .query(async ({ ctx, input }) => {
      const scope = await monitorScope(
        ctx.db,
        ctx.auth.userId,
        input.monitorId,
      );
      const [snapshot, rules] = await Promise.all([
        latestMonitorSnapshot(ctx.db, scope.monitor.pullRequestId),
        runRules(ctx.db, input.monitorId, input.purpose),
      ]);
      const planUsage = isLocalDeployment()
        ? null
        : await managedAiPlanUsage(ctx.db, {
            userId: ctx.auth.userId,
            tier: managedAiPlanTier((feature) => ctx.auth.has({ feature })),
          });
      const estimate = await estimateRepositoryReviewRun(ctx.db, {
        workspaceId: scope.workspace.id,
        snapshotId: snapshot.id,
        reviewPurpose: input.purpose,
        reviewRules: rules,
        remainingTokens: planUsage?.remainingTokens ?? null,
      });
      return {
        ...estimate,
        ruleCount: rules.length,
        planUsage: planUsage
          ? {
              usedTokens: planUsage.usedTokens,
              runningTokens: planUsage.runningTokens,
              limitTokens: planUsage.limitTokens,
              remainingTokens: planUsage.remainingTokens,
              resetsAt: planUsage.resetsAt,
            }
          : null,
      };
    }),

  history: protectedProcedure
    .input(monitorIdSchema)
    .query(async ({ ctx, input }) => {
      const scope = await monitorScope(
        ctx.db,
        ctx.auth.userId,
        input.monitorId,
      );
      const run = sql.raw(`"${getTableName(aiJobs)}"`);
      const items = sql.raw(`"${getTableName(aiReviewItems)}"`);
      const rows = await ctx.db
        .select({
          id: aiJobs.id,
          status: aiJobs.status,
          progress: aiJobs.progress,
          reviewPurpose: aiJobs.reviewPurpose,
          ruleConfigDigest: aiJobs.ruleConfigDigest,
          createdAt: aiJobs.createdAt,
          completedAt: aiJobs.completedAt,
          error: aiJobs.error,
          // Files are counted without the cross-file survey, which has an
          // item of its own but is not a file the launch estimate counted.
          // The parent holds the run's tokens only once it settles; until
          // then they sit on its children, so a live run reads them there.
          tokensUsed: sql<string>`greatest(
            ${run}."inputTokens" + ${run}."outputTokens",
            coalesce((
              select sum(run_child."inputTokens" + run_child."outputTokens")
              from ${run} as run_child
              where run_child."parentJobId" = ${run}."id"
            ), 0)
          )`,
          filesReviewed: sql<string>`(
            select count(*) from ${items}
            where ${items}."parentJobId" = ${run}."id"
              and ${items}."childJobId" is not null
              and ${items}."path" <> ${DEEP_REVIEW_SURVEY_ITEM_PATH}
              and ${items}."state" in ('completed', 'reused')
          )`,
          filesPlanned: sql<string>`(
            select count(*) from ${items}
            where ${items}."parentJobId" = ${run}."id"
              and ${items}."childJobId" is not null
              and ${items}."path" <> ${DEEP_REVIEW_SURVEY_ITEM_PATH}
          )`,
          // A stop is recorded before the run's files are closed and its
          // tokens settled; until both have happened the stop can be repeated,
          // and the status alone cannot tell the two moments apart.
          stopPending: sql<boolean>`(${run}."status" = 'cancelled' and ${run}."quotaSettledAt" is null)`,
        })
        .from(aiJobs)
        .where(
          and(
            eq(aiJobs.pullRequestId, scope.monitor.pullRequestId),
            eq(aiJobs.userId, ctx.auth.userId),
            eq(aiJobs.kind, "review"),
            eq(aiJobs.reviewScope, "repository_snapshot"),
            isNull(aiJobs.parentJobId),
          ),
        )
        .orderBy(desc(aiJobs.createdAt))
        .limit(30);
      return rows.map((row) => ({
        ...row,
        tokensUsed: Number(row.tokensUsed),
        filesReviewed: Number(row.filesReviewed),
        filesPlanned: Number(row.filesPlanned),
      }));
    }),

  deleteReport: protectedProcedure
    .input(reportIdSchema)
    .mutation(async ({ ctx, input }) => {
      const scope = await monitorScope(
        ctx.db,
        ctx.auth.userId,
        input.monitorId,
      );
      const [deleted] = await ctx.db
        .delete(aiJobs)
        .where(
          and(
            eq(aiJobs.id, input.jobId),
            eq(aiJobs.pullRequestId, scope.monitor.pullRequestId),
            eq(aiJobs.userId, ctx.auth.userId),
            eq(aiJobs.kind, "review"),
            eq(aiJobs.reviewScope, "repository_snapshot"),
            isNull(aiJobs.parentJobId),
            inArray(aiJobs.status, ["completed", "failed", "cancelled"]),
          ),
        )
        .returning({ id: aiJobs.id });
      if (!deleted) {
        throw new TRPCError({
          code: "NOT_FOUND",
          message: "That finished repository report no longer exists.",
        });
      }
      // Child agents, coverage items, transcripts, and findings are owned by
      // the parent job and cascade with it.
      return { deletedId: deleted.id };
    }),

  findings: protectedProcedure
    .input(reportIdSchema)
    .query(async ({ ctx, input }) => {
      const scope = await monitorScope(
        ctx.db,
        ctx.auth.userId,
        input.monitorId,
      );
      const job = await ctx.db.query.aiJobs.findFirst({
        where: and(
          eq(aiJobs.id, input.jobId),
          eq(aiJobs.pullRequestId, scope.monitor.pullRequestId),
          eq(aiJobs.userId, ctx.auth.userId),
          eq(aiJobs.kind, "review"),
          eq(aiJobs.reviewScope, "repository_snapshot"),
          isNull(aiJobs.parentJobId),
        ),
      });
      if (!job) throw new TRPCError({ code: "NOT_FOUND" });
      const [payload, starts] = await Promise.all([
        deepReviewRunPayload(ctx.db, job),
        ctx.db
          .select({ itemId: aiReviewItems.id, startedAt: aiJobs.startedAt })
          .from(aiReviewItems)
          .leftJoin(aiJobs, eq(aiJobs.id, aiReviewItems.childJobId))
          .where(eq(aiReviewItems.parentJobId, job.id)),
      ]);
      return splitStoppedCoverage(
        payload,
        new Set(
          starts.flatMap(({ itemId, startedAt }) =>
            startedAt ? [itemId] : [],
          ),
        ),
      );
    }),
});
