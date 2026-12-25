import { and, desc, eq, gte, inArray, ne } from "drizzle-orm";
import {
  localAiConfigurations,
  providerConnections,
  pullRequests,
  repositories,
  repositoryBranchMonitors,
  signOffs,
  users,
  workspaceMembers,
} from "@/drizzle/schema";
import { activeReviewStreak } from "~/lib/review-streak";
import { canAdministerWorkspace } from "~/lib/workspace-roles";
import { isLocalDeployment } from "~/server/deployment";
import {
  currentWorkspace,
  ensureCurrentWorkspace,
} from "~/server/workspaces/service";
import { createTRPCRouter, protectedProcedure } from "../trpc";

/** Most open pull requests quick actions can jump to. */
const JUMP_PULL_REQUEST_LIMIT = 500;

export const workspaceRouter = createTRPCRouter({
  current: protectedProcedure.query(({ ctx }) =>
    ensureCurrentWorkspace(ctx.db, ctx.auth.userId),
  ),

  guidance: protectedProcedure.query(async ({ ctx }) => {
    const { role, workspace } = await currentWorkspace(ctx.db, ctx.auth.userId);
    const now = new Date();
    const todayUtc = new Date(
      Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()),
    );
    const local = isLocalDeployment();
    const [connection, localAiConfiguration, todaySignOff, user] =
      await Promise.all([
        ctx.db.query.providerConnections.findFirst({
          columns: { id: true },
          where: eq(providerConnections.workspaceId, workspace.id),
        }),
        local
          ? ctx.db.query.localAiConfigurations.findFirst({
              columns: { id: true },
              where: eq(localAiConfigurations.workspaceId, workspace.id),
            })
          : undefined,
        ctx.db.query.signOffs.findFirst({
          columns: { id: true },
          where: and(
            eq(signOffs.userId, ctx.auth.userId),
            gte(signOffs.signedOffAt, todayUtc),
          ),
        }),
        ctx.db.query.users.findFirst({
          columns: { currentStreak: true, lastReviewDate: true },
          where: eq(users.id, ctx.auth.userId),
        }),
      ]);

    return {
      administrator: canAdministerWorkspace(role),
      hasProviderConnection: Boolean(connection),
      // SaaS accounts start on the managed model, so there is nothing to set
      // up before AI assistance works.
      hasAiConfiguration: local ? Boolean(localAiConfiguration) : true,
      reviewedToday: Boolean(todaySignOff),
      currentStreak: activeReviewStreak(
        user?.currentStreak ?? 0,
        user?.lastReviewDate,
      ),
      localMode: local,
    };
  }),

  /** Lists the repositories and open pull requests quick actions can open. */
  jumpTargets: protectedProcedure.query(async ({ ctx }) => {
    const [monitors, openPullRequests] = await Promise.all([
      ctx.db
        .select({
          id: repositoryBranchMonitors.id,
          branch: repositoryBranchMonitors.branch,
          owner: repositories.owner,
          name: repositories.name,
        })
        .from(repositoryBranchMonitors)
        .innerJoin(
          repositories,
          eq(repositoryBranchMonitors.repositoryId, repositories.id),
        )
        .innerJoin(
          workspaceMembers,
          and(
            eq(
              workspaceMembers.workspaceId,
              repositoryBranchMonitors.workspaceId,
            ),
            eq(workspaceMembers.userId, ctx.auth.userId),
          ),
        )
        .orderBy(repositories.owner, repositories.name),
      ctx.db
        .select({
          id: pullRequests.id,
          number: pullRequests.number,
          title: pullRequests.title,
          state: pullRequests.state,
          owner: repositories.owner,
          name: repositories.name,
        })
        .from(pullRequests)
        .innerJoin(repositories, eq(pullRequests.repositoryId, repositories.id))
        .innerJoin(
          workspaceMembers,
          and(
            eq(workspaceMembers.workspaceId, repositories.workspaceId),
            eq(workspaceMembers.userId, ctx.auth.userId),
          ),
        )
        .where(
          and(
            inArray(pullRequests.state, ["open", "draft"]),
            // Repository monitors keep a synthetic pull request numbered zero.
            ne(pullRequests.number, 0),
          ),
        )
        .orderBy(desc(pullRequests.updatedAt))
        .limit(JUMP_PULL_REQUEST_LIMIT),
    ]);
    return { monitors, pullRequests: openPullRequests };
  }),
});
