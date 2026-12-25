import { TRPCError } from "@trpc/server";
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import { repositories } from "@/drizzle/schema";
import {
  REVIEW_CHECK_INSTRUCTIONS_LENGTH,
  REVIEW_CHECK_NAME_LENGTH,
} from "~/lib/review-check";
import {
  acceptReviewCheckResult,
  listReviewChecks,
  removeReviewCheck,
  saveReviewCheck,
} from "~/server/review/review-checks";
import { requireCurrentWorkspaceAdministrator } from "~/server/workspaces/access";
import { ensureCurrentWorkspace } from "~/server/workspaces/service";
import { createTRPCRouter, protectedProcedure } from "../trpc";

const id = z.string().uuid();

/** The checks a repository holds its pull requests against. */
export const checkRouter = createTRPCRouter({
  list: protectedProcedure
    .input(z.object({ repositoryId: id }))
    .query(async ({ ctx, input }) => {
      const workspace = await ensureCurrentWorkspace(ctx.db, ctx.auth.userId);
      const repository = await ctx.db.query.repositories.findFirst({
        columns: { id: true },
        where: and(
          eq(repositories.id, input.repositoryId),
          eq(repositories.workspaceId, workspace.id),
        ),
      });
      if (!repository) throw new TRPCError({ code: "NOT_FOUND" });
      return listReviewChecks(ctx.db, repository.id);
    }),

  save: protectedProcedure
    .input(
      z.object({
        id: id.optional(),
        repositoryId: id,
        name: z.string().trim().min(1).max(REVIEW_CHECK_NAME_LENGTH),
        instructions: z
          .string()
          .trim()
          .min(1)
          .max(REVIEW_CHECK_INSTRUCTIONS_LENGTH),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const workspace = await requireCurrentWorkspaceAdministrator(
        ctx.db,
        ctx.auth.userId,
      );
      await saveReviewCheck(ctx.db, { ...input, workspaceId: workspace.id });
    }),

  remove: protectedProcedure
    .input(z.object({ id }))
    .mutation(async ({ ctx, input }) => {
      const workspace = await requireCurrentWorkspaceAdministrator(
        ctx.db,
        ctx.auth.userId,
      );
      await removeReviewCheck(ctx.db, {
        id: input.id,
        workspaceId: workspace.id,
      });
    }),

  /** Accepts a result despite its outcome, or takes that back. */
  accept: protectedProcedure
    .input(z.object({ accepted: z.boolean(), resultId: id }))
    .mutation(({ ctx, input }) =>
      acceptReviewCheckResult(ctx.db, { ...input, userId: ctx.auth.userId }),
    ),
});
