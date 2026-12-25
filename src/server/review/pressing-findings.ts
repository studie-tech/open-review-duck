import { and, desc, eq, inArray, isNull, ne, or, sql } from "drizzle-orm";
import { aiJobs, aiReviewFindings, aiReviewItems } from "@/drizzle/schema";
import type { PressingFindings } from "~/lib/next-review-action";
import type { db as database } from "~/server/db";
import { aiJobsAboutNoUnit } from "~/server/review/snapshot-units";
import { visibleReviews } from "~/server/review/visible-reviews";

/**
 * Counts the critical and high findings that the latest AI review a person sees
 * of each pull request left open, keyed by pull request. One without any is
 * absent from the result.
 */
export async function pressingFindings(
  db: Pick<typeof database, "select" | "selectDistinctOn">,
  userId: string,
  pullRequestIds: readonly string[],
) {
  const counts = new Map<string, PressingFindings>();
  if (pullRequestIds.length === 0) return counts;
  const reviews = await db
    .selectDistinctOn([aiJobs.pullRequestId], {
      id: aiJobs.id,
      pullRequestId: aiJobs.pullRequestId,
    })
    .from(aiJobs)
    .where(
      and(
        inArray(aiJobs.pullRequestId, [...pullRequestIds]),
        visibleReviews(userId),
        eq(aiJobs.kind, "review"),
        eq(aiJobs.reviewScope, "pull_request"),
        eq(aiJobs.status, "completed"),
        isNull(aiJobs.parentJobId),
        aiJobsAboutNoUnit(aiJobs),
      ),
    )
    .orderBy(aiJobs.pullRequestId, desc(aiJobs.createdAt), desc(aiJobs.id));
  const countsByReview = await pressingFindingsOfReviews(
    db,
    reviews.map(({ id }) => id),
  );
  for (const { id, pullRequestId } of reviews) {
    const found = countsByReview.get(id);
    if (pullRequestId && found) counts.set(pullRequestId, found);
  }
  return counts;
}

/**
 * Counts the open critical and high findings of each AI review, keyed by its
 * job. A review without any is absent from the result.
 */
export async function pressingFindingsOfReviews(
  db: Pick<typeof database, "select">,
  jobIds: readonly string[],
) {
  const counts = new Map<string, PressingFindings>();
  if (jobIds.length === 0) return counts;
  const rows = await db
    .select({
      count: sql<number>`count(*)`.mapWith(Number),
      jobId: aiReviewItems.parentJobId,
      severity: aiReviewFindings.severity,
    })
    .from(aiReviewItems)
    .innerJoin(aiReviewFindings, eq(aiReviewFindings.itemId, aiReviewItems.id))
    .where(
      and(
        inArray(aiReviewItems.parentJobId, [...jobIds]),
        inArray(aiReviewFindings.severity, ["critical", "high"]),
        eq(aiReviewFindings.state, "anchored"),
        ne(aiReviewFindings.verdict, "refuted"),
        isNull(aiReviewFindings.dismissal),
        or(
          isNull(aiReviewFindings.followUp),
          eq(aiReviewFindings.followUp, "open"),
        ),
      ),
    )
    .groupBy(aiReviewItems.parentJobId, aiReviewFindings.severity);
  for (const { count, jobId, severity } of rows) {
    if (severity !== "critical" && severity !== "high") continue;
    const found = counts.get(jobId) ?? { critical: 0, high: 0 };
    counts.set(jobId, { ...found, [severity]: count });
  }
  return counts;
}
