import { and, eq, gte } from "drizzle-orm";
import {
  localAiConfigurations,
  providerConnections,
  signOffs,
  users,
} from "@/drizzle/schema";
import { activeReviewStreak } from "~/lib/review-streak";
import { isLocalDeployment } from "~/server/deployment";
import { ensurePersonalWorkspace } from "~/server/workspaces/service";
import { createTRPCRouter, protectedProcedure } from "../trpc";

export const workspaceRouter = createTRPCRouter({
  current: protectedProcedure.query(({ ctx }) =>
    ensurePersonalWorkspace(ctx.db, ctx.auth.userId),
  ),

  guidance: protectedProcedure.query(async ({ ctx }) => {
    const workspace = await ensurePersonalWorkspace(ctx.db, ctx.auth.userId);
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
});
