import { TRPCError } from "@trpc/server";
import { and, eq, isNull } from "drizzle-orm";
import { z } from "zod";
import { repositories, semanticUploadCredentials } from "@/drizzle/schema";
import type { db as database } from "~/server/db";
import { scanResultsForPullRequest } from "~/server/review/scan-results";
import { enforceRateLimit } from "~/server/security/rate-limit";
import {
  createUploadCredential,
  listUploadCredentials,
} from "~/server/semantic/upload-credentials";
import { requireCurrentWorkspaceAdministrator } from "~/server/workspaces/access";
import { createTRPCRouter, protectedProcedure } from "../trpc";

const id = z.string().uuid();

/** Resolves a repository whose upload tokens someone manages. */
async function administeredRepository(
  db: typeof database,
  userId: string,
  repositoryId: string,
) {
  const workspace = await requireCurrentWorkspaceAdministrator(db, userId);
  const repository = await db.query.repositories.findFirst({
    columns: { id: true },
    where: and(
      eq(repositories.id, repositoryId),
      eq(repositories.workspaceId, workspace.id),
    ),
  });
  if (!repository) throw new TRPCError({ code: "NOT_FOUND" });
  return repository;
}

/** What a team's linters and scanners say, and the tokens they upload with. */
export const scanRouter = createTRPCRouter({
  results: protectedProcedure
    .input(z.object({ pullRequestId: id }))
    .query(async ({ ctx, input }) => {
      const { userId } = ctx.auth;
      await enforceRateLimit(ctx.db, `scan-results:${userId}`, 60, 60_000);
      return scanResultsForPullRequest(ctx.db, { ...input, userId });
    }),

  tokens: protectedProcedure
    .input(z.object({ repositoryId: id }))
    .query(async ({ ctx, input }) => {
      const repository = await administeredRepository(
        ctx.db,
        ctx.auth.userId,
        input.repositoryId,
      );
      return listUploadCredentials(ctx.db, repository.id);
    }),

  /** Creates a token and returns it, which happens only this once. */
  createToken: protectedProcedure
    .input(
      z.object({ label: z.string().trim().min(1).max(160), repositoryId: id }),
    )
    .mutation(async ({ ctx, input }) => {
      const repository = await administeredRepository(
        ctx.db,
        ctx.auth.userId,
        input.repositoryId,
      );
      const credential = await createUploadCredential(ctx.db, {
        label: input.label,
        repositoryId: repository.id,
      });
      if (!credential) {
        throw new TRPCError({
          code: "CONFLICT",
          message: "Revoke a token before creating another.",
        });
      }
      return credential;
    }),

  revokeToken: protectedProcedure
    .input(z.object({ id, repositoryId: id }))
    .mutation(async ({ ctx, input }) => {
      const repository = await administeredRepository(
        ctx.db,
        ctx.auth.userId,
        input.repositoryId,
      );
      await ctx.db
        .update(semanticUploadCredentials)
        .set({ revokedAt: new Date() })
        .where(
          and(
            eq(semanticUploadCredentials.id, input.id),
            eq(semanticUploadCredentials.repositoryId, repository.id),
            isNull(semanticUploadCredentials.revokedAt),
          ),
        );
    }),
});
