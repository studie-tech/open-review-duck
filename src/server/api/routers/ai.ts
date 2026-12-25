import { randomUUID } from "node:crypto";
import { TRPCError } from "@trpc/server";
import {
  and,
  desc,
  eq,
  inArray,
  isNotNull,
  isNull,
  ne,
  notInArray,
  sql,
} from "drizzle-orm";
import { z } from "zod";
import {
  aiJobs,
  aiPreferences,
  localAiConfigurations,
  reviewSnapshots,
  users,
  workflowRuns,
  workspaceMembers,
} from "@/drizzle/schema";
import { env } from "~/env";
import { aiProviderRequiresApiKey } from "~/lib/ai-provider-presets";
import {
  readLocalAiSecret,
  resolveLocalAiCredentials,
} from "~/server/ai/local-configuration";
import {
  managedAiPlanTier,
  managedAiPlanUsage,
  managedSaasModel,
} from "~/server/ai/plan";
import {
  listAiPrompts,
  restoreAiPrompt,
  saveAiPrompt,
} from "~/server/ai/prompt-store";
import { checkProviderConnection } from "~/server/ai/provider-check";
import { providerTestFailureMessage } from "~/server/ai/provider-test-errors";
import { withAiQuestionConversationIds } from "~/server/ai/question-threads";
import {
  CURRENT_AI_AGENT_VERSION,
  createAiJob,
  deepReviewAvailable,
  scheduleAiJob,
  settleAiJobQuota,
} from "~/server/ai/service";
import { mapAiStartError } from "~/server/ai/start-errors";
import { isLocalDeployment } from "~/server/deployment";
import { cancelDeepReviewTree } from "~/server/review/deep/cancel";
import { deepReviewRunPayload } from "~/server/review/deep/payload";
import {
  aiJobsAboutNoUnit,
  aiJobsAboutUnit,
} from "~/server/review/snapshot-units";
import { visibleReviews } from "~/server/review/visible-reviews";
import { enforceRateLimit } from "~/server/security/rate-limit";
import {
  assertSafeRemoteUrl,
  safeRemoteFetch,
} from "~/server/security/remote-url";
import { sealVaultSecret } from "~/server/security/vault";
import { cancelWorkflowRun } from "~/server/workflows/service";
import { requireCurrentWorkspaceAdministrator } from "~/server/workspaces/access";
import { ensureCurrentWorkspace } from "~/server/workspaces/service";
import {
  aiJobLookupSchema,
  deleteAiQuestionThreadSchema,
  restoreAiPromptSchema,
  saveAiConfigurationSchema,
  saveAiPreferencesSchema,
  saveAiPromptSchema,
  startAiJobSchema,
  testAiConfigurationSchema,
} from "~/validators/ai";
import { createTRPCRouter, protectedProcedure } from "../trpc";

const terminalStatuses = ["completed", "failed", "cancelled"] as const;

/** Projects a stored preference without returning any encrypted credentials. */
function publicConfiguration(managedModel: string) {
  return {
    provider: "openrouter",
    model: managedModel,
    baseUrl: null,
    useManagedModels: true,
    hasApiKey: false,
    hasHeaders: false,
  };
}

/** Requires the platform admin flag. Workspace admin is not enough. */
async function requirePromptAdministrator(
  db: Parameters<typeof ensureCurrentWorkspace>[0],
  userId: string,
) {
  if (isLocalDeployment()) return;
  await ensureCurrentWorkspace(db, userId);
  const user = await db.query.users.findFirst({
    columns: { isAdmin: true },
    where: eq(users.id, userId),
  });
  if (!user?.isAdmin) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: "Prompt administration requires an admin account",
    });
  }
}

export const aiRouter = createTRPCRouter({
  configuration: protectedProcedure.query(async ({ ctx }) => {
    const workspace = await ensureCurrentWorkspace(ctx.db, ctx.auth.userId);
    const local = isLocalDeployment();
    const [preference, localConfiguration, user] = await Promise.all([
      ctx.db.query.aiPreferences.findFirst({
        where: eq(aiPreferences.workspaceId, workspace.id),
      }),
      local
        ? ctx.db.query.localAiConfigurations.findFirst({
            where: eq(localAiConfigurations.workspaceId, workspace.id),
          })
        : undefined,
      ctx.db.query.users.findFirst({
        columns: { isAdmin: true },
        where: eq(users.id, ctx.auth.userId),
      }),
    ]);
    const localSecret = localConfiguration
      ? await readLocalAiSecret(workspace.id, localConfiguration)
      : undefined;
    const managedModel = local
      ? (preference?.selectedModel ?? "")
      : managedSaasModel();
    return {
      canEditPrompts: local || Boolean(user?.isAdmin),
      mode: preference?.mode ?? workspace.aiMode,
      reviewPullRequests:
        preference?.reviewPullRequests ?? workspace.aiReviewEnabled,
      autoPublishFindings: preference?.autoPublishFindings ?? false,
      publishReviewSummary: preference?.publishReviewSummary ?? false,
      maxReviewTokens: preference?.maxReviewTokens ?? null,
      // Both review entry points read this: the Review button and the
      // auto-start effect that fires on every pull-request page load. Without
      // it an unentitled account would issue a mutation that can only fail.
      deepReviewAvailable: deepReviewAvailable(
        managedAiPlanTier((feature) => ctx.auth.has({ feature })) !== "free",
      ),
      // Whether a start can succeed at all. The appliance needs a stored
      // provider whose model is the selected one, which is exactly what
      // `createAiJob` refuses without; every AI entry point reads this so it
      // can offer setup instead of an action that can only fail.
      ready: local
        ? Boolean(
            localConfiguration &&
              localSecret &&
              managedModel === localConfiguration.model,
          )
        : true,
      managedModel,
      managedModels: [managedModel],
      configuration: local
        ? localConfiguration && localSecret
          ? {
              provider: localConfiguration.provider,
              model: localConfiguration.model,
              baseUrl: localSecret.baseUrl,
              useManagedModels: false,
              hasApiKey: Boolean(localSecret.apiKey),
              hasHeaders: Object.keys(localSecret.headers).length > 0,
            }
          : null
        : publicConfiguration(managedModel),
    };
  }),

  planUsage: protectedProcedure.query(async ({ ctx }) => {
    if (isLocalDeployment()) return null;
    const tier = managedAiPlanTier((feature) => ctx.auth.has({ feature }));
    return managedAiPlanUsage(ctx.db, {
      userId: ctx.auth.userId,
      tier,
    });
  }),

  prompts: protectedProcedure.query(async ({ ctx }) => {
    await requirePromptAdministrator(ctx.db, ctx.auth.userId);
    return listAiPrompts(ctx.db);
  }),

  savePrompt: protectedProcedure
    .input(saveAiPromptSchema)
    .mutation(async ({ ctx, input }) => {
      await requirePromptAdministrator(ctx.db, ctx.auth.userId);
      await saveAiPrompt(ctx.db, {
        key: input.key,
        body: input.body,
        userId: ctx.auth.userId,
      });
      return { ok: true as const, body: input.body };
    }),

  restorePrompt: protectedProcedure
    .input(restoreAiPromptSchema)
    .mutation(async ({ ctx, input }) => {
      await requirePromptAdministrator(ctx.db, ctx.auth.userId);
      await restoreAiPrompt(ctx.db, input.key);
      return { ok: true as const };
    }),

  testConfiguration: protectedProcedure
    .input(testAiConfigurationSchema)
    .mutation(async ({ ctx, input }) => {
      if (!isLocalDeployment()) {
        throw new TRPCError({
          code: "NOT_FOUND",
          message: "Bring-your-own-provider configuration is local-only",
        });
      }
      const workspace = await requireCurrentWorkspaceAdministrator(
        ctx.db,
        ctx.auth.userId,
      );
      if (!input.baseUrl) {
        return {
          ok: false as const,
          error: "A local provider URL is required",
        };
      }
      try {
        const existing = await ctx.db.query.localAiConfigurations.findFirst({
          where: eq(localAiConfigurations.workspaceId, workspace.id),
        });
        const previousSecret =
          existing?.provider === input.provider
            ? await readLocalAiSecret(workspace.id, existing)
            : undefined;
        const { apiKey, headers } = resolveLocalAiCredentials(
          {
            apiKey: input.apiKey,
            baseUrl: input.baseUrl,
            clearApiKey: input.clearApiKey,
            clearHeaders: input.clearHeaders,
            headers: input.headers,
          },
          previousSecret,
        );
        if (aiProviderRequiresApiKey(input.provider) && !apiKey) {
          return {
            ok: false as const,
            error: "This provider requires an API key",
          };
        }
        await assertSafeRemoteUrl(input.baseUrl, env.ALLOW_PRIVATE_AI_HOSTS);
        return await checkProviderConnection(
          {
            provider: input.provider,
            model: input.model,
            baseUrl: input.baseUrl,
            apiKey,
            headers,
          },
          (url, init) => safeRemoteFetch(url, init, env.ALLOW_PRIVATE_AI_HOSTS),
        );
      } catch (cause) {
        return {
          ok: false as const,
          error: providerTestFailureMessage(cause, input.baseUrl),
        };
      }
    }),

  saveConfiguration: protectedProcedure
    .input(saveAiConfigurationSchema)
    .mutation(async ({ ctx, input }) => {
      const workspace = await requireCurrentWorkspaceAdministrator(
        ctx.db,
        ctx.auth.userId,
      );
      const local = isLocalDeployment();
      const selectedModel = local ? input.model : managedSaasModel();
      if (!local && !input.useManagedModels) {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: "SaaS uses service-owned managed models only",
        });
      }
      if (local && input.useManagedModels) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "Local AI requires your own model or provider credential",
        });
      }
      if (!local && input.model !== selectedModel) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "SaaS uses the deployment-managed model",
        });
      }
      if (local && !input.useManagedModels) {
        if (!input.baseUrl) {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: "A local provider URL is required",
          });
        }
        await assertSafeRemoteUrl(input.baseUrl, env.ALLOW_PRIVATE_AI_HOSTS);
        const existing = await ctx.db.query.localAiConfigurations.findFirst({
          where: eq(localAiConfigurations.workspaceId, workspace.id),
        });
        const id = existing?.id ?? randomUUID();
        const previousSecret =
          existing?.provider === input.provider
            ? await readLocalAiSecret(workspace.id, existing)
            : undefined;
        const credentials = resolveLocalAiCredentials(
          {
            apiKey: input.apiKey,
            baseUrl: input.baseUrl,
            clearApiKey: input.clearApiKey,
            clearHeaders: input.clearHeaders,
            headers: input.headers,
          },
          previousSecret,
        );
        if (aiProviderRequiresApiKey(input.provider) && !credentials.apiKey) {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: "This provider requires an API key",
          });
        }
        const encryptedConfiguration = await sealVaultSecret(
          {
            workspaceId: workspace.id,
            recordId: id,
            provider: input.provider,
          },
          JSON.stringify({
            apiKey: credentials.apiKey,
            baseUrl: input.baseUrl,
            headers: credentials.headers,
          }),
        );
        await ctx.db
          .insert(localAiConfigurations)
          .values({
            id,
            workspaceId: workspace.id,
            provider: input.provider,
            model: input.model,
            encryptedConfiguration,
          })
          .onConflictDoUpdate({
            target: localAiConfigurations.workspaceId,
            set: {
              provider: input.provider,
              model: input.model,
              encryptedConfiguration,
            },
          });
      }
      // Preferences are optional here: the local page saves them on their own
      // so that switching AI off never depends on a reachable provider.
      const preferences = {
        ...(input.mode !== undefined && { mode: input.mode }),
        ...(input.reviewPullRequests !== undefined && {
          reviewPullRequests: input.reviewPullRequests,
        }),
        ...(input.autoPublishFindings !== undefined && {
          autoPublishFindings: input.autoPublishFindings,
        }),
        ...(input.publishReviewSummary !== undefined && {
          publishReviewSummary: input.publishReviewSummary,
        }),
        ...(input.maxReviewTokens !== undefined && {
          maxReviewTokens: input.maxReviewTokens,
        }),
      };
      await ctx.db
        .insert(aiPreferences)
        .values({
          workspaceId: workspace.id,
          selectedModel,
          mode: workspace.aiMode,
          reviewPullRequests: workspace.aiReviewEnabled,
          ...preferences,
        })
        .onConflictDoUpdate({
          target: aiPreferences.workspaceId,
          set: { selectedModel, ...preferences },
        });
      return { ok: true as const };
    }),

  savePreferences: protectedProcedure
    .input(saveAiPreferencesSchema)
    .mutation(async ({ ctx, input }) => {
      const workspace = await requireCurrentWorkspaceAdministrator(
        ctx.db,
        ctx.auth.userId,
      );
      const local = isLocalDeployment();
      // A local preference row created before any provider is saved carries
      // the saved provider's model, or none, so it never selects a model the
      // workspace has not configured.
      const initialModel = local
        ? ((
            await ctx.db.query.localAiConfigurations.findFirst({
              columns: { model: true },
              where: eq(localAiConfigurations.workspaceId, workspace.id),
            })
          )?.model ?? "")
        : managedSaasModel();
      const preferences = {
        mode: input.mode,
        reviewPullRequests: input.reviewPullRequests,
        autoPublishFindings: input.autoPublishFindings,
        ...(input.publishReviewSummary !== undefined && {
          publishReviewSummary: input.publishReviewSummary,
        }),
        maxReviewTokens: input.maxReviewTokens ?? null,
      };
      await ctx.db
        .insert(aiPreferences)
        .values({
          workspaceId: workspace.id,
          selectedModel: initialModel,
          ...preferences,
        })
        .onConflictDoUpdate({
          target: aiPreferences.workspaceId,
          set: preferences,
        });
      return { ok: true as const };
    }),

  start: protectedProcedure
    .input(startAiJobSchema)
    .mutation(async ({ ctx, input }) => {
      try {
        await enforceRateLimit(
          ctx.db,
          `ai-start:${ctx.auth.userId}`,
          20,
          60_000,
        );
        const planTier = managedAiPlanTier((feature) =>
          ctx.auth.has({ feature }),
        );
        const job = await createAiJob(ctx.db, {
          ...input,
          userId: ctx.auth.userId,
          subscribed: planTier !== "free",
          planTier,
        });
        const run = await scheduleAiJob(ctx.db, job.id);
        // The review may be an automatic one that runs as somebody else.
        const {
          actualMicroUsd: _cost,
          reservedInputTokens: _heldInput,
          reservedMicroUsd: _held,
          reservedOutputTokens: _heldOutput,
          workflowStartToken: _startToken,
          ...started
        } = job;
        return { ...started, workflowRunId: run.workflowRunId };
      } catch (cause) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: mapAiStartError(
            cause,
            "Could not start the AI assistant. Try again.",
          ),
          cause,
        });
      }
    }),

  status: protectedProcedure
    .input(aiJobLookupSchema)
    .query(async ({ ctx, input }) => {
      const job = await ctx.db.query.aiJobs.findFirst({
        where: (table, { and, eq }) =>
          and(
            eq(table.pullRequestId, input.pullRequestId),
            eq(table.userId, ctx.auth.userId),
            eq(table.agentVersion, CURRENT_AI_AGENT_VERSION),
            input.unitId ? aiJobsAboutUnit(table, input.unitId) : undefined,
            isNull(table.question),
          ),
        orderBy: (table, { desc }) => [desc(table.createdAt)],
      });
      return job ?? null;
    }),

  questions: protectedProcedure
    .input(aiJobLookupSchema.required({ unitId: true }))
    .query(async ({ ctx, input }) => {
      const jobs = await ctx.db.query.aiJobs.findMany({
        columns: {
          id: true,
          question: true,
          focusLine: true,
          threadId: true,
          status: true,
          result: true,
          error: true,
          createdAt: true,
        },
        where: (table, { and, eq }) =>
          and(
            eq(table.pullRequestId, input.pullRequestId),
            aiJobsAboutUnit(table, input.unitId),
            eq(table.userId, ctx.auth.userId),
            eq(table.kind, "explain"),
            isNotNull(table.question),
            ne(table.question, ""),
          ),
        orderBy: (table, { desc }) => [desc(table.createdAt), desc(table.id)],
        limit: 50,
      });
      return withAiQuestionConversationIds(jobs);
    }),

  deleteQuestionThread: protectedProcedure
    .input(deleteAiQuestionThreadSchema)
    .mutation(async ({ ctx, input }) => {
      const scope = and(
        eq(aiJobs.pullRequestId, input.pullRequestId),
        aiJobsAboutUnit(aiJobs, input.unitId),
        eq(aiJobs.userId, ctx.auth.userId),
        eq(aiJobs.kind, "explain"),
        inArray(aiJobs.id, input.jobIds),
        isNotNull(aiJobs.question),
      );
      const selected = await ctx.db.query.aiJobs.findMany({
        columns: { id: true, status: true },
        where: scope,
      });
      if (selected.length !== input.jobIds.length) {
        throw new TRPCError({
          code: "NOT_FOUND",
          message: "AI conversation not found",
        });
      }
      if (
        selected.some(
          ({ status }) =>
            !terminalStatuses.includes(
              status as (typeof terminalStatuses)[number],
            ),
        )
      ) {
        throw new TRPCError({
          code: "CONFLICT",
          message: "Cancel the active AI answer before deleting it",
        });
      }
      const deleted = await ctx.db
        .delete(aiJobs)
        .where(scope)
        .returning({ id: aiJobs.id });
      return { deleted: deleted.length };
    }),

  cancel: protectedProcedure
    .input(z.object({ jobId: z.string().uuid() }))
    .mutation(async ({ ctx, input }) => {
      const job = await ctx.db.query.aiJobs.findFirst({
        where: and(
          eq(aiJobs.id, input.jobId),
          eq(aiJobs.userId, ctx.auth.userId),
          // A deep-review child owns no `workflowRunId`, so cancelling one
          // here would mark its row terminal while its file agent kept
          // running and its coverage item stayed `selected`. A run is
          // cancelled through the parent that owns the workflow, or not at
          // all, so a child id is not a job this procedure can resolve.
          isNull(aiJobs.parentJobId),
        ),
      });
      if (!job) throw new TRPCError({ code: "NOT_FOUND" });
      const terminal = terminalStatuses.includes(
        job.status as (typeof terminalStatuses)[number],
      );
      // A run that finished on its own keeps the outcome it reached, and the
      // closer that finished it owns its settlement: relabelling a completed
      // review as cancelled would hide a full result behind a stopped one.
      // Only a stop that already landed is worth repeating, because closing
      // its tree or settling it may have failed and nothing else retries that.
      if (job.status !== "cancelled" && terminal) {
        return { status: job.status as (typeof terminalStatuses)[number] };
      }
      if (job.status === "cancelled" && job.quotaSettledAt) {
        return { status: "cancelled" as const };
      }
      if (!terminal) {
        if (job.workflowRunId) {
          const workflow = await ctx.db.query.workflowRuns.findFirst({
            where: eq(workflowRuns.id, job.workflowRunId),
          });
          if (workflow) {
            await cancelWorkflowRun(ctx.db, workflow.providerRunId);
          }
        }
        // Guarded on the live statuses: a run that finalized while its
        // workflow was being cancelled keeps the outcome it reached.
        const [stopped] = await ctx.db
          .update(aiJobs)
          .set({
            status: "cancelled",
            completionReason: "cancelled",
            cancelledAt: new Date(),
            completedAt: new Date(),
          })
          .where(
            and(
              eq(aiJobs.id, job.id),
              notInArray(aiJobs.status, [...terminalStatuses]),
            ),
          )
          .returning({ id: aiJobs.id });
        if (!stopped) {
          const current = await ctx.db.query.aiJobs.findFirst({
            columns: { status: true },
            where: eq(aiJobs.id, job.id),
          });
          if (current && current.status !== "cancelled") {
            return {
              status: current.status as (typeof terminalStatuses)[number],
            };
          }
        }
      }
      if (job.kind === "review") {
        // Killing the workflow above means nothing will ever sweep the tree
        // again, so without this every child stays live and every item stays
        // `selected` — a run that can never reach a terminal state. Ordering
        // is load-bearing at both ends: the parent is already `cancelled`, so
        // the finalize inside cannot flip the run back to `completed`, and it
        // runs before the settle below because it first rolls the children's
        // tokens onto the parent that one-shot settle would otherwise record
        // as zero. Both steps are idempotent, which is what lets a repeated
        // stop finish a close that failed part-way.
        await cancelDeepReviewTree(ctx.db, job.id);
      }
      await settleAiJobQuota(ctx.db, job.id);
      return { status: "cancelled" as const };
    }),

  usage: protectedProcedure
    .input(aiJobLookupSchema.pick({ pullRequestId: true }))
    .query(async ({ ctx, input }) => {
      const [usage] = await ctx.db
        .select({
          // A deep review is a tree, not a row. The parent is the run the
          // reviewer started, while every child carries the consumption, so
          // the two halves of this aggregate need different scopes: counting
          // rows would report one run per reviewed file, and narrowing the
          // whole rowset to parents would report the run's tokens as zero.
          runs: sql<number>`count(*) filter (where ${aiJobs.parentJobId} is null)`,
          inputTokens: sql<number>`coalesce(sum(${aiJobs.inputTokens}), 0)`,
          outputTokens: sql<number>`coalesce(sum(${aiJobs.outputTokens}), 0)`,
          cacheReadTokens: sql<number>`coalesce(sum(${aiJobs.cacheReadTokens}), 0)`,
          cacheWriteTokens: sql<number>`coalesce(sum(${aiJobs.cacheWriteTokens}), 0)`,
          totalTokens: sql<number>`coalesce(sum(${aiJobs.totalTokens}), 0)`,
        })
        .from(aiJobs)
        .innerJoin(
          workspaceMembers,
          and(
            eq(aiJobs.workspaceId, workspaceMembers.workspaceId),
            eq(workspaceMembers.userId, ctx.auth.userId),
          ),
        )
        .where(eq(aiJobs.pullRequestId, input.pullRequestId));
      return {
        runs: Number(usage?.runs ?? 0),
        inputTokens: Number(usage?.inputTokens ?? 0),
        outputTokens: Number(usage?.outputTokens ?? 0),
        cacheReadTokens: Number(usage?.cacheReadTokens ?? 0),
        cacheWriteTokens: Number(usage?.cacheWriteTokens ?? 0),
        totalTokens: Number(usage?.totalTokens ?? 0),
      };
    }),

  reviewRuns: protectedProcedure
    .input(z.object({ pullRequestIds: z.array(z.string().uuid()).max(500) }))
    .query(async ({ ctx, input }) => {
      if (!input.pullRequestIds.length) return [];
      return ctx.db
        .selectDistinctOn([aiJobs.pullRequestId], {
          id: aiJobs.id,
          pullRequestId: aiJobs.pullRequestId,
          status: aiJobs.status,
          deepReviewTerminalState: aiJobs.deepReviewTerminalState,
        })
        .from(aiJobs)
        .where(
          and(
            inArray(aiJobs.pullRequestId, input.pullRequestIds),
            visibleReviews(ctx.auth.userId),
            eq(aiJobs.kind, "review"),
            eq(aiJobs.reviewScope, "pull_request"),
            isNull(aiJobs.parentJobId),
            aiJobsAboutNoUnit(aiJobs),
          ),
        )
        .orderBy(aiJobs.pullRequestId, desc(aiJobs.createdAt), desc(aiJobs.id));
    }),

  reviewHistory: protectedProcedure
    .input(aiJobLookupSchema.pick({ pullRequestId: true }))
    .query(async ({ ctx, input }) => {
      return ctx.db.query.aiJobs.findMany({
        columns: {
          id: true,
          automatic: true,
          status: true,
          createdAt: true,
          snapshotId: true,
          totalTokens: true,
          deepReviewTerminalState: true,
        },
        where: and(
          eq(aiJobs.pullRequestId, input.pullRequestId),
          visibleReviews(ctx.auth.userId),
          eq(aiJobs.kind, "review"),
          eq(aiJobs.reviewScope, "pull_request"),
          aiJobsAboutNoUnit(aiJobs),
          isNull(aiJobs.parentJobId),
        ),
        orderBy: (table, { desc }) => [desc(table.createdAt), desc(table.id)],
        limit: 50,
      });
    }),

  reviewRun: protectedProcedure
    .input(z.object({ jobId: z.string().uuid() }))
    .query(async ({ ctx, input }) => {
      const job = await ctx.db.query.aiJobs.findFirst({
        where: and(
          eq(aiJobs.id, input.jobId),
          visibleReviews(ctx.auth.userId),
          eq(aiJobs.kind, "review"),
          isNull(aiJobs.parentJobId),
        ),
      });
      if (!job) throw new TRPCError({ code: "NOT_FOUND" });
      const [payload, snapshot, currentSnapshot] = await Promise.all([
        deepReviewRunPayload(ctx.db, job),
        ctx.db.query.reviewSnapshots.findFirst({
          where: eq(reviewSnapshots.id, job.snapshotId),
          columns: { headSha: true },
        }),
        ctx.db.query.reviewSnapshots.findFirst({
          where: eq(reviewSnapshots.pullRequestId, job.pullRequestId),
          columns: { id: true },
          orderBy: [desc(reviewSnapshots.version)],
        }),
      ]);
      return {
        ...payload,
        automatic: job.automatic,
        headSha: snapshot?.headSha ?? null,
        isCurrentSnapshot: currentSnapshot?.id === job.snapshotId,
        totalTokens: job.totalTokens,
      };
    }),

  reviewStatus: protectedProcedure
    .input(aiJobLookupSchema.pick({ pullRequestId: true }))
    .query(async ({ ctx, input }) => {
      // The whole row but its cost and allowance, which concern only the person
      // it runs as:
      // `deepReviewTerminalState` and `runFailureClass` are what let the UI
      // distinguish a complete run from a partial or failed one, and a
      // narrowing column list is exactly how they would be dropped. Children never match — they are `review_file`
      // and `review_survey`, not `review`.
      return (
        (await ctx.db.query.aiJobs.findFirst({
          columns: {
            actualMicroUsd: false,
            reservedInputTokens: false,
            reservedMicroUsd: false,
            reservedOutputTokens: false,
            workflowStartToken: false,
          },
          where: and(
            eq(aiJobs.pullRequestId, input.pullRequestId),
            visibleReviews(ctx.auth.userId),
            eq(aiJobs.kind, "review"),
            eq(aiJobs.reviewScope, "pull_request"),
            isNull(aiJobs.parentJobId),
            aiJobsAboutNoUnit(aiJobs),
          ),
          orderBy: (table, { desc }) => [desc(table.createdAt), desc(table.id)],
        })) ?? null
      );
    }),
});
