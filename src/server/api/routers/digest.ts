import { randomUUID } from "node:crypto";
import { TRPCError } from "@trpc/server";
import { eq } from "drizzle-orm";
import { z } from "zod";
import { reviewDigests } from "@/drizzle/schema";
import { dueDigestDate, isTimeZone } from "~/lib/digest-schedule";
import { isLocalDeployment } from "~/server/deployment";
import {
  DigestDeliveryError,
  postToWebhook,
  reviewDigestContents,
  sealDigestWebhook,
  sendReviewDigest,
} from "~/server/digests/service";
import { enforceRateLimit } from "~/server/security/rate-limit";
import { ensurePersonalWorkspace } from "~/server/workspaces/service";
import { createTRPCRouter, protectedProcedure } from "../trpc";

type ReviewDigest = typeof reviewDigests.$inferSelect;

/** Leaves the sealed webhook address out of what the browser receives. */
function publicDigest(digest: ReviewDigest) {
  const { enabled, hour, lastError, lastSentAt, timeZone, webhookHost } =
    digest;
  return { enabled, hour, lastError, lastSentAt, timeZone, webhookHost };
}

/** Turns a delivery problem into an error the settings form can show. */
function deliveryFailure(cause: unknown): never {
  if (cause instanceof DigestDeliveryError) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: cause.message,
      cause,
    });
  }
  throw cause;
}

const webhookUrl = z
  .string()
  .trim()
  .max(2_000)
  .url()
  .refine(
    (value) =>
      value.startsWith("https://") ||
      (isLocalDeployment() && value.startsWith("http://")),
    "Enter a webhook address that starts with https://",
  );

export const digestRouter = createTRPCRouter({
  /** Returns the reviewer's digest settings, or null before they set one up. */
  current: protectedProcedure.query(async ({ ctx }) => {
    const digest = await ctx.db.query.reviewDigests.findFirst({
      where: eq(reviewDigests.userId, ctx.auth.userId),
    });
    return digest ? publicDigest(digest) : null;
  }),

  /** Returns what the digest would say right now. */
  preview: protectedProcedure.query(({ ctx }) =>
    reviewDigestContents(ctx.db, ctx.auth.userId, new Date()),
  ),

  /**
   * Saves where and when the digest is sent.
   *
   * A new webhook first receives a short confirmation, so an address that does
   * not work is refused here instead of failing unseen the next morning.
   */
  save: protectedProcedure
    .input(
      z.object({
        enabled: z.boolean(),
        hour: z.number().int().min(0).max(23),
        timeZone: z
          .string()
          .max(64)
          .refine(isTimeZone, "This time zone is not known"),
        webhookUrl: webhookUrl.optional(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const userId = ctx.auth.userId;
      const existing = await ctx.db.query.reviewDigests.findFirst({
        where: eq(reviewDigests.userId, userId),
      });
      const now = new Date();
      const schedule = {
        enabled: input.enabled,
        hour: input.hour,
        timeZone: input.timeZone,
        // An hour that has already passed today first applies tomorrow.
        lastRunOn:
          dueDigestDate({ ...input, lastRunOn: null }, now) ??
          existing?.lastRunOn ??
          null,
      };
      if (!input.webhookUrl) {
        const [digest] = await ctx.db
          .update(reviewDigests)
          .set(schedule)
          .where(eq(reviewDigests.userId, userId))
          .returning();
        if (!digest) {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: "Enter a webhook address",
          });
        }
        return publicDigest(digest);
      }

      await enforceRateLimit(ctx.db, `digest:${userId}`, 5, 60_000);
      await postToWebhook(
        input.webhookUrl,
        "ReviewDuck is connected. Pull requests that wait for you will be listed here on weekdays.",
      ).catch(deliveryFailure);
      const workspace = await ensurePersonalWorkspace(ctx.db, userId);
      const id = existing?.id ?? randomUUID();
      const destination = {
        workspaceId: workspace.id,
        encryptedWebhookUrl: await sealDigestWebhook(
          { id, workspaceId: workspace.id },
          input.webhookUrl,
        ),
        webhookHost: new URL(input.webhookUrl).host,
        lastError: null,
      };
      const [digest] = await ctx.db
        .insert(reviewDigests)
        .values({ id, userId, ...destination, ...schedule })
        .onConflictDoUpdate({
          target: reviewDigests.userId,
          // The sealed address only opens with the id it was sealed for.
          set: { id, ...destination, ...schedule },
        })
        .returning();
      if (!digest) throw new Error("Could not save the review digest");
      return publicDigest(digest);
    }),

  /** Sends the digest right away and says whether there was one to send. */
  sendNow: protectedProcedure.mutation(async ({ ctx }) => {
    const digest = await ctx.db.query.reviewDigests.findFirst({
      where: eq(reviewDigests.userId, ctx.auth.userId),
    });
    if (!digest) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: "Set up the digest first",
      });
    }
    await enforceRateLimit(ctx.db, `digest:${ctx.auth.userId}`, 5, 60_000);
    const now = new Date();
    const sent = await sendReviewDigest(ctx.db, digest, now).catch(
      deliveryFailure,
    );
    if (sent) {
      await ctx.db
        .update(reviewDigests)
        .set({ lastSentAt: now, lastError: null })
        .where(eq(reviewDigests.id, digest.id));
    }
    return { sent };
  }),

  /** Forgets the webhook and stops the digest. */
  remove: protectedProcedure.mutation(async ({ ctx }) => {
    await ctx.db
      .delete(reviewDigests)
      .where(eq(reviewDigests.userId, ctx.auth.userId));
  }),
});
