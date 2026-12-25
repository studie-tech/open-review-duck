import { TRPCError } from "@trpc/server";
import { z } from "zod";
import {
  createAgentToken,
  listAgentTokens,
  revokeAgentToken,
} from "~/server/agents/tokens";
import { createTRPCRouter, protectedProcedure } from "../trpc";

/** The tokens someone's coding agents read their reviews with. */
export const agentRouter = createTRPCRouter({
  tokens: protectedProcedure.query(({ ctx }) =>
    listAgentTokens(ctx.db, ctx.auth.userId),
  ),

  /** Creates a token and returns it, which happens only this once. */
  createToken: protectedProcedure
    .input(z.object({ label: z.string().trim().min(1).max(160) }))
    .mutation(async ({ ctx, input }) => {
      const created = await createAgentToken(ctx.db, {
        ...input,
        userId: ctx.auth.userId,
      });
      if (!created) {
        throw new TRPCError({
          code: "CONFLICT",
          message: "Revoke a token before creating another.",
        });
      }
      return created;
    }),

  revokeToken: protectedProcedure
    .input(z.object({ id: z.string().uuid() }))
    .mutation(({ ctx, input }) =>
      revokeAgentToken(ctx.db, { ...input, userId: ctx.auth.userId }),
    ),
});
