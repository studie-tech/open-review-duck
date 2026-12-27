import "server-only";

import { and, desc, eq, isNotNull, isNull } from "drizzle-orm";
import {
  aiJobs,
  pullRequests,
  repositories,
  reviewSnapshots,
} from "@/drizzle/schema";
import { AUTOMATIC_REVIEW_PAUSE_AFTER } from "~/lib/automatic-reviews";
import { managedAiPlanTierForUser } from "~/server/ai/plan";
import { createAiJob, scheduleAiJob } from "~/server/ai/service";
import { isSafeAiStartError, mapAiStartError } from "~/server/ai/start-errors";
import type { db as database } from "~/server/db";
import { aiJobsAboutNoUnit } from "~/server/review/snapshot-units";

type Database = typeof database;

/** Why a pull request did or did not get an automatic review. */
export type AutomaticReviewOutcome =
  | "started"
  /** The repository has automatic reviews turned off. */
  | "off"
  /** The pull request is a draft or has ended. */
  | "not_ready"
  /** Its newest revision was published before automatic reviews were on. */
  | "unchanged"
  /** Its newest revision already has a review. */
  | "reviewed"
  /** A review of an older revision is running; its end starts the next one. */
  | "running"
  /** Too many automatic reviews in a row; a person has to start the next. */
  | "paused"
  /** The account may not start a review now; the repository records why. */
  | "refused";

/**
 * Starts the AI review a pull request's newest revision is owed, if any.
 *
 * Safe to call whenever a revision may have become reviewable: a revision gets
 * at most one automatic review, and a start interrupted before its workflow
 * existed is completed by the next call. The review runs as the member who
 * turned automatic reviews on, against that member's allowance.
 */
export async function startAutomaticReview(
  db: Database,
  target: { repositoryId: string; pullRequestNumber: number },
): Promise<AutomaticReviewOutcome> {
  const [scope] = await db
    .select({
      pullRequestId: pullRequests.id,
      state: pullRequests.state,
      userId: repositories.automaticReviewUserId,
      enabledAt: repositories.automaticReviewEnabledAt,
      reviewsInRow: pullRequests.automaticReviewsInRow,
    })
    .from(pullRequests)
    .innerJoin(repositories, eq(pullRequests.repositoryId, repositories.id))
    .where(
      and(
        eq(pullRequests.repositoryId, target.repositoryId),
        eq(pullRequests.number, target.pullRequestNumber),
      ),
    )
    .limit(1);
  if (!scope?.userId || !scope.enabledAt) return "off";
  if (scope.state !== "open") return "not_ready";
  const snapshot = await db.query.reviewSnapshots.findFirst({
    columns: { id: true, createdAt: true },
    where: eq(reviewSnapshots.pullRequestId, scope.pullRequestId),
    orderBy: desc(reviewSnapshots.version),
  });
  if (!snapshot || snapshot.createdAt < scope.enabledAt) return "unchanged";

  const existing = await db.query.aiJobs.findFirst({
    columns: { id: true, automatic: true, status: true },
    where: and(
      eq(aiJobs.snapshotId, snapshot.id),
      eq(aiJobs.pullRequestId, scope.pullRequestId),
      eq(aiJobs.kind, "review"),
      eq(aiJobs.reviewScope, "pull_request"),
      isNull(aiJobs.parentJobId),
      aiJobsAboutNoUnit(aiJobs),
    ),
    orderBy: desc(aiJobs.createdAt),
  });
  if (existing && !(existing.automatic && existing.status === "queued")) {
    return "reviewed";
  }
  if (!existing && scope.reviewsInRow >= AUTOMATIC_REVIEW_PAUSE_AFTER) {
    return "paused";
  }

  try {
    let jobId = existing?.id;
    if (!jobId) {
      const planTier = await managedAiPlanTierForUser(scope.userId);
      const job = await createAiJob(db, {
        pullRequestId: scope.pullRequestId,
        kind: "review",
        automatic: true,
        userId: scope.userId,
        subscribed: planTier !== "free",
        planTier,
      });
      if (job.snapshotId !== snapshot.id) return "running";
      jobId = job.id;
    }
    await scheduleAiJob(db, jobId);
  } catch (cause) {
    await db
      .update(repositories)
      .set({
        automaticReviewLastError: mapAiStartError(
          cause,
          "The last automatic review could not start.",
        ),
      })
      .where(eq(repositories.id, target.repositoryId));
    // A refusal stands until the account changes; anything else may pass.
    if (isSafeAiStartError(cause)) return "refused";
    throw cause;
  }
  await db
    .update(repositories)
    .set({ automaticReviewLastError: null })
    .where(
      and(
        eq(repositories.id, target.repositoryId),
        isNotNull(repositories.automaticReviewLastError),
      ),
    );
  return "started";
}
