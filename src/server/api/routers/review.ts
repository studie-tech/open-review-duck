import { TRPCError } from "@trpc/server";
import { and, desc, eq, gte, inArray, isNull, ne, or, sql } from "drizzle-orm";
import { z } from "zod";
import {
  aiJobs,
  providerConnections,
  pullRequests,
  repositories,
  reviewComments,
  reviewConceptDependencies,
  reviewConceptLayouts,
  reviewConceptMembers,
  reviewConcepts,
  reviewQueueItems,
  reviewSessions,
  reviewSnapshots,
  reviewWaits,
  signOffs,
  snapshotFiles,
  syncRuns,
  users,
  workflowRuns,
  workspaceMembers,
} from "@/drizzle/schema";
import { conceptStatusFromMembers } from "~/lib/concept-progress";
import {
  findImportTargetUnit,
  importPathCandidates,
} from "~/lib/import-navigation";
import { attributeFileCommits } from "~/lib/line-commit-history";
import {
  buildProviderLifecycle,
  providerSupportsBranchUpdate,
} from "~/lib/provider-lifecycle";
import { providerConnectionRecovery } from "~/lib/provider-permission-recovery";
import {
  matchesPullRequestRepository,
  parsePullRequestLink,
} from "~/lib/pull-request-link";
import { activeReviewStreak } from "~/lib/review-streak";
import {
  definitionIsWhereTheNameWasRead,
  localDefinitionForPeek,
  sameFileDeclarationPeek,
} from "~/lib/symbol-peek";
import { managedAiPlanTier } from "~/server/ai/plan";
import {
  proposeSemanticConceptLayout,
  SEMANTIC_CLUSTER_TIMED_OUT,
  SEMANTIC_CLUSTER_TOO_LARGE,
} from "~/server/ai/semantic-clustering";
import { CURRENT_AI_AGENT_VERSION } from "~/server/ai/service";
import {
  MAX_CONCEPT_CHANGED_LINES,
  MAX_CONCEPT_FILES,
} from "~/server/analysis/concepts";
import { findImportedDeclarationLine } from "~/server/analysis/declarations";
import { sha256 } from "~/server/analysis/hash";
import { importReferenceForLocal } from "~/server/analysis/imports";
import { isLocalDeployment } from "~/server/deployment";
import { providerForConnection } from "~/server/providers/credentials";
import { classifyProviderFailureText } from "~/server/providers/status-class";
import {
  ProviderError,
  type ProviderPullRequestLifecycle,
} from "~/server/providers/types";
import {
  providerForReviewDecision,
  providerForReviewerRead,
  providerForReviewerWrite,
} from "~/server/providers/user-credentials";
import {
  assertCommentIsTheReviewersToChange,
  commentLedgerScope,
  forgetPublishedComments,
  ledgerReplyId,
  publishedCommentId,
  publishedCommentLedger,
  publishedCommentRows,
  rewrittenProviderCommentBody,
  visibleProviderCommentBody,
} from "~/server/review/comments";
import { reviewCompletionCounts } from "~/server/review/completion";
import {
  closedPullRequestHistory,
  openQueuedPullRequests,
  recentQueuedPullRequests,
} from "~/server/review/dashboard";
import { deepReviewRunPayload } from "~/server/review/deep/payload";
import {
  lifetimeReviewTotals,
  recordSignOffChanges,
  reviewExperience,
  reviewStatsTransaction,
} from "~/server/review/experience";
import { reviewFileSizes } from "~/server/review/file-sizes";
import { importLinkDestination } from "~/server/review/import-target";
import { snapshotMovedCode } from "~/server/review/moved-code";
import {
  latestReviewSnapshots,
  snapshotReviewProgress,
} from "~/server/review/progress";
import { projectImportMaps } from "~/server/review/project-import-maps";
import {
  accessiblePullRequest,
  assertProviderMergeAllowed,
  attachedProviderThread,
  providerLifecycleForConnection,
  providerOperationError,
  providerRevisionIsCurrent,
  providerScopeForPullRequest,
  providerThreadError,
  reviewThreadScope,
  reviewUnitContainsLine,
  scopedProviderLifecycle,
} from "~/server/review/provider-thread";
import { publishReviewComment } from "~/server/review/publish-comment";
import {
  holdPublishedSnapshots,
  publishedSnapshot,
} from "~/server/review/published-snapshots";
import {
  removePullRequestFromQueue,
  restorePullRequestToQueue,
} from "~/server/review/queue";
import { readerFile, readerIndex } from "~/server/review/reader";
import {
  assertSnapshotIsCurrent,
  beginReviewWaits,
  conceptLayoutSnapshotId,
  conceptMembersForMutation,
  currentSnapshotFileForMember,
  finalizeSignOffs,
  finalizeUnreviews,
  holdSnapshotPublication,
  lockConceptLayoutForReviewer,
  lockConceptLayoutScope,
  type PersistedSignOff,
  persistSignOffs,
  persistUnreviews,
  signOffFailure,
  withdrawSignOffs,
} from "~/server/review/sign-off";
import {
  activeSignOffsOfUnits,
  aiJobsAboutNoUnit,
  clientUnitIdsOf,
  conceptSourceLayoutId,
  hasSignOffSinceSnapshot,
  invalidateSignOffsOnStableKeys,
  loadConceptMemberIds,
  loadReviewerSnapshotState,
  loadSnapshotUnits,
  publishedPullRequestComments,
  pullRequestUnitIds,
  resolveUnitsForMember,
  reviewerWaitsOnMembers,
  reviewStateForMembers,
  reviewWaitsOnCodes,
  signedOffSinceSnapshot,
  stableKeysOfNamedUnits,
  unitComments,
  unitRowIdsOf,
  unitsWithStableKeys,
  unitVersionIdOfUnit,
  unitVersionIdsByStableKey,
  waitingUnits,
  writableVersionsForMember,
} from "~/server/review/snapshot-units";
import {
  analyzeFilesForSymbolPeek,
  declaredSymbolInSnapshot,
  importCandidateReads,
  importedSymbolDefinition,
  parsedSymbolFile,
} from "~/server/review/symbol-peek";
import {
  loadSnapshotDependencies,
  readSnapshotDependencyGraph,
  snapshotDependencies,
} from "~/server/review/unit-dependencies";
import {
  hasUnitRows,
  readsUnitVersions,
} from "~/server/review/unit-storage-mode";
import {
  unitsWithoutSource,
  WORKSPACE_CONCEPT_COLUMNS,
  WORKSPACE_UNIT_COLUMNS,
  workspaceFileContext,
} from "~/server/review/units";
import {
  commentImageUploadSupport,
  uploadCommentImage,
  uploadCommentImageSchema,
} from "~/server/review/upload-comment-image";
import {
  assignProviderThreadsToUnits,
  hasNewProviderActivity,
  providerActivityForUnit,
} from "~/server/review/waiting";
import { enforceRateLimit } from "~/server/security/rate-limit";
import { hydrateReviewUnits } from "~/server/storage/review-units";
import {
  connectionUpdateResolvesSyncFailure,
  persistedSyncErrorMessage,
  providerSyncErrorMessage,
} from "~/server/sync/error";
import {
  cancelWorkflowRun,
  settleQuietly,
  startPullRequestSync,
} from "~/server/workflows/service";
import {
  closedHistorySchema,
  editReviewThreadCommentSchema,
  fileLineHistorySchema,
  importTargetSchema,
  improveConceptGroupingSchema,
  mergePullRequestSchema,
  providerReviewDecisionSchema,
  publishReviewCommentSchema,
  readerFileSchema,
  releaseReviewWaitsSchema,
  replacePersonalConceptLayoutSchema,
  replyToReviewThreadSchema,
  resolveReviewThreadSchema,
  reviewFileActionSchema,
  reviewThreadCommentSchema,
  reviewThreadSchema,
  reviewUnitSchema,
  reviewWorkspaceSchema,
  signOffBatchSchema,
  signOffConceptSchema,
  signOffSchema,
  symbolDefinitionSchema,
  syncPullRequestSchema,
  unreviewBatchSchema,
  unreviewConceptSchema,
  unreviewFileSchema,
  unreviewSchema,
} from "~/validators/review";
import { createTRPCRouter, protectedProcedure } from "../trpc";

/** Pull requests the dashboard's activity feed can show at most. */
const RECENT_PULL_REQUEST_LIMIT = 6;

/** Failed preparations listed at once; the inbox folds those past its first few. */
const RECENT_SYNC_FAILURE_LIMIT = 20;

/**
 * Names the `review_unit` rows a write touched as the client names units, in
 * the same order.
 */
async function clientIdsOfRows(
  db: Parameters<typeof clientUnitIdsOf>[0],
  rowIds: readonly string[],
) {
  const clientIds = await clientUnitIdsOf(db, rowIds);
  return rowIds.map((id) => clientIds.get(id) ?? id);
}

/** Reports whether a write failed because a row it references is gone. */
function isForeignKeyViolation(cause: unknown) {
  for (
    let current: unknown = cause, depth = 0;
    current && typeof current === "object" && depth < 4;
    current = (current as { cause?: unknown }).cause, depth++
  ) {
    if ((current as { code?: unknown }).code === "23503") return true;
  }
  return false;
}

export const reviewRouter = createTRPCRouter({
  dashboard: protectedProcedure.query(({ ctx }) =>
    openQueuedPullRequests(ctx.db, ctx.auth.userId),
  ),

  closedHistory: protectedProcedure
    .input(closedHistorySchema)
    .query(({ ctx, input }) =>
      closedPullRequestHistory(ctx.db, ctx.auth.userId, {
        ...input,
        cursor: input.cursor ?? 0,
      }),
    ),

  recentPullRequests: protectedProcedure.query(({ ctx }) =>
    recentQueuedPullRequests(
      ctx.db,
      ctx.auth.userId,
      RECENT_PULL_REQUEST_LIMIT,
    ),
  ),

  nextReview: protectedProcedure
    .input(reviewWorkspaceSchema)
    .query(async ({ ctx, input }) => {
      // Only open, queued pull requests can be next, so the reviewer's
      // closed and removed history is never counted here.
      const candidates = await ctx.db
        .select({
          id: pullRequests.id,
          number: pullRequests.number,
          title: pullRequests.title,
          state: pullRequests.state,
          repositoryOwner: repositories.owner,
          repositoryName: repositories.name,
          queueState: reviewQueueItems.state,
        })
        .from(pullRequests)
        .innerJoin(
          reviewQueueItems,
          and(
            eq(reviewQueueItems.pullRequestId, pullRequests.id),
            eq(reviewQueueItems.userId, ctx.auth.userId),
            eq(reviewQueueItems.state, "active"),
          ),
        )
        .innerJoin(repositories, eq(pullRequests.repositoryId, repositories.id))
        .innerJoin(
          workspaceMembers,
          eq(repositories.workspaceId, workspaceMembers.workspaceId),
        )
        .where(
          and(
            eq(workspaceMembers.userId, ctx.auth.userId),
            inArray(pullRequests.state, ["open", "draft"]),
            ne(pullRequests.id, input.pullRequestId),
          ),
        )
        .orderBy(desc(pullRequests.updatedAt));
      const snapshots = await latestReviewSnapshots(
        ctx.db,
        candidates.map(({ id }) => id),
      );
      const progress = await snapshotReviewProgress(
        ctx.db,
        ctx.auth.userId,
        snapshots.map(({ id }) => id),
      );
      const snapshotByPullRequest = new Map(
        snapshots.map((snapshot) => [snapshot.pullRequestId, snapshot.id]),
      );
      for (const candidate of candidates) {
        const counts = progress.get(
          snapshotByPullRequest.get(candidate.id) ?? "",
        );
        if (counts && counts.signed < counts.total) {
          return {
            ...candidate,
            totalUnits: counts.total,
            signedUnits: counts.signed,
          };
        }
      }
      return null;
    }),

  removeFromQueue: protectedProcedure
    .input(reviewWorkspaceSchema)
    .mutation(async ({ ctx, input }) => {
      const [accessible] = await ctx.db
        .select({ id: pullRequests.id })
        .from(pullRequests)
        .innerJoin(repositories, eq(pullRequests.repositoryId, repositories.id))
        .innerJoin(
          workspaceMembers,
          eq(repositories.workspaceId, workspaceMembers.workspaceId),
        )
        .where(
          and(
            eq(pullRequests.id, input.pullRequestId),
            eq(workspaceMembers.userId, ctx.auth.userId),
          ),
        )
        .limit(1);
      if (!accessible) throw new TRPCError({ code: "NOT_FOUND" });
      const removed = await removePullRequestFromQueue(ctx.db, {
        pullRequestId: input.pullRequestId,
        userId: ctx.auth.userId,
      });
      if (!removed) throw new TRPCError({ code: "NOT_FOUND" });
      return removed;
    }),

  restoreToQueue: protectedProcedure
    .input(reviewWorkspaceSchema)
    .mutation(async ({ ctx, input }) => {
      const [accessible] = await ctx.db
        .select({ id: pullRequests.id })
        .from(pullRequests)
        .innerJoin(repositories, eq(pullRequests.repositoryId, repositories.id))
        .innerJoin(
          workspaceMembers,
          eq(repositories.workspaceId, workspaceMembers.workspaceId),
        )
        .where(
          and(
            eq(pullRequests.id, input.pullRequestId),
            eq(workspaceMembers.userId, ctx.auth.userId),
          ),
        )
        .limit(1);
      if (!accessible) throw new TRPCError({ code: "NOT_FOUND" });
      const restored = await restorePullRequestToQueue(ctx.db, {
        pullRequestId: input.pullRequestId,
        userId: ctx.auth.userId,
      });
      if (!restored) throw new TRPCError({ code: "NOT_FOUND" });
      return restored;
    }),

  workspace: protectedProcedure
    .input(reviewWorkspaceSchema)
    .query(async ({ ctx, input }) => {
      // The two newest snapshots are keyed on the id the authorization filters
      // on, so they read nothing that lookup produces and share its round trip.
      const [[pullRequest], [snapshot, previousSnapshot]] = await Promise.all([
        ctx.db
          .select({
            id: pullRequests.id,
            number: pullRequests.number,
            title: pullRequests.title,
            description: pullRequests.description,
            state: pullRequests.state,
            authorLogin: pullRequests.authorLogin,
            sourceBranch: pullRequests.sourceBranch,
            targetBranch: pullRequests.targetBranch,
            headSha: pullRequests.headSha,
            baseSha: pullRequests.baseSha,
            webUrl: pullRequests.webUrl,
            repositoryId: repositories.id,
            repositoryOwner: repositories.owner,
            repositoryName: repositories.name,
            repositoryWebUrl: repositories.webUrl,
            provider: providerConnections.provider,
          })
          .from(pullRequests)
          .innerJoin(
            repositories,
            eq(pullRequests.repositoryId, repositories.id),
          )
          .innerJoin(
            providerConnections,
            eq(repositories.connectionId, providerConnections.id),
          )
          .innerJoin(
            workspaceMembers,
            eq(repositories.workspaceId, workspaceMembers.workspaceId),
          )
          .where(accessiblePullRequest(ctx.auth.userId, input.pullRequestId))
          .limit(1),
        ctx.db.query.reviewSnapshots.findMany({
          where: and(
            eq(reviewSnapshots.pullRequestId, input.pullRequestId),
            publishedSnapshot(),
          ),
          orderBy: [desc(reviewSnapshots.version)],
          limit: 2,
        }),
      ]);
      if (!pullRequest) throw new TRPCError({ code: "NOT_FOUND" });
      if (!snapshot)
        return {
          pullRequest,
          snapshot: null,
          previousSnapshot: null,
          units: [],
          files: [],
          fileContexts: [],
          conceptLayout: null,
          concepts: [],
        };
      // The unit list, the reviewer's concept layouts and their review state
      // depend only on the snapshot, so they are one round.
      const [
        storedUnits,
        storedFiles,
        layouts,
        dependencyGraph,
        reviewerState,
      ] = await Promise.all([
        loadSnapshotUnits(
          ctx.db,
          { snapshotId: snapshot.id, unitStorage: snapshot.unitStorage },
          { columns: { ...WORKSPACE_UNIT_COLUMNS, reviewOrder: true } },
        ),
        ctx.db.query.snapshotFiles.findMany({
          where: eq(snapshotFiles.snapshotId, snapshot.id),
          orderBy: [snapshotFiles.path],
          columns: {
            id: true,
            path: true,
            previousPath: true,
            changeType: true,
            additions: true,
            deletions: true,
            isBinary: true,
            skipReason: true,
          },
        }),
        ctx.db
          .select()
          .from(reviewConceptLayouts)
          .where(
            and(
              eq(reviewConceptLayouts.snapshotId, snapshot.id),
              or(
                eq(reviewConceptLayouts.userId, ctx.auth.userId),
                isNull(reviewConceptLayouts.userId),
              ),
            ),
          ),
        readSnapshotDependencyGraph(ctx.db, snapshot.id),
        loadReviewerSnapshotState(
          ctx.db,
          ctx.auth.userId,
          snapshot,
          previousSnapshot,
        ),
      ]);
      const activeLayout =
        layouts.find(({ userId }) => userId === ctx.auth.userId) ??
        layouts.find(({ userId }) => userId === null);
      const storedConcepts = activeLayout
        ? await ctx.db.query.reviewConcepts.findMany({
            where: eq(
              reviewConcepts.layoutId,
              conceptSourceLayoutId(activeLayout),
            ),
            orderBy: [reviewConcepts.reviewOrder],
            columns: WORKSPACE_CONCEPT_COLUMNS,
          })
        : [];
      const allUnits = unitsWithoutSource(storedUnits);
      const units = allUnits.filter(({ kind }) => kind !== "file");
      const fileContexts = allUnits
        .filter(({ kind }) => kind === "file")
        .map(workspaceFileContext);
      const unitDependencies = await snapshotDependencies(
        ctx.db,
        snapshot.id,
        storedUnits,
        dependencyGraph,
      );
      const layoutLockedByNewSignOff = signedOffSinceSnapshot(
        reviewerState,
        snapshot,
      );
      const unitStates = reviewStateForMembers(units, reviewerState, snapshot);
      const workspaceUnits = units.map(
        (
          {
            requiresReReview: _requiresReReview,
            reviewOrder: _reviewOrder,
            ...unit
          },
          index,
        ) => {
          const state = unitStates[index];
          if (!state) throw new Error("Every unit has a review state");
          return {
            ...unit,
            dependencies: unitDependencies.dependenciesOf(unit.id),
            status: state.status,
            waitingSince: state.waitingSince,
            changedSinceSignOff: state.changedSinceSignOff,
            revisionState: state.revisionState,
            signOffOrigin: state.signOffOrigin,
          };
        },
      );
      let conceptLayout: {
        id: string;
        version: number;
        source: "deterministic" | "manual" | "ai";
        locked: boolean;
        personal: boolean;
      } | null = null;
      let concepts: Array<{
        id: string;
        stableKey: string;
        title: string;
        rationale: string | null;
        reviewOrder: number;
        changedLineCount: number;
        fileCount: number;
        oversized: boolean;
        dependencies: string[];
        memberIds: string[];
        status: "pending" | "partial" | "waiting" | "signed_off" | "changed";
        signedMemberCount: number;
      }> = [];
      if (activeLayout) {
        conceptLayout = {
          id: activeLayout.id,
          version: activeLayout.version,
          source: activeLayout.source,
          locked: Boolean(activeLayout.lockedAt) || layoutLockedByNewSignOff,
          personal: Boolean(activeLayout.userId),
        };
        const conceptIds = storedConcepts.map(({ id }) => id);
        const [membersByConcept, conceptDependencyRows] = conceptIds.length
          ? await Promise.all([
              loadConceptMemberIds(ctx.db, conceptIds, snapshot),
              ctx.db
                .select()
                .from(reviewConceptDependencies)
                .where(
                  inArray(reviewConceptDependencies.conceptId, conceptIds),
                ),
            ])
          : [new Map<string, string[]>(), []];
        const dependenciesByConcept = new Map<string, string[]>();
        for (const dependency of conceptDependencyRows) {
          const existing = dependenciesByConcept.get(dependency.conceptId);
          if (existing) existing.push(dependency.dependencyId);
          else {
            dependenciesByConcept.set(dependency.conceptId, [
              dependency.dependencyId,
            ]);
          }
        }
        const unitById = new Map(workspaceUnits.map((unit) => [unit.id, unit]));
        concepts = storedConcepts.map((concept) => {
          const memberIds = membersByConcept.get(concept.id) ?? [];
          const members = memberIds
            .map((id) => unitById.get(id))
            .filter((unit): unit is (typeof workspaceUnits)[number] =>
              Boolean(unit),
            );
          const signedMemberCount = members.filter(
            ({ status }) => status === "signed_off",
          ).length;
          return {
            ...concept,
            dependencies: dependenciesByConcept.get(concept.id) ?? [],
            memberIds,
            status: conceptStatusFromMembers(members, memberIds.length),
            signedMemberCount,
          };
        });
      } else {
        // Snapshots produced before concept analysis remain fully reviewable and
        // fail safe as one-unit concepts until their next synchronization.
        concepts = workspaceUnits.map((unit, reviewOrder) => ({
          id: unit.id,
          stableKey: `singleton:${unit.stableKey}`,
          title: unit.name,
          rationale: "This snapshot predates concept grouping.",
          reviewOrder,
          changedLineCount: unit.changedLineCount,
          fileCount: 1,
          oversized: unit.changedLineCount > MAX_CONCEPT_CHANGED_LINES,
          dependencies: [],
          memberIds: [unit.id],
          status: unit.status,
          signedMemberCount: unit.status === "signed_off" ? 1 : 0,
        }));
      }
      return {
        pullRequest,
        snapshot,
        previousSnapshot: previousSnapshot
          ? {
              id: previousSnapshot.id,
              headSha: previousSnapshot.headSha,
              version: previousSnapshot.version,
            }
          : null,
        files: storedFiles,
        fileContexts,
        conceptLayout,
        concepts,
        units: workspaceUnits,
      };
    }),

  readerIndex: protectedProcedure
    .input(reviewWorkspaceSchema)
    .query(({ ctx, input }) =>
      readerIndex(ctx.db, ctx.auth.userId, input.pullRequestId),
    ),

  readerFile: protectedProcedure
    .input(readerFileSchema)
    .query(({ ctx, input }) => readerFile(ctx.db, ctx.auth.userId, input)),

  movedCode: protectedProcedure
    .input(
      z.object({
        pullRequestId: z.string().uuid(),
        snapshotId: z.string().uuid(),
      }),
    )
    .query(async ({ ctx, input }) => {
      // The snapshot row is keyed on the ids the authorization checks and is
      // only used once that check passes, so both share one round trip.
      const [, snapshot] = await Promise.all([
        providerScopeForPullRequest(
          ctx.db,
          ctx.auth.userId,
          input.pullRequestId,
        ),
        ctx.db.query.reviewSnapshots.findFirst({
          where: and(
            eq(reviewSnapshots.id, input.snapshotId),
            eq(reviewSnapshots.pullRequestId, input.pullRequestId),
          ),
          columns: { id: true },
        }),
      ]);
      if (!snapshot) throw new TRPCError({ code: "NOT_FOUND" });
      return snapshotMovedCode(ctx.db, snapshot.id);
    }),

  providerReviewState: protectedProcedure
    .input(reviewWorkspaceSchema)
    .query(async ({ ctx, input }) => {
      // The reviewer-wide gate reads nothing the lookup produces, so the two
      // share one round trip.
      const [scope] = await Promise.all([
        providerScopeForPullRequest(
          ctx.db,
          ctx.auth.userId,
          input.pullRequestId,
        ),
        enforceRateLimit(
          ctx.db,
          `provider-review-state:${ctx.auth.userId}`,
          60,
          60_000,
        ),
      ]);
      await enforceRateLimit(
        ctx.db,
        `provider-review-state-resource:${ctx.auth.userId}:${input.pullRequestId}`,
        30,
        60_000,
      );
      try {
        const { provider, personalAccountRequired } =
          await providerForReviewDecision(
            ctx.db,
            scope.connection,
            ctx.auth.userId,
          );
        const [state, remotePullRequest] = await Promise.all([
          provider.getPullRequestReviewState(
            scope.repositoryExternalId,
            scope.pullRequestNumber,
          ),
          provider.getPullRequest(
            scope.repositoryExternalId,
            scope.pullRequestNumber,
          ),
        ]);
        const revisionCurrent = providerRevisionIsCurrent(
          scope,
          remotePullRequest,
        );
        return {
          ...state,
          provider: scope.connection.provider,
          revisionCurrent,
          syncedAt: new Date(),
          personalAccountRequired,
          canApprove:
            !personalAccountRequired && revisionCurrent && state.canApprove,
          canRequestChanges:
            !personalAccountRequired &&
            revisionCurrent &&
            state.canRequestChanges,
          canClear:
            !personalAccountRequired && revisionCurrent && state.canClear,
          unavailableReason: revisionCurrent
            ? state.unavailableReason
            : "The provider has a newer revision. Synchronize this pull request before changing its review decision.",
          connection: providerConnectionRecovery(
            isLocalDeployment(),
            scope.connection,
          ),
        };
      } catch (cause) {
        throw providerOperationError(
          scope.connection.provider,
          cause,
          "review",
        );
      }
    }),

  providerLifecycle: protectedProcedure
    .input(reviewWorkspaceSchema)
    .query(async ({ ctx, input }) => {
      // The reviewer-wide gate reads nothing the lookup produces, so the two
      // share one round trip.
      const [scope] = await Promise.all([
        providerScopeForPullRequest(
          ctx.db,
          ctx.auth.userId,
          input.pullRequestId,
        ),
        enforceRateLimit(
          ctx.db,
          `provider-lifecycle:${ctx.auth.userId}`,
          60,
          60_000,
        ),
      ]);
      await enforceRateLimit(
        ctx.db,
        `provider-lifecycle-resource:${ctx.auth.userId}:${input.pullRequestId}`,
        30,
        60_000,
      );
      try {
        const { lifecycle, remotePullRequest } =
          await providerLifecycleForConnection(
            ctx.db,
            scope.connection,
            scope.repositoryExternalId,
            scope.pullRequestNumber,
            ctx.auth.userId,
          );
        return scopedProviderLifecycle(scope, lifecycle, remotePullRequest);
      } catch (cause) {
        throw providerOperationError(
          scope.connection.provider,
          cause,
          "lifecycle",
        );
      }
    }),

  markReadyForReview: protectedProcedure
    .input(reviewWorkspaceSchema)
    .mutation(async ({ ctx, input }) => {
      const scope = await providerScopeForPullRequest(
        ctx.db,
        ctx.auth.userId,
        input.pullRequestId,
      );
      await enforceRateLimit(
        ctx.db,
        `provider-ready:${ctx.auth.userId}:${input.pullRequestId}`,
        10,
        60_000,
      );
      if (
        !scope.snapshot ||
        scope.snapshot.headSha !== scope.headSha ||
        scope.snapshot.baseSha !== scope.baseSha
      ) {
        throw new TRPCError({
          code: "CONFLICT",
          message:
            "Synchronize the pull request before marking it ready for review",
        });
      }
      const completion = await reviewCompletionCounts(
        ctx.db,
        scope.snapshot.id,
        ctx.auth.userId,
      );
      if (completion.total === 0 || completion.signed < completion.total) {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message:
            "Complete every review unit before marking this pull request ready",
        });
      }
      try {
        const provider = await providerForConnection(ctx.db, scope.connection);
        const remote = await provider.getPullRequest(
          scope.repositoryExternalId,
          scope.pullRequestNumber,
        );
        if (!providerRevisionIsCurrent(scope, remote)) {
          throw new TRPCError({
            code: "CONFLICT",
            message:
              "The provider has a newer revision. Synchronize it before marking this pull request ready.",
          });
        }
        if (remote.state !== "draft" && remote.state !== "open") {
          throw new TRPCError({
            code: "PRECONDITION_FAILED",
            message: "This pull request is no longer open",
          });
        }
        if (remote.state === "draft") {
          await provider.markPullRequestReadyForReview({
            repositoryExternalId: scope.repositoryExternalId,
            pullRequestNumber: scope.pullRequestNumber,
          });
        }
        await ctx.db
          .update(pullRequests)
          .set({ state: "open", lastSyncedAt: new Date() })
          .where(eq(pullRequests.id, scope.pullRequestId));
        return { ready: true };
      } catch (cause) {
        throw providerOperationError(scope.connection.provider, cause, "ready");
      }
    }),

  mergePullRequest: protectedProcedure
    .input(mergePullRequestSchema)
    .mutation(async ({ ctx, input }) => {
      await enforceRateLimit(
        ctx.db,
        `provider-merge:${ctx.auth.userId}`,
        10,
        10 * 60_000,
      );
      const scope = await providerScopeForPullRequest(
        ctx.db,
        ctx.auth.userId,
        input.pullRequestId,
      );
      if (
        !scope.snapshot ||
        scope.snapshot.headSha !== scope.headSha ||
        scope.snapshot.baseSha !== scope.baseSha
      ) {
        throw new TRPCError({
          code: "CONFLICT",
          message: "Synchronize the pull request before merging",
        });
      }
      const completion = await reviewCompletionCounts(
        ctx.db,
        scope.snapshot.id,
        ctx.auth.userId,
      );
      if (completion.total === 0 || completion.signed < completion.total) {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: "Complete every review unit before merging",
        });
      }
      if (
        scope.pullRequestState !== "open" &&
        scope.pullRequestState !== "draft"
      ) {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: "This pull request is no longer open",
        });
      }
      try {
        const {
          provider,
          lifecycle: currentLifecycle,
          remotePullRequest,
        } = await providerLifecycleForConnection(
          ctx.db,
          scope.connection,
          scope.repositoryExternalId,
          scope.pullRequestNumber,
          ctx.auth.userId,
        );
        if (
          remotePullRequest.headSha !== scope.headSha ||
          remotePullRequest.baseSha !== scope.baseSha ||
          currentLifecycle.headSha !== scope.headSha
        ) {
          throw new TRPCError({
            code: "CONFLICT",
            message:
              "The provider has a newer revision. Synchronize it before merging.",
          });
        }
        if (currentLifecycle.pullRequestState === "merged") {
          await ctx.db
            .update(pullRequests)
            .set({ state: "merged", lastSyncedAt: new Date() })
            .where(eq(pullRequests.id, scope.pullRequestId));
          return scopedProviderLifecycle(
            scope,
            currentLifecycle,
            remotePullRequest,
          );
        }
        assertProviderMergeAllowed(
          currentLifecycle,
          input,
          scope.connection.provider,
        );
        await provider.mergePullRequest({
          repositoryExternalId: scope.repositoryExternalId,
          pullRequestNumber: scope.pullRequestNumber,
          headSha: scope.headSha,
          bypassRequirements: input.bypassRequirements,
          bypassReason: input.bypassReason,
        });
        let updatedLifecycle: ProviderPullRequestLifecycle;
        try {
          updatedLifecycle = await provider.getPullRequestLifecycle(
            scope.repositoryExternalId,
            scope.pullRequestNumber,
          );
        } catch {
          updatedLifecycle = buildProviderLifecycle({
            checks: currentLifecycle.checks,
            pullRequestState: "merged",
            headSha: scope.headSha,
            mergeable: true,
            canMerge: false,
            mergeBlockedReason:
              scope.connection.provider === "azure_devops"
                ? "Already completed"
                : "Already merged",
            mergeActionLabel: currentLifecycle.mergeActionLabel,
          });
        }
        if (
          updatedLifecycle.pullRequestState === "merged" ||
          updatedLifecycle.pullRequestState === "closed"
        ) {
          await ctx.db
            .update(pullRequests)
            .set({
              state: updatedLifecycle.pullRequestState,
              lastSyncedAt: new Date(),
            })
            .where(eq(pullRequests.id, scope.pullRequestId));
        }
        return scopedProviderLifecycle(
          scope,
          updatedLifecycle,
          remotePullRequest,
        );
      } catch (cause) {
        throw providerOperationError(scope.connection.provider, cause, "merge");
      }
    }),

  updatePullRequestBranch: protectedProcedure
    .input(reviewWorkspaceSchema)
    .mutation(async ({ ctx, input }) => {
      await enforceRateLimit(
        ctx.db,
        `provider-update-branch:${ctx.auth.userId}`,
        10,
        10 * 60_000,
      );
      const scope = await providerScopeForPullRequest(
        ctx.db,
        ctx.auth.userId,
        input.pullRequestId,
      );
      if (
        !scope.snapshot ||
        scope.snapshot.headSha !== scope.headSha ||
        scope.snapshot.baseSha !== scope.baseSha
      ) {
        throw new TRPCError({
          code: "CONFLICT",
          message: "Synchronize the pull request before updating its branch",
        });
      }
      const completion = await reviewCompletionCounts(
        ctx.db,
        scope.snapshot.id,
        ctx.auth.userId,
      );
      if (completion.total === 0 || completion.signed < completion.total) {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: "Complete every review unit before updating the branch",
        });
      }
      if (
        scope.pullRequestState !== "open" &&
        scope.pullRequestState !== "draft"
      ) {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: "This pull request is no longer open",
        });
      }
      if (!providerSupportsBranchUpdate(scope.connection.provider)) {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: "This provider's branches cannot be updated from ReviewDuck",
        });
      }
      try {
        // The same credential that would merge updates the branch, so a
        // reviewer's personal GitHub account is used whenever merge uses it.
        const {
          provider,
          lifecycle: currentLifecycle,
          remotePullRequest,
        } = await providerLifecycleForConnection(
          ctx.db,
          scope.connection,
          scope.repositoryExternalId,
          scope.pullRequestNumber,
          ctx.auth.userId,
        );
        if (
          remotePullRequest.headSha !== scope.headSha ||
          remotePullRequest.baseSha !== scope.baseSha ||
          currentLifecycle.headSha !== scope.headSha
        ) {
          throw new TRPCError({
            code: "CONFLICT",
            message:
              "The provider has a newer revision. Synchronize it before updating the branch.",
          });
        }
        if (currentLifecycle.hasMergePermission === false) {
          throw providerOperationError(
            scope.connection.provider,
            new ProviderError(
              scope.connection.provider,
              "The connected credential cannot push to this branch",
              403,
            ),
            "update_branch",
          );
        }
        if (
          currentLifecycle.pullRequestState !== "open" ||
          currentLifecycle.mergeBlockedFix !== "update_branch" ||
          !provider.updatePullRequestBranch
        ) {
          throw new TRPCError({
            code: "PRECONDITION_FAILED",
            message:
              currentLifecycle.mergeBlockedReason ??
              "This branch does not need to be updated",
          });
        }
        await provider.updatePullRequestBranch({
          repositoryExternalId: scope.repositoryExternalId,
          pullRequestNumber: scope.pullRequestNumber,
          headSha: scope.headSha,
        });
        return { requestedHeadSha: scope.headSha };
      } catch (cause) {
        throw providerOperationError(
          scope.connection.provider,
          cause,
          "update_branch",
        );
      }
    }),

  setProviderReviewDecision: protectedProcedure
    .input(providerReviewDecisionSchema)
    .mutation(async ({ ctx, input }) => {
      await enforceRateLimit(
        ctx.db,
        `provider-review-decision:${ctx.auth.userId}`,
        20,
        10 * 60_000,
      );
      const scope = await providerScopeForPullRequest(
        ctx.db,
        ctx.auth.userId,
        input.pullRequestId,
      );
      if (
        !scope.snapshot ||
        scope.snapshot.headSha !== scope.headSha ||
        scope.snapshot.baseSha !== scope.baseSha
      ) {
        throw new TRPCError({
          code: "CONFLICT",
          message:
            "Synchronize the pull request before changing its review decision",
        });
      }
      const completion = await reviewCompletionCounts(
        ctx.db,
        scope.snapshot.id,
        ctx.auth.userId,
      );
      if (completion.total === 0 || completion.signed < completion.total) {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message:
            "Complete every review unit before changing the provider review decision",
        });
      }
      if (
        scope.pullRequestState !== "open" &&
        scope.pullRequestState !== "draft"
      ) {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: "This pull request is no longer open for review",
        });
      }
      try {
        const { provider } = await providerForReviewDecision(
          ctx.db,
          scope.connection,
          ctx.auth.userId,
          true,
        );
        const [remotePullRequest, currentState] = await Promise.all([
          provider.getPullRequest(
            scope.repositoryExternalId,
            scope.pullRequestNumber,
          ),
          provider.getPullRequestReviewState(
            scope.repositoryExternalId,
            scope.pullRequestNumber,
          ),
        ]);
        if (
          remotePullRequest.headSha !== scope.headSha ||
          remotePullRequest.baseSha !== scope.baseSha
        ) {
          throw new TRPCError({
            code: "CONFLICT",
            message:
              "The provider has a newer revision. Synchronize it before changing the review decision.",
          });
        }
        const body = input.body?.trim();
        const allowed =
          input.action === "approve"
            ? currentState.canApprove
            : input.action === "request_changes"
              ? currentState.canRequestChanges
              : currentState.canClear;
        const alreadyApplied =
          (input.action === "approve" &&
            currentState.decision === "approved") ||
          (input.action === "request_changes" &&
            currentState.decision === "changes_requested") ||
          (input.action === "clear" && currentState.decision === "none");
        if (alreadyApplied) {
          return {
            ...currentState,
            provider: scope.connection.provider,
            revisionCurrent: true,
            syncedAt: new Date(),
            personalAccountRequired: false,
            unavailableReason: currentState.unavailableReason,
            connection: providerConnectionRecovery(
              isLocalDeployment(),
              scope.connection,
            ),
          };
        }
        if (!allowed) {
          throw new TRPCError({
            code: "PRECONDITION_FAILED",
            message:
              currentState.unavailableReason ??
              "The connected provider account cannot submit that review decision",
          });
        }
        if (
          input.action === "request_changes" &&
          currentState.requestChangesRequiresBody &&
          !body
        ) {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: "Add a reason before requesting changes",
          });
        }
        await provider.setPullRequestReviewDecision({
          repositoryExternalId: scope.repositoryExternalId,
          pullRequestNumber: scope.pullRequestNumber,
          headSha: scope.headSha,
          action: input.action,
          body,
        });
        const [updatedState, updatedPullRequest] = await Promise.all([
          provider.getPullRequestReviewState(
            scope.repositoryExternalId,
            scope.pullRequestNumber,
          ),
          provider.getPullRequest(
            scope.repositoryExternalId,
            scope.pullRequestNumber,
          ),
        ]);
        if (
          updatedPullRequest.headSha !== scope.headSha ||
          updatedPullRequest.baseSha !== scope.baseSha
        ) {
          throw new TRPCError({
            code: "CONFLICT",
            message:
              "The pull request changed while the review decision was being submitted. Synchronize it now.",
          });
        }
        return {
          ...updatedState,
          provider: scope.connection.provider,
          revisionCurrent: true,
          syncedAt: new Date(),
          personalAccountRequired: false,
          unavailableReason: updatedState.unavailableReason,
          connection: providerConnectionRecovery(
            isLocalDeployment(),
            scope.connection,
          ),
        };
      } catch (cause) {
        throw providerOperationError(
          scope.connection.provider,
          cause,
          "review",
        );
      }
    }),

  revisionProbe: protectedProcedure
    .input(reviewWorkspaceSchema)
    .query(async ({ ctx, input }) => {
      const [scope] = await Promise.all([
        providerScopeForPullRequest(
          ctx.db,
          ctx.auth.userId,
          input.pullRequestId,
        ),
        enforceRateLimit(
          ctx.db,
          `review-revision-probe:${ctx.auth.userId}`,
          90,
          60_000,
        ),
      ]);
      await enforceRateLimit(
        ctx.db,
        `review-revision-probe-resource:${ctx.auth.userId}:${input.pullRequestId}`,
        20,
        60_000,
      );
      try {
        const provider = await providerForConnection(ctx.db, scope.connection);
        const remote = await provider.getPullRequest(
          scope.repositoryExternalId,
          scope.pullRequestNumber,
        );
        return {
          current: providerRevisionIsCurrent(scope, remote),
          snapshotId: scope.snapshot?.id ?? null,
          headSha: remote.headSha,
          baseSha: remote.baseSha,
          state: remote.state,
          probedAt: new Date(),
        };
      } catch (cause) {
        throw providerOperationError(scope.connection.provider, cause, "probe");
      }
    }),

  poll: protectedProcedure
    .input(
      reviewWorkspaceSchema.extend({ verifySources: z.boolean().optional() }),
    )
    .mutation(async ({ ctx, input }) => {
      await enforceRateLimit(
        ctx.db,
        `review-poll:${ctx.auth.userId}`,
        60,
        60_000,
      );
      const [current] = await ctx.db
        .select({
          repositoryId: repositories.id,
          workspaceId: repositories.workspaceId,
          number: pullRequests.number,
        })
        .from(pullRequests)
        .innerJoin(repositories, eq(pullRequests.repositoryId, repositories.id))
        .innerJoin(
          workspaceMembers,
          eq(repositories.workspaceId, workspaceMembers.workspaceId),
        )
        .where(accessiblePullRequest(ctx.auth.userId, input.pullRequestId))
        .limit(1);
      if (!current) throw new TRPCError({ code: "NOT_FOUND" });
      await enforceRateLimit(
        ctx.db,
        `review-poll-resource:${ctx.auth.userId}:${input.pullRequestId}`,
        30,
        60_000,
      );

      return {
        changed: true,
        ...(await startPullRequestSync(ctx.db, {
          workspaceId: current.workspaceId,
          repositoryId: current.repositoryId,
          pullRequestNumber: current.number,
          verifySources: input.verifySources,
          reviewer: true,
        })),
      };
    }),

  reset: protectedProcedure
    .input(reviewWorkspaceSchema)
    .mutation(async ({ ctx, input }) => {
      await enforceRateLimit(
        ctx.db,
        `review-reset:${ctx.auth.userId}`,
        10,
        60_000,
      );
      const [current] = await ctx.db
        .select({
          repositoryId: repositories.id,
          workspaceId: repositories.workspaceId,
          number: pullRequests.number,
          externalId: pullRequests.externalId,
        })
        .from(pullRequests)
        .innerJoin(repositories, eq(pullRequests.repositoryId, repositories.id))
        .innerJoin(
          workspaceMembers,
          eq(repositories.workspaceId, workspaceMembers.workspaceId),
        )
        .where(accessiblePullRequest(ctx.auth.userId, input.pullRequestId))
        .limit(1);
      if (!current) throw new TRPCError({ code: "NOT_FOUND" });

      const invalidated = await reviewStatsTransaction(
        ctx.db,
        ctx.auth.userId,
        async (tx) => {
          await tx.execute(
            sql`select pg_advisory_xact_lock(hashtext(${`review-signoffs:${input.pullRequestId}:${ctx.auth.userId}`}))`,
          );
          await holdSnapshotPublication(tx, [current]);
          // Every sign-off names its pull request; one written before it
          // did is found through the units of a revision read from rows.
          const withdrawn = await tx
            .update(signOffs)
            .set({ invalidatedAt: new Date() })
            .where(
              and(
                eq(signOffs.userId, ctx.auth.userId),
                isNull(signOffs.invalidatedAt),
                or(
                  eq(signOffs.pullRequestId, input.pullRequestId),
                  inArray(
                    signOffs.unitId,
                    pullRequestUnitIds(tx, input.pullRequestId, {
                      readFromRows: true,
                    }),
                  ),
                ),
              ),
            )
            .returning({ id: signOffs.id });
          recordSignOffChanges(tx, {
            removed: withdrawn.map(({ id }) => id),
          });
          await tx
            .update(reviewSessions)
            .set({
              reviewedUnits: 0,
              experienceAwarded: 0,
            })
            .where(
              and(
                eq(reviewSessions.pullRequestId, input.pullRequestId),
                eq(reviewSessions.userId, ctx.auth.userId),
                isNull(reviewSessions.completedAt),
              ),
            );
          return withdrawn.length;
        },
      );

      return {
        invalidated,
        ...(await startPullRequestSync(ctx.db, {
          workspaceId: current.workspaceId,
          repositoryId: current.repositoryId,
          pullRequestNumber: current.number,
          reviewer: true,
        })),
      };
    }),

  providerConversations: protectedProcedure
    .input(reviewWorkspaceSchema)
    .query(async ({ ctx, input }) => {
      // The reviewer-wide gate and the snapshot both read nothing the lookup
      // produces, so the three share one round trip.
      const [[scope], snapshot] = await Promise.all([
        ctx.db
          .select({
            pullRequestId: pullRequests.id,
            pullRequestNumber: pullRequests.number,
            repositoryExternalId: repositories.externalId,
            connection: providerConnections,
          })
          .from(pullRequests)
          .innerJoin(
            repositories,
            eq(pullRequests.repositoryId, repositories.id),
          )
          .innerJoin(
            providerConnections,
            eq(repositories.connectionId, providerConnections.id),
          )
          .innerJoin(
            workspaceMembers,
            eq(repositories.workspaceId, workspaceMembers.workspaceId),
          )
          .where(accessiblePullRequest(ctx.auth.userId, input.pullRequestId))
          .limit(1),
        ctx.db.query.reviewSnapshots.findFirst({
          where: eq(reviewSnapshots.pullRequestId, input.pullRequestId),
          orderBy: [desc(reviewSnapshots.version)],
        }),
        enforceRateLimit(
          ctx.db,
          `review-conversations:${ctx.auth.userId}`,
          60,
          60_000,
        ),
      ]);
      if (!scope) throw new TRPCError({ code: "NOT_FOUND" });
      await enforceRateLimit(
        ctx.db,
        `review-conversations-resource:${ctx.auth.userId}:${input.pullRequestId}`,
        30,
        60_000,
      );

      if (!snapshot) {
        return {
          provider: scope.connection.provider,
          threads: [],
          pullRequestComments: [],
          syncedAt: new Date(),
          answeredUnitIds: [],
        };
      }
      const allUnits = await loadSnapshotUnits(
        ctx.db,
        { snapshotId: snapshot.id, unitStorage: snapshot.unitStorage },
        {
          columns: {
            id: true,
            path: true,
            kind: true,
            startLine: true,
            endLine: true,
          },
          order: "none",
        },
      );
      const units = allUnits.filter(({ kind }) => kind !== "file");
      try {
        const provider = await providerForConnection(ctx.db, scope.connection);
        const [threads, pullRequestComments] = await Promise.all([
          provider.listInlineCommentThreads(
            scope.repositoryExternalId,
            scope.pullRequestNumber,
          ),
          provider.listPullRequestComments?.(
            scope.repositoryExternalId,
            scope.pullRequestNumber,
          ) ?? [],
        ]);
        const [waits, localComments] = await Promise.all([
          reviewerWaitsOnMembers(
            ctx.db,
            ctx.auth.userId,
            snapshot,
            units.map(({ id }) => id),
          ),
          // A conversation published on an earlier revision is still the
          // one its author published, so the ledger is read for the whole
          // pull request rather than for the current revision's units.
          publishedPullRequestComments(ctx.db, scope.pullRequestId),
        ]);
        // The provider attributes everything ReviewDuck posts to the one
        // workspace connection, so the conversation carries who actually
        // wrote each comment. A control the server would refuse should not
        // be offered in the first place.
        const providerName = scope.connection.provider;
        const conversationPublisher = new Map(
          localComments.flatMap(({ providerExternalId, userId }) =>
            providerExternalId ? [[providerExternalId, userId] as const] : [],
          ),
        );
        /**
         * Keys a reply by its thread's file and line as well as its own id,
         * which is how the ledger matches an Azure DevOps reply row holding
         * only the comment's own id.
         */
        const lineReplyKey = (path: string, line: number, id: string) =>
          JSON.stringify([path, line, id]);
        const replyPublisher = new Map(
          localComments.flatMap(
            ({ line, path, providerCommentExternalId, userId }) =>
              providerCommentExternalId
                ? [
                    [providerCommentExternalId, userId] as const,
                    ...(providerName === "azure_devops"
                      ? [
                          [
                            lineReplyKey(path, line, providerCommentExternalId),
                            userId,
                          ] as const,
                        ]
                      : []),
                  ]
                : [],
          ),
        );
        const explicitUnitByThreadId = new Map(
          localComments.flatMap((comment) =>
            comment.providerExternalId
              ? [[comment.providerExternalId, comment.unitId] as const]
              : [],
          ),
        );
        const assignedThreads = assignProviderThreadsToUnits(
          threads,
          units,
          explicitUnitByThreadId,
        );
        const unitIdByThreadId = new Map(
          assignedThreads.map(({ externalId, unitId }) => [externalId, unitId]),
        );
        const unitById = new Map(units.map((unit) => [unit.id, unit]));
        const answeredUnitIds: string[] = [];
        for (const wait of waits) {
          const unit = unitById.get(wait.unitId);
          if (!unit) continue;
          const tracked = new Set(wait.providerThreadIds);
          const activity = providerActivityForUnit(
            assignedThreads.filter(
              (thread) =>
                thread.unitId === wait.unitId || tracked.has(thread.externalId),
            ),
            unit,
            wait.providerThreadIds,
          );
          if (
            hasNewProviderActivity(
              wait.observedCommentIds,
              activity.observedCommentIds,
            )
          ) {
            answeredUnitIds.push(wait.unitId);
          }
        }
        // The waits stay held: releasing them here would clear the waiting
        // state before the reviewer has seen what answered it. Only the unit
        // whose conversation moved is reported as answered — a sibling in the
        // same concept stays on the review path unless it was paused itself.
        const answeredWaits = waits.filter(({ unitId }) =>
          answeredUnitIds.includes(unitId),
        );
        return {
          provider: scope.connection.provider,
          pullRequestComments: pullRequestComments.map((comment) => ({
            ...comment,
            body: visibleProviderCommentBody(comment.body),
          })),
          // PR-wide browsing also includes outdated and unassigned threads.
          // Code navigation is offered only when a current unit owns the thread.
          threads: threads.map((thread) => ({
            ...thread,
            unitId: unitIdByThreadId.get(thread.externalId) ?? null,
            publishedThroughReviewDuck: explicitUnitByThreadId.has(
              thread.externalId,
            ),
            comments: thread.comments.map((comment, index) => {
              // A reply is recorded against itself; a root comment against
              // the conversation it opened. A reply can lead the thread once
              // the provider drops a deleted root, so its own row wins.
              const publisher =
                replyPublisher.get(
                  ledgerReplyId(
                    providerName,
                    thread.externalId,
                    comment.externalId,
                  ),
                ) ??
                (providerName === "azure_devops"
                  ? replyPublisher.get(
                      lineReplyKey(
                        thread.path,
                        thread.line,
                        comment.externalId,
                      ),
                    )
                  : undefined) ??
                (index === 0
                  ? conversationPublisher.get(thread.externalId)
                  : undefined);
              return {
                ...comment,
                body: visibleProviderCommentBody(comment.body),
                // Absent means nobody here published it, which leaves it as
                // open to change as the provider itself would leave it.
                publishedByAnotherReviewer:
                  publisher !== undefined && publisher !== ctx.auth.userId,
              };
            }),
          })),
          syncedAt: new Date(),
          answeredUnitIds: answeredWaits.map(({ unitId }) => unitId),
        };
      } catch (cause) {
        throw new TRPCError({
          code: "BAD_GATEWAY",
          message: providerSyncErrorMessage(scope.connection.provider, cause),
          cause,
        });
      }
    }),

  awaitResponse: protectedProcedure
    .input(reviewUnitSchema)
    .mutation(async ({ ctx, input }) => {
      await enforceRateLimit(
        ctx.db,
        `review-await:${ctx.auth.userId}`,
        40,
        60_000,
      );
      await enforceRateLimit(
        ctx.db,
        `review-await-resource:${ctx.auth.userId}:${input.unitId}`,
        20,
        60_000,
      );
      const [wait] = await beginReviewWaits(ctx.db, ctx.auth.userId, [
        input.unitId,
      ]);
      if (!wait) {
        throw new TRPCError({
          code: "INTERNAL_SERVER_ERROR",
          message: "The waiting state could not be saved",
        });
      }
      return wait;
    }),

  /**
   * Takes back the waits one reviewer is holding.
   *
   * Deliberately free of the revision check every other concept action makes:
   * a reviewer whose pull request has moved on can neither sign off nor be
   * answered, so refusing to release here would be the one state with no way
   * out at all.
   */
  releaseReviewWaits: protectedProcedure
    .input(releaseReviewWaitsSchema)
    .mutation(async ({ ctx, input }) => {
      await enforceRateLimit(
        ctx.db,
        `review-release-wait:${ctx.auth.userId}`,
        40,
        60_000,
      );
      // A reviewer waits on any code once, wherever the wait was written, so
      // releasing a unit releases the wait on its code, and the wait on its
      // row when it is read from rows.
      const { versions, rest } = await writableVersionsForMember(
        ctx.db,
        ctx.auth.userId,
        input.unitIds,
      );
      const keyedVersions = versions.filter(({ authorized }) => authorized);
      const rowOf = await unitRowIdsOf(ctx.db, rest);
      const accessible =
        rest.length > 0
          ? await resolveUnitsForMember(
              ctx.db,
              ctx.auth.userId,
              rest.map((id) => rowOf.get(id) ?? id),
              ({ unit, pullRequest }) => ({
                unitId: unit.id,
                pullRequestId: pullRequest.id,
                stableKey: unit.stableKey,
                contentHash: unit.contentHash,
              }),
              { distinct: true, readFrom: "rows" },
            )
          : [];
      if (accessible.length === 0 && keyedVersions.length === 0) {
        throw new TRPCError({ code: "NOT_FOUND" });
      }
      const codes = [...keyedVersions, ...accessible];
      const released = await ctx.db
        .delete(reviewWaits)
        .where(
          and(
            eq(reviewWaits.userId, ctx.auth.userId),
            or(
              accessible.length > 0
                ? inArray(
                    reviewWaits.unitId,
                    accessible.map(({ unitId }) => unitId),
                  )
                : undefined,
              codes.length > 0 ? reviewWaitsOnCodes(codes) : undefined,
            ),
          ),
        )
        .returning({
          unitId: reviewWaits.unitId,
          pullRequestId: reviewWaits.pullRequestId,
          stableKey: reviewWaits.stableKey,
          contentHash: reviewWaits.contentHash,
        });
      /** Whether a released wait watches the same code. */
      const releasesCode = (code: {
        pullRequestId: string;
        stableKey: string;
        contentHash: string;
      }) =>
        released.some(
          (wait) =>
            wait.pullRequestId === code.pullRequestId &&
            wait.stableKey === code.stableKey &&
            wait.contentHash === code.contentHash,
        );
      const versionOf = new Map(
        keyedVersions.map((version) => [version.requestedId, version]),
      );
      const authorized = new Map(accessible.map((unit) => [unit.unitId, unit]));
      /** The authorized row a requested id names, if any. */
      const authorizedRow = (id: string) => authorized.get(rowOf.get(id) ?? id);
      const releasedRows = new Set(
        accessible
          .filter(
            (unit) =>
              released.some((wait) => wait.unitId === unit.unitId) ||
              releasesCode(unit),
          )
          .map(({ unitId }) => unitId),
      );
      const requested = [...new Set(input.unitIds)];
      return {
        // Both, because a request can name a unit whose row another tab or a
        // poll already removed: it is deleted here by nobody, yet the caller
        // still believes it is paused and still has to be told otherwise.
        authorizedUnitIds: requested.filter(
          (id) => versionOf.has(id) || authorizedRow(id),
        ),
        releasedUnitIds: requested.filter((id) => {
          const version = versionOf.get(id);
          if (version) return releasesCode(version);
          const row = authorizedRow(id);
          return row !== undefined && releasedRows.has(row.unitId);
        }),
      };
    }),

  importTarget: protectedProcedure
    .input(importTargetSchema)
    .query(async ({ ctx, input }) => {
      const scope = await providerScopeForPullRequest(
        ctx.db,
        ctx.auth.userId,
        input.pullRequestId,
      );
      const snapshot = input.snapshotId
        ? await ctx.db.query.reviewSnapshots.findFirst({
            where: and(
              eq(reviewSnapshots.pullRequestId, input.pullRequestId),
              eq(reviewSnapshots.id, input.snapshotId),
            ),
          })
        : scope.snapshot;
      if (!snapshot) throw new TRPCError({ code: "NOT_FOUND" });

      const provider = await providerForConnection(ctx.db, scope.connection);
      const maps = await projectImportMaps(
        provider,
        scope.repositoryExternalId,
        snapshot.headSha,
        snapshot.id,
        input.sourcePath,
      );
      const candidates = importPathCandidates(
        input.sourcePath,
        input.specifier,
        input.sourceLanguage,
        maps,
      );
      if (candidates.length === 0) {
        return {
          kind: "unresolved" as const,
          reason: "external" as const,
        };
      }

      const storedUnits = await hydrateReviewUnits(
        ctx.db,
        await loadSnapshotUnits(
          ctx.db,
          { snapshotId: snapshot.id },
          { paths: candidates },
        ),
      );
      const storedTarget = findImportTargetUnit(
        input.sourcePath,
        input.sourceLanguage,
        input,
        storedUnits,
        maps,
      );
      if (storedTarget) {
        if (storedTarget.exactUnit) {
          return {
            kind: "unit" as const,
            unitId: storedTarget.exactUnit.id,
          };
        }
        const moduleUnit = storedTarget.moduleUnit;
        if (moduleUnit) {
          return {
            kind: "preview" as const,
            path: moduleUnit.path,
            language: moduleUnit.language,
            name: input.imported,
            source: moduleUnit.source,
            startLine: moduleUnit.startLine,
            endLine: moduleUnit.endLine,
            focusLine: await findImportedDeclarationLine(
              moduleUnit.source,
              input.imported,
              moduleUnit.language,
              moduleUnit.startLine,
            ),
            inReviewPath: true,
          };
        }
      }

      for await (const read of importCandidateReads(
        provider,
        scope.repositoryExternalId,
        snapshot.headSha,
        candidates,
      )) {
        if (read.kind === "missing") continue;
        if (read.kind === "failed") {
          throw new TRPCError({
            code: "BAD_GATEWAY",
            message:
              "The imported source could not be loaded from the provider",
            cause: read.cause,
          });
        }
        if (read.content === undefined) {
          return {
            kind: "unresolved" as const,
            reason: "too_large" as const,
          };
        }
        const analyzed = (
          await analyzeFilesForSymbolPeek([
            { path: read.path, content: read.content, changeType: "modified" },
          ])
        ).units;
        const exactTarget =
          input.kind === "named"
            ? analyzed.find(
                (unit) =>
                  unit.kind !== "module" &&
                  unit.kind !== "file" &&
                  unit.name === input.imported,
              )
            : undefined;
        const target =
          exactTarget ??
          analyzed.find((unit) => unit.kind === "file") ??
          analyzed.find((unit) => unit.kind === "module");
        if (!target) continue;
        return {
          kind: "preview" as const,
          path: read.path,
          language: target.language,
          name: input.imported,
          source: target.source,
          startLine: target.startLine,
          endLine: target.endLine,
          focusLine:
            exactTarget?.startLine ??
            (await findImportedDeclarationLine(
              target.source,
              input.imported,
              target.language,
              target.startLine,
            )),
          inReviewPath: false,
        };
      }
      return {
        kind: "unresolved" as const,
        reason: "not_found" as const,
      };
    }),

  /**
   * Finds where a name used in the reviewed code is declared.
   *
   * A reviewer reading a call has to know what it does, and leaving the review
   * to find out is the expensive part. The whole file first answers local
   * declarations and identifies imports the browser has not parsed yet. A
   * known import is followed precisely; names without one can then use the
   * snapshot's unique repository-wide declaration as a safe fallback.
   */
  symbolDefinition: protectedProcedure
    .input(symbolDefinitionSchema)
    .query(async ({ ctx, input }) => {
      // Ahead of the lookup's own reads: a hover the reviewer is over budget
      // for should not pay for a scope and a snapshot query first.
      await enforceRateLimit(
        ctx.db,
        `review-symbol:${ctx.auth.userId}`,
        240,
        60_000,
      );
      // The snapshot is keyed on the id the authorization filters on, so it
      // reads nothing that lookup produces and shares its round trip.
      const [[scope], snapshot] = await Promise.all([
        ctx.db
          .select({
            pullRequestId: pullRequests.id,
            repositoryExternalId: repositories.externalId,
            connection: providerConnections,
          })
          .from(pullRequests)
          .innerJoin(
            repositories,
            eq(pullRequests.repositoryId, repositories.id),
          )
          .innerJoin(
            providerConnections,
            eq(repositories.connectionId, providerConnections.id),
          )
          .innerJoin(
            workspaceMembers,
            eq(repositories.workspaceId, workspaceMembers.workspaceId),
          )
          .where(accessiblePullRequest(ctx.auth.userId, input.pullRequestId))
          .limit(1),
        ctx.db.query.reviewSnapshots.findFirst({
          where: and(
            eq(reviewSnapshots.pullRequestId, input.pullRequestId),
            input.snapshotId
              ? eq(reviewSnapshots.id, input.snapshotId)
              : undefined,
          ),
          orderBy: [desc(reviewSnapshots.version)],
        }),
      ]);
      if (!scope || !snapshot) throw new TRPCError({ code: "NOT_FOUND" });

      const parsedFile = await parsedSymbolFile(ctx.db, snapshot.id, input);
      // Browser-side import parsing is progressive: a reviewer can hover a
      // value before its grammar has loaded. The stored full file is the
      // authoritative fallback, so imported variables do not depend on that
      // client timing while functions already indexed in the review work.
      const fileImport = parsedFile
        ? importReferenceForLocal(parsedFile.imports, input.symbol)
        : undefined;
      const resolvedInput =
        input.specifier || !fileImport
          ? input
          : {
              ...input,
              specifier: fileImport.specifier,
              imported: fileImport.imported,
              kind: fileImport.kind,
            };
      const read = { line: input.line, path: input.sourcePath };
      const analyzedDeclaration = parsedFile?.declarations.get(input.symbol);
      let sameFilePeek: ReturnType<typeof sameFileDeclarationPeek> | undefined;
      if (
        parsedFile &&
        (!analyzedDeclaration ||
          definitionIsWhereTheNameWasRead(analyzedDeclaration, read))
      ) {
        const focusLine = await findImportedDeclarationLine(
          parsedFile.source,
          input.symbol,
          parsedFile.language,
        );
        if (focusLine !== undefined) {
          sameFilePeek = sameFileDeclarationPeek({
            language: parsedFile.language,
            path: input.sourcePath,
            source: parsedFile.source,
            symbol: input.symbol,
            focusLine,
          });
        }
      }
      const local = localDefinitionForPeek(
        analyzedDeclaration,
        sameFilePeek,
        read,
      );
      const imported = resolvedInput.specifier
        ? await importedSymbolDefinition(
            ctx.db,
            ctx.auth.userId,
            { headSha: snapshot.headSha, id: snapshot.id },
            scope,
            resolvedInput,
          )
        : undefined;
      const found =
        local ??
        imported ??
        (await declaredSymbolInSnapshot(ctx.db, snapshot.id, input));
      if (!found) {
        return { kind: "unresolved" as const, reason: "not_found" as const };
      }
      if (found.kind === "unresolved") return found;
      if (
        definitionIsWhereTheNameWasRead(found, {
          line: input.line,
          path: input.sourcePath,
        })
      ) {
        return { kind: "unresolved" as const, reason: "self" as const };
      }
      return found;
    }),

  fileSizes: protectedProcedure
    .input(reviewWorkspaceSchema.extend({ snapshotId: z.string().uuid() }))
    .query(async ({ ctx, input }) => {
      const scope = await providerScopeForPullRequest(
        ctx.db,
        ctx.auth.userId,
        input.pullRequestId,
      );
      const snapshot = await ctx.db.query.reviewSnapshots.findFirst({
        where: and(
          eq(reviewSnapshots.id, input.snapshotId),
          eq(reviewSnapshots.pullRequestId, input.pullRequestId),
        ),
      });
      if (!snapshot) throw new TRPCError({ code: "NOT_FOUND" });
      await enforceRateLimit(
        ctx.db,
        `review-file-sizes:${ctx.auth.userId}:${input.pullRequestId}`,
        20,
        60_000,
      );
      const files = await ctx.db.query.snapshotFiles.findMany({
        where: eq(snapshotFiles.snapshotId, snapshot.id),
        columns: { path: true, changeType: true },
      });
      const provider = await providerForReviewerRead(
        ctx.db,
        scope.connection,
        ctx.auth.userId,
      );
      return reviewFileSizes({
        provider,
        repositoryExternalId: scope.repositoryExternalId,
        headSha: snapshot.headSha,
        baseSha: snapshot.baseSha,
        files,
      });
    }),

  fileLineHistory: protectedProcedure
    .input(fileLineHistorySchema)
    .query(async ({ ctx, input }) => {
      const scope = await providerScopeForPullRequest(
        ctx.db,
        ctx.auth.userId,
        input.pullRequestId,
      );
      await enforceRateLimit(
        ctx.db,
        `file-line-history:${ctx.auth.userId}:${input.pullRequestId}`,
        20,
        60_000,
      );
      if (!scope.snapshot) throw new TRPCError({ code: "NOT_FOUND" });
      const [file] = await ctx.db
        .select({ path: snapshotFiles.path })
        .from(snapshotFiles)
        .where(
          and(
            eq(snapshotFiles.snapshotId, scope.snapshot.id),
            or(
              eq(snapshotFiles.path, input.path),
              eq(snapshotFiles.previousPath, input.path),
            ),
          ),
        )
        .limit(1);
      if (!file) throw new TRPCError({ code: "NOT_FOUND" });
      try {
        const provider = await providerForReviewerRead(
          ctx.db,
          scope.connection,
          ctx.auth.userId,
        );
        const listed = await provider.listPullRequestFileCommits({
          repositoryExternalId: scope.repositoryExternalId,
          pullRequestNumber: scope.pullRequestNumber,
          path: input.path,
          headSha: scope.snapshot.headSha,
        });
        return attributeFileCommits(listed);
      } catch (cause) {
        if (cause instanceof TRPCError) throw cause;
        throw new TRPCError({
          code: "BAD_GATEWAY",
          message: "Commit history for this file could not be loaded",
        });
      }
    }),

  unitDiscussion: protectedProcedure
    .input(reviewUnitSchema)
    .query(async ({ ctx, input }) => {
      const [unit] = await resolveUnitsForMember(
        ctx.db,
        ctx.auth.userId,
        [input.unitId],
        ({ unit, snapshot, pullRequest }) => ({
          id: unit.id,
          path: unit.path,
          startLine: unit.startLine,
          endLine: unit.endLine,
          changeType: unit.changeType,
          snapshotId: unit.snapshotId,
          unitStorage: snapshot.unitStorage,
          pullRequestId: pullRequest.id,
        }),
        { limit: 1 },
      );
      if (!unit) throw new TRPCError({ code: "NOT_FOUND" });

      const [comments, reviewJob, pathUnits] = await Promise.all([
        unitComments(ctx.db, unit),
        ctx.db.query.aiJobs.findFirst({
          columns: { id: true },
          // The run's `result` carries its summary, annotations, proposals and
          // concepts for the whole pull request, and this query re-runs on
          // every unit the reviewer opens, so the findings are cut out in
          // Postgres rather than deserialized per navigation.
          extras: {
            findings: sql<
              NonNullable<typeof aiJobs.$inferSelect.result>["findings"] | null
            >`${aiJobs.result} -> 'findings'`.as("findings"),
          },
          where: and(
            eq(aiJobs.pullRequestId, unit.pullRequestId),
            eq(aiJobs.snapshotId, unit.snapshotId),
            eq(aiJobs.userId, ctx.auth.userId),
            eq(aiJobs.agentVersion, CURRENT_AI_AGENT_VERSION),
            eq(aiJobs.kind, "review"),
            eq(aiJobs.status, "completed"),
            aiJobsAboutNoUnit(aiJobs),
          ),
          orderBy: [desc(aiJobs.createdAt)],
        }),
        loadSnapshotUnits(
          ctx.db,
          { snapshotId: unit.snapshotId, unitStorage: unit.unitStorage },
          {
            columns: {
              changeType: true,
              endLine: true,
              id: true,
              kind: true,
              relatedRanges: true,
              startLine: true,
            },
            paths: [unit.path],
            order: "none",
          },
        ),
      ]);
      const findings =
        reviewJob?.findings?.flatMap((finding, index) => {
          if (finding.path !== unit.path || finding.line === undefined)
            return [];
          const target = pathUnits
            .filter(
              (candidate) =>
                finding.line !== undefined &&
                reviewUnitContainsLine(candidate, finding.line),
            )
            .sort((left, right) => {
              const spanDifference =
                left.endLine -
                left.startLine -
                (right.endLine - right.startLine);
              if (spanDifference !== 0) return spanDifference;
              const leftRank =
                left.kind === "file" ? 2 : left.kind === "module" ? 1 : 0;
              const rightRank =
                right.kind === "file" ? 2 : right.kind === "module" ? 1 : 0;
              return leftRank - rightRank;
            })[0];
          return target?.id === unit.id
            ? [{ ...finding, index, aiJobId: reviewJob.id }]
            : [];
        }) ?? [];
      return {
        // Each comment names the unit as the request named it, row or
        // version, whichever revision's row it was written on.
        comments: comments.map((comment) => ({
          ...comment,
          unitId: input.unitId,
        })),
        findings,
      };
    }),

  deepReviewFindings: protectedProcedure
    .input(reviewWorkspaceSchema)
    .query(async ({ ctx, input }) => {
      // The snapshot is keyed on the id the authorization filters on, so it
      // reads nothing that lookup produces and shares its round trip.
      const [[accessible], snapshot] = await Promise.all([
        ctx.db
          .select({ id: pullRequests.id })
          .from(pullRequests)
          .innerJoin(
            repositories,
            eq(pullRequests.repositoryId, repositories.id),
          )
          .innerJoin(
            workspaceMembers,
            eq(repositories.workspaceId, workspaceMembers.workspaceId),
          )
          .where(accessiblePullRequest(ctx.auth.userId, input.pullRequestId))
          .limit(1),
        ctx.db.query.reviewSnapshots.findFirst({
          columns: { id: true },
          where: eq(reviewSnapshots.pullRequestId, input.pullRequestId),
          orderBy: [desc(reviewSnapshots.version)],
        }),
      ]);
      if (!accessible) throw new TRPCError({ code: "NOT_FOUND" });
      if (!snapshot) return null;

      // The same scope `ai.reviewStatus` resolves a run by, and the only one
      // the findings below inherit: a deep-review parent is the reviewer's own
      // run against this revision, and `parentJobId` excludes its children.
      const job = await ctx.db.query.aiJobs.findFirst({
        columns: {
          id: true,
          status: true,
          createdAt: true,
          completedAt: true,
          completionReason: true,
          deepReviewTerminalState: true,
          runFailureClass: true,
          error: true,
        },
        where: and(
          eq(aiJobs.pullRequestId, input.pullRequestId),
          eq(aiJobs.snapshotId, snapshot.id),
          eq(aiJobs.userId, ctx.auth.userId),
          eq(aiJobs.agentVersion, CURRENT_AI_AGENT_VERSION),
          eq(aiJobs.kind, "review"),
          aiJobsAboutNoUnit(aiJobs),
          isNull(aiJobs.parentJobId),
        ),
        orderBy: [desc(aiJobs.createdAt)],
      });
      if (!job) return null;
      return await deepReviewRunPayload(ctx.db, job);
    }),

  uploadCommentImage: protectedProcedure
    .input(uploadCommentImageSchema)
    .mutation(({ ctx, input }) =>
      uploadCommentImage(ctx.db, ctx.auth.userId, input),
    ),

  commentImageUploads: protectedProcedure
    .input(z.object({ pullRequestId: z.string().uuid() }))
    .query(({ ctx, input }) =>
      commentImageUploadSupport(ctx.db, ctx.auth.userId, input.pullRequestId),
    ),

  publishComment: protectedProcedure
    .input(publishReviewCommentSchema)
    .mutation(async ({ ctx, input }) => ({
      ...(await publishReviewComment(ctx.db, ctx.auth.userId, input)),
      // The unit is named as the request named it, row or version.
      unitId: input.unitId,
    })),

  replyToThread: protectedProcedure
    .input(replyToReviewThreadSchema)
    .mutation(async ({ ctx, input }) => {
      const { provider: listingProvider, scope } = await reviewThreadScope(
        ctx.db,
        ctx.auth.userId,
        input,
        "review-reply",
      );
      // The reply is recorded after the provider accepts it, so a retired
      // revision is refused before anything is posted.
      await ctx.db.transaction((tx) =>
        holdPublishedSnapshots(tx, [scope.snapshotId]),
      );
      try {
        const thread = await attachedProviderThread(
          listingProvider,
          scope,
          input,
        );
        const parentCommentExternalId = thread.comments[0]?.externalId;
        if (!parentCommentExternalId) {
          throw new TRPCError({
            code: "NOT_FOUND",
            message:
              "This provider conversation is no longer attached to the current review unit",
          });
        }
        const ledger = await publishedCommentLedger(
          ctx.db,
          commentLedgerScope(scope),
          thread,
          parentCommentExternalId,
        );
        const { provider, publishedAs } = await providerForReviewerWrite(
          ctx.db,
          scope.connection,
          ctx.auth.userId,
          ledger?.publishedAs,
        );
        const reply = await provider.replyToInlineThread({
          repositoryExternalId: scope.repositoryExternalId,
          pullRequestNumber: scope.pullRequestNumber,
          threadExternalId: thread.externalId,
          parentCommentExternalId,
          body: input.body,
        });
        // A reply opens no conversation, so this row exists to say who wrote
        // it. Without it the reply would be the one thing ReviewDuck posts
        // that any other member could rewrite or remove. The provider has
        // accepted the reply, so it is recorded even if retention retired the
        // revision meanwhile: refusing now would invite posting it twice. If
        // retention already removed the unit, the row would have gone with
        // it anyway.
        await ctx.db
          .insert(reviewComments)
          .values({
            unitId: scope.unitRowId,
            pullRequestId: scope.pullRequestId,
            path: scope.path,
            unitVersionId:
              scope.unitVersionId !== null
                ? scope.unitVersionId
                : unitVersionIdOfUnit(scope.unitRowId),
            userId: ctx.auth.userId,
            source: "user",
            body: input.body,
            line: thread.line,
            status: "published",
            publishedAs,
            providerCommentExternalId: ledgerReplyId(
              scope.connection.provider,
              thread.externalId,
              reply.externalId,
            ),
            publishedAt: new Date(),
          })
          .catch((cause: unknown) => {
            if (!isForeignKeyViolation(cause)) throw cause;
          });
        return reply;
      } catch (cause) {
        throw providerThreadError(scope.connection.provider, cause);
      }
    }),

  setThreadResolution: protectedProcedure
    .input(resolveReviewThreadSchema)
    .mutation(async ({ ctx, input }) => {
      const { provider, scope } = await reviewThreadScope(
        ctx.db,
        ctx.auth.userId,
        input,
        "review-resolve-thread",
      );
      try {
        const thread = await attachedProviderThread(provider, scope, input);
        await provider.setInlineThreadResolution({
          repositoryExternalId: scope.repositoryExternalId,
          pullRequestNumber: scope.pullRequestNumber,
          threadExternalId: thread.externalId,
          resolved: input.resolved,
        });
        return { resolved: input.resolved };
      } catch (cause) {
        throw providerThreadError(scope.connection.provider, cause);
      }
    }),

  editThreadComment: protectedProcedure
    .input(editReviewThreadCommentSchema)
    .mutation(async ({ ctx, input }) => {
      const { provider: listingProvider, scope } = await reviewThreadScope(
        ctx.db,
        ctx.auth.userId,
        input,
        "review-edit-comment",
      );
      try {
        const thread = await attachedProviderThread(
          listingProvider,
          scope,
          input,
        );
        const edited = thread.comments.find(
          ({ externalId }) => externalId === input.commentExternalId,
        );
        if (!edited) {
          throw new TRPCError({
            code: "NOT_FOUND",
            message: "That comment is no longer part of this conversation",
          });
        }
        const ledger = await assertCommentIsTheReviewersToChange(
          ctx.db,
          ctx.auth.userId,
          commentLedgerScope(scope),
          thread,
          input.commentExternalId,
        );
        const { provider } = await providerForReviewerWrite(
          ctx.db,
          scope.connection,
          ctx.auth.userId,
          ledger?.publishedAs,
        );
        await provider.editInlineComment({
          repositoryExternalId: scope.repositoryExternalId,
          pullRequestNumber: scope.pullRequestNumber,
          threadExternalId: thread.externalId,
          commentExternalId: input.commentExternalId,
          body: rewrittenProviderCommentBody(edited.body, input.body),
        });
        // The rewrite follows whichever key the ledger holds the comment
        // under, on whichever revision it was published from.
        await ctx.db
          .update(reviewComments)
          .set({ body: input.body })
          .where(
            publishedCommentRows(
              ctx.db,
              commentLedgerScope(scope),
              thread,
              input.commentExternalId,
            ),
          );
        return { edited: true };
      } catch (cause) {
        throw providerThreadError(scope.connection.provider, cause);
      }
    }),

  deleteThreadComment: protectedProcedure
    .input(reviewThreadCommentSchema)
    .mutation(async ({ ctx, input }) => {
      const { provider: listingProvider, scope } = await reviewThreadScope(
        ctx.db,
        ctx.auth.userId,
        input,
        "review-delete-comment",
      );
      try {
        const thread = await attachedProviderThread(
          listingProvider,
          scope,
          input,
        );
        if (
          !thread.comments.some(
            ({ externalId }) => externalId === input.commentExternalId,
          )
        ) {
          throw new TRPCError({
            code: "NOT_FOUND",
            message: "That comment is no longer part of this conversation",
          });
        }
        const ledger = await assertCommentIsTheReviewersToChange(
          ctx.db,
          ctx.auth.userId,
          commentLedgerScope(scope),
          thread,
          input.commentExternalId,
        );
        const { provider } = await providerForReviewerWrite(
          ctx.db,
          scope.connection,
          ctx.auth.userId,
          ledger?.publishedAs,
        );
        await provider.deleteInlineComment({
          repositoryExternalId: scope.repositoryExternalId,
          pullRequestNumber: scope.pullRequestNumber,
          threadExternalId: thread.externalId,
          commentExternalId: input.commentExternalId,
        });
        await forgetPublishedComments(
          ctx.db,
          commentLedgerScope(scope),
          thread,
          {
            conversationIds: [
              publishedCommentId(thread, input.commentExternalId),
            ],
            commentIds: [input.commentExternalId],
          },
        );
        return { deleted: 1 };
      } catch (cause) {
        throw providerThreadError(scope.connection.provider, cause);
      }
    }),

  deleteThread: protectedProcedure
    .input(reviewThreadSchema)
    .mutation(async ({ ctx, input }) => {
      const { provider: listingProvider, scope } = await reviewThreadScope(
        ctx.db,
        ctx.auth.userId,
        input,
        "review-delete-thread",
      );
      const thread = await attachedProviderThread(
        listingProvider,
        scope,
        input,
      ).catch((cause: unknown) => {
        throw providerThreadError(scope.connection.provider, cause);
      });
      // Deleting a conversation takes every comment in it, so each one has to
      // be the reviewer's to take before any write starts.
      const authored = [];
      for (const comment of thread.comments) {
        authored.push({
          comment,
          ledger: await assertCommentIsTheReviewersToChange(
            ctx.db,
            ctx.auth.userId,
            commentLedgerScope(scope),
            thread,
            comment.externalId,
          ),
        });
      }
      // Replies first: no provider lets the comment a conversation hangs
      // from leave while the conversation still holds answers to it.
      const ordered = [...authored].reverse();
      const removed: string[] = [];
      try {
        for (const { comment, ledger } of ordered) {
          const { provider } = await providerForReviewerWrite(
            ctx.db,
            scope.connection,
            ctx.auth.userId,
            ledger?.publishedAs,
          );
          await provider.deleteInlineComment({
            repositoryExternalId: scope.repositoryExternalId,
            pullRequestNumber: scope.pullRequestNumber,
            threadExternalId: thread.externalId,
            commentExternalId: comment.externalId,
          });
          removed.push(comment.externalId);
        }
      } catch (cause) {
        // A conversation is deleted one comment at a time, so a failure part
        // way through leaves comments already gone at the provider. The ledger
        // is what tells the reviewer a comment is still posted, so it gives the
        // conversation up as soon as the comment it hangs from has left.
        await forgetPublishedComments(
          ctx.db,
          commentLedgerScope(scope),
          thread,
          {
            conversationIds: removed.some(
              (externalId) =>
                publishedCommentId(thread, externalId) !== undefined,
            )
              ? [thread.externalId]
              : [],
            commentIds: removed,
          },
        );
        throw providerThreadError(scope.connection.provider, cause);
      }
      await forgetPublishedComments(ctx.db, commentLedgerScope(scope), thread, {
        conversationIds: [thread.externalId],
        commentIds: removed,
      });
      return { deleted: removed.length };
    }),

  beginSession: protectedProcedure
    .input(reviewWorkspaceSchema)
    .mutation(async ({ ctx, input }) => {
      const [accessible] = await ctx.db
        .select({ snapshotId: reviewSnapshots.id })
        .from(reviewSnapshots)
        .innerJoin(
          pullRequests,
          eq(reviewSnapshots.pullRequestId, pullRequests.id),
        )
        .innerJoin(repositories, eq(pullRequests.repositoryId, repositories.id))
        .innerJoin(
          workspaceMembers,
          eq(repositories.workspaceId, workspaceMembers.workspaceId),
        )
        .where(
          and(
            eq(pullRequests.id, input.pullRequestId),
            eq(workspaceMembers.userId, ctx.auth.userId),
          ),
        )
        .orderBy(desc(reviewSnapshots.version))
        .limit(1);
      if (!accessible) throw new TRPCError({ code: "NOT_FOUND" });
      return ctx.db.transaction(async (tx) => {
        await tx.execute(
          sql`select pg_advisory_xact_lock(hashtext(${`${accessible.snapshotId}:${ctx.auth.userId}:session`}))`,
        );
        const existing = await tx.query.reviewSessions.findFirst({
          where: and(
            eq(reviewSessions.pullRequestId, input.pullRequestId),
            eq(reviewSessions.snapshotId, accessible.snapshotId),
            eq(reviewSessions.userId, ctx.auth.userId),
            isNull(reviewSessions.completedAt),
          ),
        });
        if (existing) return existing;
        const [session] = await tx
          .insert(reviewSessions)
          .values({
            pullRequestId: input.pullRequestId,
            snapshotId: accessible.snapshotId,
            userId: ctx.auth.userId,
          })
          .returning();
        return session;
      });
    }),

  resolveImportLink: protectedProcedure
    .input(z.object({ url: z.string().min(1).max(4_096) }))
    .query(async ({ ctx, input }) => {
      const link = parsePullRequestLink(input.url);
      if (!link)
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "This is not a supported pull request URL.",
        });
      const accessible = await ctx.db
        .select({
          id: repositories.id,
          owner: repositories.owner,
          name: repositories.name,
          webUrl: repositories.webUrl,
          provider: providerConnections.provider,
        })
        .from(repositories)
        .innerJoin(
          workspaceMembers,
          eq(repositories.workspaceId, workspaceMembers.workspaceId),
        )
        .innerJoin(
          providerConnections,
          eq(repositories.connectionId, providerConnections.id),
        )
        .where(eq(workspaceMembers.userId, ctx.auth.userId));
      const matches = accessible.filter((repository) =>
        matchesPullRequestRepository(link, repository),
      );
      const repository = matches[0];
      if (!repository)
        throw new TRPCError({
          code: "NOT_FOUND",
          message:
            "This repository is not connected to a workspace you can access. Import it in Settings first.",
        });
      if (matches.length > 1)
        throw new TRPCError({
          code: "CONFLICT",
          message:
            "This repository is connected more than once. Open it from Settings to choose the connection to use.",
        });
      return {
        repositoryId: repository.id,
        repositoryName: `${repository.owner}/${repository.name}`,
        number: link.number,
        destination: await importLinkDestination(ctx.db, {
          repositoryId: repository.id,
          number: link.number,
        }),
      };
    }),

  sync: protectedProcedure
    .input(syncPullRequestSchema)
    .mutation(async ({ ctx, input }) => {
      await enforceRateLimit(
        ctx.db,
        `review-sync:${ctx.auth.userId}`,
        40,
        60_000,
      );
      const [access] = await ctx.db
        .select({
          id: repositories.id,
          workspaceId: repositories.workspaceId,
        })
        .from(repositories)
        .innerJoin(
          workspaceMembers,
          eq(repositories.workspaceId, workspaceMembers.workspaceId),
        )
        .where(
          and(
            eq(repositories.id, input.repositoryId),
            eq(workspaceMembers.userId, ctx.auth.userId),
          ),
        )
        .limit(1);
      if (!access) throw new TRPCError({ code: "NOT_FOUND" });
      await enforceRateLimit(
        ctx.db,
        `review-sync-resource:${ctx.auth.userId}:${input.repositoryId}`,
        20,
        60_000,
      );
      return startPullRequestSync(ctx.db, {
        workspaceId: access.workspaceId,
        repositoryId: access.id,
        pullRequestNumber: input.number,
        queue: {
          userId: ctx.auth.userId,
          source: "manual",
          explicit: true,
        },
        reviewer: true,
      });
    }),

  syncStatus: protectedProcedure
    .input(z.object({ syncId: z.string().uuid() }))
    .query(async ({ ctx, input }) => {
      const [sync] = await ctx.db
        .select({
          sync: syncRuns,
          providerRunId: workflowRuns.providerRunId,
          provider: providerConnections.provider,
        })
        .from(syncRuns)
        .innerJoin(
          workspaceMembers,
          eq(syncRuns.workspaceId, workspaceMembers.workspaceId),
        )
        .innerJoin(repositories, eq(syncRuns.repositoryId, repositories.id))
        .innerJoin(
          providerConnections,
          eq(repositories.connectionId, providerConnections.id),
        )
        .leftJoin(workflowRuns, eq(syncRuns.workflowRunId, workflowRuns.id))
        .where(
          and(
            eq(syncRuns.id, input.syncId),
            eq(workspaceMembers.userId, ctx.auth.userId),
          ),
        )
        .limit(1);
      if (!sync) throw new TRPCError({ code: "NOT_FOUND" });
      const pullRequest =
        sync.sync.status === "completed"
          ? await ctx.db.query.pullRequests.findFirst({
              where: and(
                eq(pullRequests.repositoryId, sync.sync.repositoryId),
                eq(pullRequests.number, sync.sync.pullRequestNumber),
              ),
              columns: { id: true },
            })
          : undefined;
      // The persisted error is the provider's raw text, so it reaches the
      // reviewer only as the same guidance the inbox shows for it.
      const failed = sync.sync.status === "failed";
      return {
        ...sync.sync,
        error: failed
          ? persistedSyncErrorMessage(sync.provider, sync.sync.error)
          : null,
        failureKind: failed
          ? classifyProviderFailureText(sync.sync.error ?? "")
          : null,
        providerRunId: sync.providerRunId,
        pullRequestId: pullRequest?.id ?? null,
      };
    }),

  activeSyncs: protectedProcedure.query(async ({ ctx }) =>
    ctx.db
      .select({
        id: syncRuns.id,
        repositoryId: syncRuns.repositoryId,
        pullRequestNumber: syncRuns.pullRequestNumber,
        status: syncRuns.status,
        progress: syncRuns.progress,
        createdAt: syncRuns.createdAt,
        startedAt: syncRuns.startedAt,
        repositoryOwner: repositories.owner,
        repositoryName: repositories.name,
        provider: providerConnections.provider,
        title: pullRequests.title,
      })
      .from(syncRuns)
      .innerJoin(repositories, eq(syncRuns.repositoryId, repositories.id))
      .innerJoin(
        providerConnections,
        eq(repositories.connectionId, providerConnections.id),
      )
      .leftJoin(
        pullRequests,
        and(
          eq(pullRequests.repositoryId, syncRuns.repositoryId),
          eq(pullRequests.number, syncRuns.pullRequestNumber),
        ),
      )
      .innerJoin(
        workspaceMembers,
        eq(syncRuns.workspaceId, workspaceMembers.workspaceId),
      )
      .where(
        and(
          eq(workspaceMembers.userId, ctx.auth.userId),
          inArray(syncRuns.status, ["queued", "running"]),
          // A run waiting for pushes to settle is not preparing anything yet,
          // and preparing the pull request by hand starts it at once.
          isNull(syncRuns.deferredUntil),
          // A terminal webhook can race a sync that was already starting. The
          // completed PR belongs in history, never back in review preparation.
          or(
            isNull(pullRequests.id),
            inArray(pullRequests.state, ["open", "draft"]),
          ),
        ),
      )
      .orderBy(desc(syncRuns.createdAt)),
  ),

  recentSyncFailures: protectedProcedure.query(async ({ ctx }) => {
    const rows = await ctx.db
      .select({
        id: syncRuns.id,
        repositoryId: syncRuns.repositoryId,
        pullRequestNumber: syncRuns.pullRequestNumber,
        status: syncRuns.status,
        progress: syncRuns.progress,
        createdAt: syncRuns.createdAt,
        completedAt: syncRuns.completedAt,
        repositoryOwner: repositories.owner,
        repositoryName: repositories.name,
        provider: providerConnections.provider,
        connectionUpdatedAt: providerConnections.updatedAt,
        title: pullRequests.title,
        error: syncRuns.error,
      })
      .from(syncRuns)
      .innerJoin(repositories, eq(syncRuns.repositoryId, repositories.id))
      .innerJoin(
        providerConnections,
        eq(repositories.connectionId, providerConnections.id),
      )
      .leftJoin(
        pullRequests,
        and(
          eq(pullRequests.repositoryId, syncRuns.repositoryId),
          eq(pullRequests.number, syncRuns.pullRequestNumber),
        ),
      )
      .innerJoin(
        workspaceMembers,
        eq(syncRuns.workspaceId, workspaceMembers.workspaceId),
      )
      .where(
        and(
          eq(workspaceMembers.userId, ctx.auth.userId),
          gte(syncRuns.createdAt, new Date(Date.now() - 24 * 60 * 60 * 1_000)),
          or(
            isNull(pullRequests.id),
            inArray(pullRequests.state, ["open", "draft"]),
          ),
        ),
      )
      .orderBy(desc(syncRuns.createdAt))
      .limit(100);

    const seenPullRequests = new Set<string>();
    const failures = [];
    for (const row of rows) {
      const key = `${row.repositoryId}:${row.pullRequestNumber}`;
      if (seenPullRequests.has(key)) continue;
      seenPullRequests.add(key);
      if (row.status !== "failed") continue;
      if (connectionUpdateResolvesSyncFailure(row, row.connectionUpdatedAt)) {
        continue;
      }
      failures.push({
        id: row.id,
        repositoryId: row.repositoryId,
        pullRequestNumber: row.pullRequestNumber,
        status: row.status,
        progress: row.progress,
        completedAt: row.completedAt,
        repositoryOwner: row.repositoryOwner,
        repositoryName: row.repositoryName,
        provider: row.provider,
        title: row.title,
        message: persistedSyncErrorMessage(row.provider, row.error),
        failureKind: classifyProviderFailureText(row.error ?? ""),
      });
      if (failures.length === RECENT_SYNC_FAILURE_LIMIT) break;
    }
    return failures;
  }),

  dismissSyncFailure: protectedProcedure
    .input(z.object({ syncId: z.string().uuid() }))
    .mutation(async ({ ctx, input }) => {
      // Dismissing ends the failed run as cancelled: the inbox lists only a
      // pull request's latest failed run, and the error stays for diagnosis.
      const [dismissed] = await ctx.db
        .update(syncRuns)
        .set({ status: "cancelled" })
        .where(
          and(
            eq(syncRuns.id, input.syncId),
            eq(syncRuns.status, "failed"),
            inArray(
              syncRuns.workspaceId,
              ctx.db
                .select({ id: workspaceMembers.workspaceId })
                .from(workspaceMembers)
                .where(eq(workspaceMembers.userId, ctx.auth.userId)),
            ),
          ),
        )
        .returning({ id: syncRuns.id });
      if (!dismissed) throw new TRPCError({ code: "NOT_FOUND" });
      return dismissed;
    }),

  cancelSync: protectedProcedure
    .input(z.object({ syncId: z.string().uuid() }))
    .mutation(async ({ ctx, input }) => {
      const [sync] = await ctx.db
        .select({ id: syncRuns.id })
        .from(syncRuns)
        .innerJoin(
          workspaceMembers,
          eq(syncRuns.workspaceId, workspaceMembers.workspaceId),
        )
        .where(
          and(
            eq(syncRuns.id, input.syncId),
            eq(workspaceMembers.userId, ctx.auth.userId),
          ),
        )
        .limit(1);
      if (!sync) throw new TRPCError({ code: "NOT_FOUND" });
      // Only a run still waiting, starting or analyzing is cancelled; one
      // that has already ended keeps its outcome.
      const [cancelled] = await ctx.db
        .update(syncRuns)
        .set({
          status: "cancelled",
          completedAt: new Date(),
          deferredUntil: null,
        })
        .where(
          and(
            eq(syncRuns.id, input.syncId),
            inArray(syncRuns.status, ["queued", "running"]),
          ),
        )
        .returning({ workflowRunId: syncRuns.workflowRunId });
      if (!cancelled) {
        const [ended] = await ctx.db
          .select({ status: syncRuns.status })
          .from(syncRuns)
          .where(eq(syncRuns.id, input.syncId))
          .limit(1);
        if (!ended) throw new TRPCError({ code: "NOT_FOUND" });
        return { status: ended.status };
      }
      try {
        // The workflow linked when the cancel took effect. One linked later
        // finds the run cancelled before it analyzes anything.
        const workflow = cancelled.workflowRunId
          ? await ctx.db.query.workflowRuns.findFirst({
              columns: { providerRunId: true },
              where: eq(workflowRuns.id, cancelled.workflowRunId),
            })
          : undefined;
        if (workflow) await cancelWorkflowRun(ctx.db, workflow.providerRunId);
      } finally {
        await settleQuietly(ctx.db, input.syncId);
      }
      return { status: "cancelled" as const };
    }),

  improveConceptGrouping: protectedProcedure
    .input(improveConceptGroupingSchema)
    .mutation(async ({ ctx, input }) => {
      await enforceRateLimit(
        ctx.db,
        `semantic-clustering:${ctx.auth.userId}`,
        5,
        60 * 60_000,
      );
      try {
        const planTier = managedAiPlanTier((feature) =>
          ctx.auth.has({ feature }),
        );
        return await proposeSemanticConceptLayout(ctx.db, {
          ...input,
          userId: ctx.auth.userId,
          subscribed: planTier !== "free",
          planTier,
        });
      } catch (cause) {
        console.error("Semantic review grouping failed", cause);
        throw new TRPCError({
          code: "BAD_REQUEST",
          message:
            cause instanceof Error &&
            [
              "The review concept layout changed or is locked",
              "A newer personal review concept layout is active",
              "AI grouping did not return a complete review partition",
              SEMANTIC_CLUSTER_TOO_LARGE,
              SEMANTIC_CLUSTER_TIMED_OUT,
            ].includes(cause.message)
              ? cause.message
              : "AI could not improve this grouping. The current layout was not changed.",
        });
      }
    }),

  replacePersonalConceptLayout: protectedProcedure
    .input(replacePersonalConceptLayoutSchema)
    .mutation(async ({ ctx, input }) => {
      await enforceRateLimit(
        ctx.db,
        `concept-layout:${ctx.auth.userId}`,
        60,
        60_000,
      );
      return ctx.db.transaction(async (tx) => {
        await lockConceptLayoutScope(tx, ctx.auth.userId, input.snapshotId);
        const [found] = await tx
          .select({
            id: reviewSnapshots.id,
            createdAt: reviewSnapshots.createdAt,
            repositoryId: pullRequests.repositoryId,
            number: pullRequests.number,
            externalId: pullRequests.externalId,
          })
          .from(reviewSnapshots)
          .innerJoin(
            pullRequests,
            eq(reviewSnapshots.pullRequestId, pullRequests.id),
          )
          .innerJoin(
            repositories,
            eq(pullRequests.repositoryId, repositories.id),
          )
          .innerJoin(
            workspaceMembers,
            eq(repositories.workspaceId, workspaceMembers.workspaceId),
          )
          .where(
            and(
              eq(reviewSnapshots.id, input.snapshotId),
              eq(pullRequests.id, input.pullRequestId),
              eq(reviewSnapshots.headSha, pullRequests.headSha),
              eq(reviewSnapshots.baseSha, pullRequests.baseSha),
              eq(workspaceMembers.userId, ctx.auth.userId),
            ),
          )
          .limit(1);
        if (!found) throw new TRPCError({ code: "NOT_FOUND" });
        // Whether the snapshot names its units by version is read while
        // publication and the unit storage backfill are held off, so the
        // concepts below are written in the storage the snapshot keeps.
        await holdSnapshotPublication(tx, [found]);
        const [stored] = await tx
          .select({ unitStorage: reviewSnapshots.unitStorage })
          .from(reviewSnapshots)
          .where(eq(reviewSnapshots.id, found.id));
        if (!stored) throw new TRPCError({ code: "NOT_FOUND" });
        const snapshot = { ...found, unitStorage: stored.unitStorage };
        if (
          await hasSignOffSinceSnapshot(tx, ctx.auth.userId, {
            ...snapshot,
            pullRequestId: input.pullRequestId,
          })
        ) {
          throw new TRPCError({
            code: "PRECONDITION_FAILED",
            message:
              "Concept grouping is locked after the first sign-off on this revision.",
          });
        }
        const layouts = await tx
          .select()
          .from(reviewConceptLayouts)
          .where(
            and(
              eq(reviewConceptLayouts.snapshotId, snapshot.id),
              or(
                eq(reviewConceptLayouts.userId, ctx.auth.userId),
                isNull(reviewConceptLayouts.userId),
              ),
            ),
          );
        const personal = layouts.find(
          ({ userId }) => userId === ctx.auth.userId,
        );
        const baseline = layouts.find(({ userId }) => userId === null);
        const active = personal ?? baseline;
        if (!active || active.version !== input.expectedVersion) {
          throw new TRPCError({
            code: "CONFLICT",
            message: "The review concept layout changed. Reload and try again.",
          });
        }
        if (personal?.lockedAt) {
          throw new TRPCError({
            code: "PRECONDITION_FAILED",
            message:
              "Concept grouping is locked after the first sign-off on this revision.",
          });
        }
        const units = await loadSnapshotUnits(
          tx,
          { snapshotId: snapshot.id, unitStorage: snapshot.unitStorage },
          {
            columns: {
              id: true,
              stableKey: true,
              path: true,
              changedLineCount: true,
              reviewOrder: true,
            },
            include: "reviewable",
            order: "none",
          },
        );
        // Membership rows name `review_unit` rows, and a snapshot published
        // as versions alone has none and records membership in its version
        // arrays only. Read from versions, the units are versions, so their
        // rows are found by stable key, and a row id a client still holds
        // names the same unit.
        const readsVersions = readsUnitVersions(snapshot);
        const withRows = hasUnitRows(snapshot);
        const unitRows = !withRows
          ? []
          : readsVersions
            ? await loadSnapshotUnits(
                tx,
                { snapshotId: snapshot.id },
                {
                  columns: { id: true, stableKey: true },
                  include: "reviewable",
                  order: "none",
                  readFrom: "rows",
                },
              )
            : units;
        const rowIdByKey = new Map(
          unitRows.map(({ id, stableKey }) => [stableKey, id]),
        );
        const byId = new Map(units.map((unit) => [unit.id, unit]));
        const unitByKey = new Map(units.map((unit) => [unit.stableKey, unit]));
        for (const row of unitRows) {
          const unit = unitByKey.get(row.stableKey);
          if (unit && !byId.has(row.id)) byId.set(row.id, unit);
        }
        // An id of another snapshot's unit, a row or a version, as a stored
        // AI grouping can hold, names this snapshot's unit with the same
        // stable key.
        const unnamed = input.concepts
          .flatMap(({ memberUnitIds }) => memberUnitIds)
          .filter((id) => !byId.has(id));
        for (const [id, stableKey] of await stableKeysOfNamedUnits(
          tx,
          input.pullRequestId,
          unnamed,
        )) {
          const unit = unitByKey.get(stableKey);
          if (unit) byId.set(id, unit);
        }
        const seen = new Set<string>();
        for (const concept of input.concepts) {
          const members = concept.memberUnitIds.map((id) => {
            const unit = byId.get(id);
            if (!unit) {
              throw new TRPCError({
                code: "BAD_REQUEST",
                message: `Unknown review unit ${id}`,
              });
            }
            if (seen.has(unit.id)) {
              throw new TRPCError({
                code: "BAD_REQUEST",
                message: "A review unit can appear in only one concept.",
              });
            }
            seen.add(unit.id);
            return unit;
          });
          const files = new Set(members.map(({ path }) => path)).size;
          const changedLines = members.reduce(
            (total, unit) => total + unit.changedLineCount,
            0,
          );
          if (
            members.length > 1 &&
            (files > MAX_CONCEPT_FILES ||
              changedLines > MAX_CONCEPT_CHANGED_LINES)
          ) {
            throw new TRPCError({
              code: "BAD_REQUEST",
              message: `Concepts are limited to ${MAX_CONCEPT_FILES} files and ${MAX_CONCEPT_CHANGED_LINES} changed lines.`,
            });
          }
        }
        if (seen.size !== units.length) {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message:
              "Every atomic review unit must belong to exactly one concept.",
          });
        }
        const nextVersion = active.version + 1;
        let layoutId: string;
        if (personal) {
          // A layout based on another shows that layout's concepts until the
          // reviewer regroups; the grouping written below is its own.
          const [updated] = await tx
            .update(reviewConceptLayouts)
            .set({
              source: input.source,
              version: nextVersion,
              baseLayoutId: null,
            })
            .where(
              and(
                eq(reviewConceptLayouts.id, personal.id),
                eq(reviewConceptLayouts.version, input.expectedVersion),
                isNull(reviewConceptLayouts.lockedAt),
              ),
            )
            .returning({ id: reviewConceptLayouts.id });
          if (!updated) {
            throw new TRPCError({
              code: "CONFLICT",
              message:
                "The review concept layout changed. Reload and try again.",
            });
          }
          layoutId = updated.id;
          await tx
            .delete(reviewConcepts)
            .where(eq(reviewConcepts.layoutId, layoutId));
        } else {
          const [created] = await tx
            .insert(reviewConceptLayouts)
            .values({
              snapshotId: snapshot.id,
              userId: ctx.auth.userId,
              source: input.source,
              version: nextVersion,
            })
            .returning({ id: reviewConceptLayouts.id });
          if (!created)
            throw new Error("Personal concept layout was not saved");
          layoutId = created.id;
        }
        const definitions = input.concepts
          .map((concept) => {
            const members = concept.memberUnitIds
              .map((id) => byId.get(id))
              .filter((unit): unit is (typeof units)[number] => Boolean(unit))
              .sort(
                (left, right) =>
                  left.reviewOrder - right.reviewOrder ||
                  left.stableKey.localeCompare(right.stableKey),
              );
            const changedLineCount = members.reduce(
              (total, unit) => total + unit.changedLineCount,
              0,
            );
            return {
              stableKey: `concept:${sha256(
                members
                  .map(({ stableKey }) => stableKey)
                  .sort()
                  .join("\0"),
              )}`,
              title: concept.title,
              rationale: concept.rationale,
              reviewOrder: Math.min(
                ...members.map(({ reviewOrder }) => reviewOrder),
              ),
              changedLineCount,
              fileCount: new Set(members.map(({ path }) => path)).size,
              oversized:
                members.length === 1 &&
                changedLineCount > MAX_CONCEPT_CHANGED_LINES,
              memberUnitIds: members.map(({ id }) => id),
              memberStableKeys: members.map(({ stableKey }) => stableKey),
            };
          })
          .sort(
            (left, right) =>
              left.reviewOrder - right.reviewOrder ||
              left.stableKey.localeCompare(right.stableKey),
          );
        const atomicDependencies = await loadSnapshotDependencies(
          tx,
          snapshot.id,
        );
        const conceptKeyByUnit = new Map(
          definitions.flatMap((definition) =>
            definition.memberUnitIds.map(
              (unitId) => [unitId, definition.stableKey] as const,
            ),
          ),
        );
        const dependencyKeys = new Map<string, Set<string>>();
        for (const dependency of atomicDependencies.edges()) {
          const conceptKey = conceptKeyByUnit.get(dependency.unitId);
          const dependencyKey = conceptKeyByUnit.get(dependency.dependencyId);
          if (!conceptKey || !dependencyKey || conceptKey === dependencyKey) {
            continue;
          }
          dependencyKeys.set(
            conceptKey,
            (dependencyKeys.get(conceptKey) ?? new Set()).add(dependencyKey),
          );
        }
        // Grouping can invert the atomic review order, so emit dependencies
        // ahead of their dependents exactly as the deterministic layout does.
        const definitionByKey = new Map(
          definitions.map((definition) => [definition.stableKey, definition]),
        );
        const emitted = new Set<string>();
        const visiting = new Set<string>();
        const ordered: typeof definitions = [];
        /** Emits dependencies before the dependent concept, condensing cycles safely. */
        const visit = (definition: (typeof definitions)[number]) => {
          if (
            emitted.has(definition.stableKey) ||
            visiting.has(definition.stableKey)
          ) {
            return;
          }
          visiting.add(definition.stableKey);
          [...(dependencyKeys.get(definition.stableKey) ?? [])]
            .map((key) => definitionByKey.get(key))
            .filter((value): value is (typeof definitions)[number] =>
              Boolean(value),
            )
            .sort(
              (left, right) =>
                left.reviewOrder - right.reviewOrder ||
                left.stableKey.localeCompare(right.stableKey),
            )
            .forEach(visit);
          visiting.delete(definition.stableKey);
          emitted.add(definition.stableKey);
          ordered.push(definition);
        };
        for (const definition of definitions) visit(definition);
        const versionIdByKey =
          readsVersions || snapshot.unitStorage === 1
            ? undefined
            : await unitVersionIdsByStableKey(
                tx,
                snapshot.id,
                units.map(({ path }) => path),
              );
        const createdConcepts = await tx
          .insert(reviewConcepts)
          .values(
            ordered.map((concept, reviewOrder) => ({
              layoutId,
              stableKey: concept.stableKey,
              title: concept.title,
              rationale: concept.rationale,
              reviewOrder,
              changedLineCount: concept.changedLineCount,
              fileCount: concept.fileCount,
              oversized: concept.oversized,
              memberUnitIds: readsVersions
                ? concept.memberUnitIds
                : versionIdByKey
                  ? concept.memberStableKeys.map((stableKey) => {
                      const versionId = versionIdByKey.get(stableKey);
                      if (!versionId) {
                        throw new Error(
                          `Review unit ${stableKey} has no version in its snapshot`,
                        );
                      }
                      return versionId;
                    })
                  : null,
            })),
          )
          .returning({
            id: reviewConcepts.id,
            stableKey: reviewConcepts.stableKey,
          });
        const conceptByKey = new Map(
          createdConcepts.map((concept) => [concept.stableKey, concept]),
        );
        const memberRows = withRows
          ? ordered.flatMap((definition) => {
              const concept = conceptByKey.get(definition.stableKey);
              if (!concept) return [];
              return definition.memberStableKeys.map(
                (stableKey, memberOrder) => {
                  const unitId = rowIdByKey.get(stableKey);
                  if (!unitId) {
                    throw new Error(`Review unit ${stableKey} has no row`);
                  }
                  return {
                    layoutId,
                    conceptId: concept.id,
                    unitId,
                    snapshotId: snapshot.id,
                    memberOrder,
                  };
                },
              );
            })
          : [];
        if (memberRows.length > 0) {
          await tx.insert(reviewConceptMembers).values(memberRows);
        }
        const collapsedDependencies = [...dependencyKeys].flatMap(
          ([conceptKey, dependsOn]) => {
            const concept = conceptByKey.get(conceptKey);
            if (!concept) return [];
            return [...dependsOn].flatMap((key) => {
              const dependency = conceptByKey.get(key);
              return dependency
                ? [
                    {
                      layoutId,
                      conceptId: concept.id,
                      dependencyId: dependency.id,
                    },
                  ]
                : [];
            });
          },
        );
        if (collapsedDependencies.length > 0) {
          await tx
            .insert(reviewConceptDependencies)
            .values(collapsedDependencies);
        }
        return { layoutId, version: nextVersion, source: input.source };
      });
    }),

  signOffConcept: protectedProcedure
    .input(signOffConceptSchema)
    .mutation(async ({ ctx, input }) =>
      reviewStatsTransaction(ctx.db, ctx.auth.userId, async (tx) => {
        const snapshotId = await conceptLayoutSnapshotId(tx, input.layoutId);
        await lockConceptLayoutScope(tx, ctx.auth.userId, snapshotId);
        const concept = await conceptMembersForMutation(
          tx,
          ctx.auth.userId,
          input,
          { allowHistorical: true },
        );
        const waiting = await waitingUnits(
          tx,
          ctx.auth.userId,
          concept.members.map((member) => ({
            ...member,
            pullRequestId: concept.pullRequestId,
          })),
          { limit: 1 },
        );
        if (waiting.length > 0) {
          throw new TRPCError({
            code: "PRECONDITION_FAILED",
            message:
              "This concept is waiting for a provider response and cannot be signed off yet.",
          });
        }
        const complexity = concept.members.reduce(
          (total, member) => total + Math.max(1, member.complexity),
          0,
        );
        let allocated = 0;
        const memberInputs = concept.members.map((member, index) => {
          const durationSeconds =
            index === concept.members.length - 1
              ? input.durationSeconds - allocated
              : Math.floor(
                  (input.durationSeconds * Math.max(1, member.complexity)) /
                    complexity,
                );
          allocated += durationSeconds;
          return {
            unitId: member.id,
            sessionId: input.sessionId,
            note: input.note,
            durationSeconds,
          };
        });
        const outcomes = await persistSignOffs(
          tx,
          ctx.auth.userId,
          memberInputs,
          { rows: true, snapshotId: concept.snapshotId },
        );
        const writes: PersistedSignOff[] = [];
        for (const { unitId } of memberInputs) {
          const outcome = outcomes.get(unitId);
          if (!outcome) throw new TRPCError({ code: "NOT_FOUND" });
          if (!outcome.ok) throw signOffFailure(outcome);
          writes.push(outcome.write);
        }
        await finalizeSignOffs(tx, ctx.auth.userId, writes);
        await lockConceptLayoutForReviewer(tx, ctx.auth.userId, concept);
        return {
          conceptId: concept.conceptId,
          signedUnitIds: await clientIdsOfRows(
            tx,
            writes.map(({ unitId }) => unitId),
          ),
        };
      }),
    ),

  unreviewConcept: protectedProcedure
    .input(unreviewConceptSchema)
    .mutation(async ({ ctx, input }) =>
      reviewStatsTransaction(ctx.db, ctx.auth.userId, async (tx) => {
        const snapshotId = await conceptLayoutSnapshotId(tx, input.layoutId);
        await lockConceptLayoutScope(tx, ctx.auth.userId, snapshotId);
        await assertSnapshotIsCurrent(
          tx,
          snapshotId,
          "Synchronize the pull request before undoing this concept",
        );
        const concept = await conceptMembersForMutation(
          tx,
          ctx.auth.userId,
          input,
        );
        // Take back the copies of these reviews on earlier snapshots too.
        const active = await withdrawSignOffs(
          tx,
          ctx.auth.userId,
          concept.members.map(({ id }) => id),
        );
        if (active.length === 0) return { unreviewed: false, unitIds: [] };
        if (input.sessionId) {
          const session = await tx.query.reviewSessions.findFirst({
            where: and(
              eq(reviewSessions.id, input.sessionId),
              eq(reviewSessions.userId, ctx.auth.userId),
              eq(reviewSessions.snapshotId, concept.snapshotId),
            ),
          });
          if (session) {
            const inSession = active.filter(
              ({ signedOffAt }) => signedOffAt >= session.startedAt,
            );
            const experience = inSession.reduce(
              (total, signOff) =>
                total +
                reviewExperience(signOff.complexity, signOff.durationSeconds),
              0,
            );
            await tx
              .update(reviewSessions)
              .set({
                reviewedUnits: sql`greatest(${reviewSessions.reviewedUnits} - ${inSession.length}, 0)`,
                experienceAwarded: sql`greatest(${reviewSessions.experienceAwarded} - ${experience}, 0)`,
                completedAt: null,
              })
              .where(eq(reviewSessions.id, session.id));
          }
        }
        return {
          unreviewed: true,
          unitIds: await clientIdsOfRows(
            tx,
            active.map(({ unitId }) => unitId),
          ),
        };
      }),
    ),

  signOffFile: protectedProcedure
    .input(reviewFileActionSchema)
    .mutation(async ({ ctx, input }) =>
      reviewStatsTransaction(ctx.db, ctx.auth.userId, async (tx) => {
        const file = await currentSnapshotFileForMember(
          tx,
          ctx.auth.userId,
          input.snapshotFileId,
          { allowHistorical: true },
        );
        if (!file) throw new TRPCError({ code: "NOT_FOUND" });
        // Members as the client names them: versions, signed off and waited
        // on by their code, when the snapshot is read from versions.
        const members = await loadSnapshotUnits(
          tx,
          { snapshotFileId: file.id },
          { include: "reviewable" },
        );
        if (members.length === 0) {
          throw new TRPCError({
            code: "PRECONDITION_FAILED",
            message: "This file has no semantic review units to sign off",
          });
        }
        await tx.execute(
          sql`select pg_advisory_xact_lock(hashtext(${`review-signoffs:${file.pullRequestId}:${ctx.auth.userId}`}))`,
        );
        const memberCodes = members.map((member) => ({
          ...member,
          pullRequestId: file.pullRequestId,
          unitStorage: file.unitStorage,
        }));
        const [waits, active] = await Promise.all([
          waitingUnits(tx, ctx.auth.userId, memberCodes),
          activeSignOffsOfUnits(tx, ctx.auth.userId, memberCodes),
        ]);
        const skippedIds = new Set([
          ...waits,
          ...active.map(({ unitId }) => unitId),
        ]);
        const outstanding = members.filter(
          (member) => !skippedIds.has(member.id),
        );
        if (outstanding.length === 0) {
          throw new TRPCError({
            code: "PRECONDITION_FAILED",
            message: "This file has no outstanding review units to sign off",
          });
        }
        const complexity = outstanding.reduce(
          (total, member) => total + Math.max(1, member.complexity),
          0,
        );
        let allocated = 0;
        const memberInputs = outstanding.map((member, index) => {
          const durationSeconds =
            index === outstanding.length - 1
              ? input.durationSeconds - allocated
              : Math.floor(
                  (input.durationSeconds * Math.max(1, member.complexity)) /
                    complexity,
                );
          allocated += durationSeconds;
          return {
            unitId: member.id,
            sessionId: input.sessionId,
            durationSeconds,
          };
        });
        const outcomes = await persistSignOffs(
          tx,
          ctx.auth.userId,
          memberInputs,
          { snapshotId: file.snapshotId },
        );
        const writes: PersistedSignOff[] = [];
        for (const { unitId } of memberInputs) {
          const outcome = outcomes.get(unitId);
          if (!outcome) throw new TRPCError({ code: "NOT_FOUND" });
          if (!outcome.ok) throw signOffFailure(outcome);
          writes.push(outcome.write);
        }
        await finalizeSignOffs(tx, ctx.auth.userId, writes);
        return {
          snapshotFileId: file.id,
          signedUnitIds: writes
            .filter((write) => write.added)
            .map(({ input }) => input.unitId),
        };
      }),
    ),

  unreviewFile: protectedProcedure
    .input(unreviewFileSchema)
    .mutation(async ({ ctx, input }) =>
      reviewStatsTransaction(ctx.db, ctx.auth.userId, async (tx) => {
        const file = await currentSnapshotFileForMember(
          tx,
          ctx.auth.userId,
          input.snapshotFileId,
        );
        if (!file) throw new TRPCError({ code: "NOT_FOUND" });
        const members = await loadSnapshotUnits(
          tx,
          { snapshotFileId: file.id },
          {
            columns: {
              id: true,
              stableKey: true,
              semanticHash: true,
              complexity: true,
            },
            include: "reviewable",
            order: "none",
          },
        );
        if (members.length === 0) {
          return { snapshotFileId: file.id, unreviewedUnitIds: [] };
        }
        await tx.execute(
          sql`select pg_advisory_xact_lock(hashtext(${`review-signoffs:${file.pullRequestId}:${ctx.auth.userId}`}))`,
        );
        await holdSnapshotPublication(tx, [file]);
        // A member read from versions is signed off by a review of its code,
        // wherever it was written; one read from rows by a review on its row.
        const complexityOf = new Map(
          members.map(({ id, complexity }) => [id, complexity]),
        );
        const active = [
          ...new Map(
            (
              await activeSignOffsOfUnits(
                tx,
                ctx.auth.userId,
                members.map((member) => ({
                  ...member,
                  pullRequestId: file.pullRequestId,
                  unitStorage: file.unitStorage,
                })),
              )
            )
              .toReversed()
              .map(({ unitId, signOff }) => [
                unitId,
                {
                  unitId,
                  signedOffAt: signOff.signedOffAt,
                  durationSeconds: signOff.durationSeconds,
                  complexity: complexityOf.get(unitId) ?? 0,
                },
              ]),
          ).values(),
        ];
        if (active.length === 0) {
          return { snapshotFileId: file.id, unreviewedUnitIds: [] };
        }
        // Taking a file back withdraws every revision's sign-off of its
        // units: by their stable keys when the snapshot is read from
        // versions, through every revision's units with those keys when it
        // is read from rows.
        const stableKeys = members.map(({ stableKey }) => stableKey);
        const withdrawn = readsUnitVersions(file)
          ? await invalidateSignOffsOnStableKeys(
              tx,
              ctx.auth.userId,
              file.pullRequestId,
              stableKeys,
            )
          : await tx
              .update(signOffs)
              .set({ invalidatedAt: new Date() })
              .where(
                and(
                  eq(signOffs.userId, ctx.auth.userId),
                  isNull(signOffs.invalidatedAt),
                  inArray(
                    signOffs.unitId,
                    (
                      await unitsWithStableKeys(tx, [
                        { pullRequestId: file.pullRequestId, stableKeys },
                      ])
                    ).map(({ id }) => id),
                  ),
                ),
              )
              .returning({ id: signOffs.id });
        recordSignOffChanges(tx, { removed: withdrawn.map(({ id }) => id) });
        if (input.sessionId) {
          const session = await tx.query.reviewSessions.findFirst({
            where: and(
              eq(reviewSessions.id, input.sessionId),
              eq(reviewSessions.userId, ctx.auth.userId),
              eq(reviewSessions.snapshotId, file.snapshotId),
            ),
          });
          if (session) {
            const inSession = active.filter(
              ({ signedOffAt }) => signedOffAt >= session.startedAt,
            );
            const experience = inSession.reduce(
              (total, signOff) =>
                total +
                reviewExperience(signOff.complexity, signOff.durationSeconds),
              0,
            );
            await tx
              .update(reviewSessions)
              .set({
                reviewedUnits: sql`greatest(${reviewSessions.reviewedUnits} - ${inSession.length}, 0)`,
                experienceAwarded: sql`greatest(${reviewSessions.experienceAwarded} - ${experience}, 0)`,
                completedAt: null,
              })
              .where(eq(reviewSessions.id, session.id));
          }
        }
        return {
          snapshotFileId: file.id,
          unreviewedUnitIds: active.map(({ unitId }) => unitId),
        };
      }),
    ),

  signOff: protectedProcedure
    .input(signOffSchema)
    .mutation(async ({ ctx, input }) =>
      reviewStatsTransaction(ctx.db, ctx.auth.userId, async (tx) => {
        const outcome = (
          await persistSignOffs(tx, ctx.auth.userId, [input])
        ).get(input.unitId);
        if (!outcome) throw new TRPCError({ code: "NOT_FOUND" });
        if (!outcome.ok) throw signOffFailure(outcome);
        await finalizeSignOffs(tx, ctx.auth.userId, [outcome.write]);
        // The unit is named as the request named it, row or version.
        return { ...outcome.write.signOff, unitId: input.unitId };
      }),
    ),

  signOffBatch: protectedProcedure
    .input(signOffBatchSchema)
    .mutation(async ({ ctx, input }) =>
      reviewStatsTransaction(ctx.db, ctx.auth.userId, async (tx) => {
        const writes: PersistedSignOff[] = [];
        const results = new Map<
          string,
          | { ok: true; unitId: string }
          | {
              code: "CONFLICT" | "NOT_FOUND";
              message: string;
              ok: false;
              unitId: string;
            }
        >();
        const ordered = [...input.signOffs].sort((left, right) =>
          left.unitId.localeCompare(right.unitId),
        );
        const outcomes = await persistSignOffs(tx, ctx.auth.userId, ordered);
        for (const { unitId } of ordered) {
          const outcome = outcomes.get(unitId);
          if (!outcome) continue;
          if (outcome.ok) {
            writes.push(outcome.write);
            results.set(unitId, { ok: true, unitId });
            continue;
          }
          results.set(unitId, {
            code: outcome.code,
            // A rejected unit reports the message its own mutation would raise.
            message: outcome.message ?? outcome.code,
            ok: false,
            unitId,
          });
        }
        await finalizeSignOffs(tx, ctx.auth.userId, writes);
        return input.signOffs.map(
          ({ unitId }) =>
            results.get(unitId) ?? {
              code: "NOT_FOUND" as const,
              message: "The review unit could not be saved",
              ok: false as const,
              unitId,
            },
        );
      }),
    ),

  unreview: protectedProcedure
    .input(unreviewSchema)
    .mutation(async ({ ctx, input }) =>
      reviewStatsTransaction(ctx.db, ctx.auth.userId, async (tx) => {
        const outcome = (
          await persistUnreviews(tx, ctx.auth.userId, [input])
        ).get(input.unitId);
        if (!outcome?.ok) {
          throw new TRPCError({
            code: outcome?.code ?? "NOT_FOUND",
            message: outcome?.message,
          });
        }
        await finalizeUnreviews(
          tx,
          ctx.auth.userId,
          outcome.unreviewed ? [outcome.write] : [],
        );
        return { unreviewed: outcome.unreviewed };
      }),
    ),

  unreviewBatch: protectedProcedure
    .input(unreviewBatchSchema)
    .mutation(async ({ ctx, input }) =>
      reviewStatsTransaction(ctx.db, ctx.auth.userId, async (tx) => {
        const outcomes = await persistUnreviews(
          tx,
          ctx.auth.userId,
          input.undos,
        );
        await finalizeUnreviews(
          tx,
          ctx.auth.userId,
          [...outcomes.values()].flatMap((outcome) =>
            outcome.ok && outcome.unreviewed ? [outcome.write] : [],
          ),
        );
        return input.undos.map(({ unitId }) => {
          const outcome = outcomes.get(unitId);
          if (!outcome) {
            return {
              code: "NOT_FOUND" as const,
              message: "The review unit could not be returned",
              ok: false as const,
              unitId,
            };
          }
          return outcome.ok
            ? {
                ok: true as const,
                unitId,
                unreviewed: outcome.unreviewed,
              }
            : outcome;
        });
      }),
    ),

  gamification: protectedProcedure.query(async ({ ctx }) => {
    const [user, totals] = await Promise.all([
      ctx.db.query.users.findFirst({
        where: eq(users.id, ctx.auth.userId),
      }),
      lifetimeReviewTotals(ctx.db, ctx.auth.userId),
    ]);
    return {
      currentStreak: activeReviewStreak(
        user?.currentStreak ?? 0,
        user?.lastReviewDate,
      ),
      longestStreak: user?.longestStreak ?? 0,
      experiencePoints: user?.experiencePoints ?? 0,
      totalSignOffs: totals.reviews,
      reviewSeconds: totals.reviewSeconds,
      reviewDays: totals.reviewDays,
    };
  }),
});
