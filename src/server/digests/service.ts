import "server-only";

import { and, asc, eq, isNull, ne, or } from "drizzle-orm";
import { reviewDigests } from "@/drizzle/schema";
import { env } from "~/env";
import { dueDigestDate } from "~/lib/digest-schedule";
import { partitionReviewQueue } from "~/lib/review-queue";
import type { db as database } from "~/server/db";
import { isLocalDeployment } from "~/server/deployment";
import { openQueuedPullRequests } from "~/server/review/dashboard";
import { RemoteUrlError, safeRemoteFetch } from "~/server/security/remote-url";
import { openVaultSecret, sealVaultSecret } from "~/server/security/vault";
import { digestContents, digestMessage } from "./message";

type Database = typeof database;
type ReviewDigest = typeof reviewDigests.$inferSelect;

/** How long a chat service may take to accept one message. */
const DELIVERY_TIMEOUT_MS = 10_000;

/** A delivery problem whose message the reviewer can act on. */
export class DigestDeliveryError extends Error {}

/** Binds a sealed webhook address to the digest it belongs to. */
function webhookVaultContext(digest: { id: string; workspaceId: string }) {
  return {
    workspaceId: digest.workspaceId,
    recordId: digest.id,
    provider: "review-digest-webhook",
  };
}

/** Seals a webhook address for storage with its digest. */
export function sealDigestWebhook(
  digest: { id: string; workspaceId: string },
  webhookUrl: string,
) {
  return sealVaultSecret(webhookVaultContext(digest), webhookUrl);
}

/** Posts one message to a Slack-compatible incoming webhook. */
export async function postToWebhook(webhookUrl: string, text: string) {
  let response: Response;
  try {
    response = await safeRemoteFetch(
      webhookUrl,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ text }),
        signal: AbortSignal.timeout(DELIVERY_TIMEOUT_MS),
      },
      // The local appliance may post to a chat server on its own network.
      isLocalDeployment(),
    );
  } catch (cause) {
    throw new DigestDeliveryError(
      cause instanceof RemoteUrlError
        ? cause.message
        : "The webhook could not be reached.",
      { cause },
    );
  }
  await response.body?.cancel();
  if (!response.ok) {
    throw new DigestDeliveryError(
      `The webhook answered with status ${response.status}.`,
    );
  }
}

/** Reads what a reviewer's digest would say at this moment. */
export async function reviewDigestContents(
  db: Database,
  userId: string,
  now: Date,
) {
  const { needsReview } = partitionReviewQueue(
    await openQueuedPullRequests(db, userId),
  );
  return digestContents(needsReview, now);
}

/** Sends a reviewer's digest now and reports whether there was one to send. */
export async function sendReviewDigest(
  db: Database,
  digest: ReviewDigest,
  now: Date,
) {
  if (!env.APP_URL) {
    throw new DigestDeliveryError("This server has no public address set.");
  }
  const text = digestMessage(
    await reviewDigestContents(db, digest.userId, now),
    env.APP_URL,
  );
  if (!text) return false;
  await postToWebhook(
    await openVaultSecret(
      webhookVaultContext(digest),
      digest.encryptedWebhookUrl,
    ),
    text,
  );
  return true;
}

/**
 * Sends every digest that is due.
 *
 * Each one is claimed by its local date before anything is posted, so runs
 * that overlap never send the same digest twice. A failed delivery is kept
 * for the reviewer to see and is tried again the next weekday.
 */
export async function sendDueReviewDigests(
  db: Database,
  { deadline, now = new Date() }: { deadline: number; now?: Date },
) {
  const outcome = { sent: 0, empty: 0, failed: 0 };
  const digests = await db.query.reviewDigests.findMany({
    where: eq(reviewDigests.enabled, true),
    orderBy: asc(reviewDigests.updatedAt),
  });
  for (const digest of digests) {
    if (Date.now() >= deadline) break;
    const date = dueDigestDate(digest, now);
    if (!date) continue;
    const [claimed] = await db
      .update(reviewDigests)
      .set({ lastRunOn: date })
      .where(
        and(
          eq(reviewDigests.id, digest.id),
          eq(reviewDigests.enabled, true),
          or(
            isNull(reviewDigests.lastRunOn),
            ne(reviewDigests.lastRunOn, date),
          ),
        ),
      )
      .returning();
    if (!claimed) continue;
    try {
      const sent = await sendReviewDigest(db, claimed, now);
      outcome[sent ? "sent" : "empty"] += 1;
      await db
        .update(reviewDigests)
        .set({ lastError: null, ...(sent ? { lastSentAt: now } : {}) })
        .where(eq(reviewDigests.id, digest.id));
    } catch (cause) {
      outcome.failed += 1;
      if (!(cause instanceof DigestDeliveryError)) {
        console.error("Review digest failed", { digestId: digest.id, cause });
      }
      await db
        .update(reviewDigests)
        .set({
          lastError:
            cause instanceof DigestDeliveryError
              ? cause.message.slice(0, 300)
              : "The digest could not be prepared.",
        })
        .where(eq(reviewDigests.id, digest.id));
    }
  }
  return outcome;
}
