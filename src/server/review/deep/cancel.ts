import "server-only";

import { and, eq, inArray, or, sql } from "drizzle-orm";
import { aiJobs, aiReviewItems } from "@/drizzle/schema";
import type { db as database } from "~/server/db";
import {
  type DeepReviewFinalizeResult,
  deepReviewTreeLockKey,
  finalizeDeepReview,
  UNKNOWN_SWEEP_REASON,
} from "./finalize";

type Database = typeof database;

/** The statuses a child can still be cancelled out of. */
const LIVE_JOB_STATUSES = [
  "queued",
  "running",
  "waiting_for_provider",
  "streaming",
] as const;

const CANCELLED_ITEM_REASON =
  "The review was cancelled before this file was reviewed.";

/**
 * Closes a cancelled deep-review tree so its coverage partition stays honest.
 *
 * Cancelling the parent kills the workflow mid-run, so nothing else will ever
 * sweep the tree: without this, every child stays live and every item stays
 * `selected`, leaving the run permanently non-terminal. Call this *before*
 * settling the parent's quota — `settleAiJobQuota` is one-shot on
 * `quotaSettledAt`, so a settle that runs first would record a cancelled run's
 * child tokens as zero.
 */
export async function cancelDeepReviewTree(
  db: Database,
  parentJobId: string,
): Promise<DeepReviewFinalizeResult> {
  return closeDeepReviewTree(db, parentJobId, {
    status: "cancelled",
    failureClass: "cancelled",
    reason: CANCELLED_ITEM_REASON,
  });
}

/**
 * Closes the tree of a deep review whose workflow stopped without finishing.
 *
 * Live children fail and unreviewed files become failed coverage. The parent
 * is left open so finalization records the partial result on it exactly as a
 * run that lost files would; the caller settles its quota afterwards.
 */
export async function failDeepReviewTree(
  db: Database,
  parentJobId: string,
  reason: string,
): Promise<DeepReviewFinalizeResult> {
  return closeDeepReviewTree(db, parentJobId, {
    status: "failed",
    failureClass: "unknown",
    reason,
  });
}

/** Ends every live child and unreviewed item of one tree, then finalizes it. */
async function closeDeepReviewTree(
  db: Database,
  parentJobId: string,
  outcome: {
    status: "cancelled" | "failed";
    failureClass: "cancelled" | "unknown";
    reason: string;
  },
): Promise<DeepReviewFinalizeResult> {
  await db.transaction(async (tx) => {
    // One writer per tree: the sweep and the item transition have to agree on
    // what was still live, and a concurrent finalize must not interleave.
    // `finalizeDeepReview` takes this same lock, so a closer running against
    // this tree either sees it whole or waits for the commit below.
    await tx.execute(
      sql`select pg_advisory_xact_lock(hashtext(${deepReviewTreeLockKey(parentJobId)}))`,
    );
    const now = new Date();
    await tx
      .update(aiJobs)
      .set(
        outcome.status === "cancelled"
          ? {
              status: "cancelled",
              completionReason: "cancelled",
              cancelledAt: now,
              completedAt: now,
            }
          : {
              status: "failed",
              completionReason: "provider_failure",
              error: outcome.reason,
              completedAt: now,
            },
      )
      .where(
        and(
          eq(aiJobs.parentJobId, parentJobId),
          inArray(aiJobs.status, [...LIVE_JOB_STATUSES]),
        ),
      );
    await tx
      .update(aiReviewItems)
      .set({
        state: "failed",
        failureClass: outcome.failureClass,
        reason: outcome.reason,
      })
      .where(
        and(
          eq(aiReviewItems.parentJobId, parentJobId),
          or(
            eq(aiReviewItems.state, "selected"),
            // Its earlier findings were not carried over, so the next review
            // has to read the file again.
            eq(aiReviewItems.state, "reused"),
            // A concurrent finalize may already have swept leftovers as the
            // generic unknown closer. The stated cause has to replace those
            // rows or the partition reads as if the run merely ended.
            and(
              eq(aiReviewItems.state, "failed"),
              eq(aiReviewItems.failureClass, "unknown"),
              eq(aiReviewItems.reason, UNKNOWN_SWEEP_REASON),
            ),
          ),
        ),
      );
  });
  return await finalizeDeepReview(db, parentJobId, {
    runFailure: { failureClass: outcome.failureClass, cause: outcome.reason },
  });
}

/**
 * Reports whether the run owning a job has been cancelled.
 *
 * Children carry no `workflowRunId`, so cancellation only ever lands on the
 * parent row: a child that checked its own row would keep spending through a
 * cancelled run. A child id resolves parent-ward, so callers can pass either.
 */
export async function deepReviewIsCancelled(
  db: Database,
  jobId: string,
): Promise<boolean> {
  const job = await db.query.aiJobs.findFirst({
    columns: { id: true, parentJobId: true, status: true, cancelledAt: true },
    where: eq(aiJobs.id, jobId),
  });
  if (!job) return true;
  if (!job.parentJobId) return isCancelledJob(job);
  const parent = await db.query.aiJobs.findFirst({
    columns: { status: true, cancelledAt: true },
    where: eq(aiJobs.id, job.parentJobId),
  });
  // A missing parent means the tree was pruned underneath the child, which is
  // as good a reason to stop spending as an explicit cancellation.
  if (!parent) return true;
  return isCancelledJob(parent) || isCancelledJob(job);
}

/** Reads cancellation from either marker a cancelled job row can carry. */
function isCancelledJob(job: {
  status: string;
  cancelledAt: Date | null;
}): boolean {
  return job.cancelledAt !== null || job.status === "cancelled";
}
