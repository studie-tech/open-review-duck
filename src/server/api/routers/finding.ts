import { TRPCError } from "@trpc/server";
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import { repositories, repositoryLearnings } from "@/drizzle/schema";
import {
  DISMISSAL_NOTE_LENGTH,
  FINDING_DISMISSALS,
} from "~/lib/finding-dismissal";
import { FINDING_THRESHOLDS } from "~/lib/finding-severity";
import { canAdministerWorkspace } from "~/lib/workspace-roles";
import {
  dismissFinding,
  listRepositoryLearnings,
  restoreFinding,
} from "~/server/review/dismissals";
import {
  requireCurrentWorkspaceAdministrator,
  requireWorkspaceMembership,
} from "~/server/workspaces/access";
import { ensureCurrentWorkspace } from "~/server/workspaces/service";
import { createTRPCRouter, protectedProcedure } from "../trpc";

const findingId = z.string().min(1).max(64);

/** What a reviewer makes of AI findings, and what reviews learn from it. */
export const findingRouter = createTRPCRouter({
  dismiss: protectedProcedure
    .input(
      z.object({
        dismissal: z.enum(FINDING_DISMISSALS),
        findingId,
        note: z.string().trim().max(DISMISSAL_NOTE_LENGTH).default(""),
      }),
    )
    .mutation(({ ctx, input }) =>
      dismissFinding(ctx.db, {
        ...input,
        note: input.note || null,
        userId: ctx.auth.userId,
      }),
    ),

  restore: protectedProcedure
    .input(z.object({ findingId }))
    .mutation(({ ctx, input }) =>
      restoreFinding(ctx.db, {
        findingId: input.findingId,
        userId: ctx.auth.userId,
      }),
    ),

  /** Reads the mildest severity the reviews of a repository report. */
  threshold: protectedProcedure
    .input(z.object({ repositoryId: z.string().uuid() }))
    .query(async ({ ctx, input }) => {
      const workspace = await ensureCurrentWorkspace(ctx.db, ctx.auth.userId);
      const repository = await ctx.db.query.repositories.findFirst({
        columns: { reviewMinimumSeverity: true },
        where: and(
          eq(repositories.id, input.repositoryId),
          eq(repositories.workspaceId, workspace.id),
        ),
      });
      if (!repository) throw new TRPCError({ code: "NOT_FOUND" });
      return repository.reviewMinimumSeverity;
    }),

  setThreshold: protectedProcedure
    .input(
      z.object({
        repositoryId: z.string().uuid(),
        threshold: z.enum(FINDING_THRESHOLDS),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const workspace = await requireCurrentWorkspaceAdministrator(
        ctx.db,
        ctx.auth.userId,
      );
      const [saved] = await ctx.db
        .update(repositories)
        .set({ reviewMinimumSeverity: input.threshold })
        .where(
          and(
            eq(repositories.id, input.repositoryId),
            eq(repositories.workspaceId, workspace.id),
          ),
        )
        .returning({ id: repositories.id });
      if (!saved) throw new TRPCError({ code: "NOT_FOUND" });
    }),

  /** Lists what the reviews of one repository have learned. */
  learnings: protectedProcedure
    .input(z.object({ repositoryId: z.string().uuid() }))
    .query(async ({ ctx, input }) => {
      const repository = await ctx.db.query.repositories.findFirst({
        columns: { workspaceId: true },
        where: eq(repositories.id, input.repositoryId),
      });
      if (!repository) throw new TRPCError({ code: "NOT_FOUND" });
      await requireWorkspaceMembership(
        ctx.db,
        repository.workspaceId,
        ctx.auth.userId,
      );
      return listRepositoryLearnings(ctx.db, input.repositoryId);
    }),

  /**
   * Has later reviews forget one learning. The finding it came from stays
   * dismissed. Members can take back their own, administrators anyone's.
   */
  forget: protectedProcedure
    .input(z.object({ learningId: z.string().uuid() }))
    .mutation(async ({ ctx, input }) => {
      const learning = await ctx.db.query.repositoryLearnings.findFirst({
        columns: { createdBy: true, workspaceId: true },
        where: eq(repositoryLearnings.id, input.learningId),
      });
      if (!learning) return;
      const { role } = await requireWorkspaceMembership(
        ctx.db,
        learning.workspaceId,
        ctx.auth.userId,
      );
      if (
        learning.createdBy !== ctx.auth.userId &&
        !canAdministerWorkspace(role)
      ) {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: "Only its author or an administrator can remove this",
        });
      }
      await ctx.db
        .delete(repositoryLearnings)
        .where(eq(repositoryLearnings.id, input.learningId));
    }),
});
