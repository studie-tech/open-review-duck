import { TRPCError } from "@trpc/server";
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import { repositories } from "@/drizzle/schema";
import { MERGE_CHECK_SEVERITIES } from "~/lib/merge-check";
import { updateRepositoryMergeChecks } from "~/server/review/merge-check";
import { requireCurrentWorkspaceAdministrator } from "~/server/workspaces/access";
import { ensureCurrentWorkspace } from "~/server/workspaces/service";
import { createTRPCRouter, protectedProcedure } from "../trpc";

const repositoryId = z.string().uuid();

const settings = {
  severity: repositories.mergeCheckSeverity,
  checks: repositories.mergeCheckReviewChecks,
  signOffs: repositories.mergeCheckSignOffs,
  lastError: repositories.mergeCheckLastError,
};

/** The conditions a repository's pull requests have to meet before merging. */
export const mergeCheckRouter = createTRPCRouter({
  settings: protectedProcedure
    .input(z.object({ repositoryId }))
    .query(async ({ ctx, input }) => {
      const workspace = await ensureCurrentWorkspace(ctx.db, ctx.auth.userId);
      const [found] = await ctx.db
        .select(settings)
        .from(repositories)
        .where(
          and(
            eq(repositories.id, input.repositoryId),
            eq(repositories.workspaceId, workspace.id),
          ),
        );
      if (!found) throw new TRPCError({ code: "NOT_FOUND" });
      return found;
    }),

  /** Changes the conditions and judges every open pull request by them. */
  save: protectedProcedure
    .input(
      z.object({
        repositoryId,
        severity: z.enum(MERGE_CHECK_SEVERITIES).nullable(),
        checks: z.boolean(),
        signOffs: z.boolean(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const workspace = await requireCurrentWorkspaceAdministrator(
        ctx.db,
        ctx.auth.userId,
      );
      const [saved] = await ctx.db
        .update(repositories)
        .set({
          mergeCheckSeverity: input.severity,
          mergeCheckReviewChecks: input.checks,
          mergeCheckSignOffs: input.signOffs,
          mergeCheckLastError: null,
        })
        .where(
          and(
            eq(repositories.id, input.repositoryId),
            eq(repositories.workspaceId, workspace.id),
          ),
        )
        .returning({ id: repositories.id });
      if (!saved) throw new TRPCError({ code: "NOT_FOUND" });
      await updateRepositoryMergeChecks(ctx.db, saved.id);
    }),
});
