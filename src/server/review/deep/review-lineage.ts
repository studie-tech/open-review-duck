import "server-only";

import {
  and,
  asc,
  eq,
  inArray,
  isNull,
  lt,
  ne,
  or,
  type SQL,
  sql,
} from "drizzle-orm";
import { QueryBuilder } from "drizzle-orm/pg-core";
import {
  aiJobs,
  aiReviewFindings,
  aiReviewItems,
  reviewComments,
  workspaceMembers,
} from "@/drizzle/schema";
import type { db as database } from "~/server/db";
import { aiJobsAboutNoUnit } from "~/server/review/snapshot-units";

type Database = typeof database;
type Finding = typeof aiReviewFindings.$inferSelect;

/** The outcomes that leave a review behind whose findings can be followed. */
const FINISHED_STATES = ["complete", "partial", "failed"] as const;

/** A finished review, as far as continuing from it goes. */
export interface FinishedReview {
  id: string;
  automatic: boolean;
  userId: string;
}

/** One review's record of a defect. */
export interface FindingRecord
  extends Pick<
    Finding,
    "id" | "commentId" | "dismissal" | "earlierFindingId" | "followUpJobId"
  > {
  reviewId: string;
}

/** The record of a defect that a review has to follow up. */
export interface FindingToFollow
  extends Pick<Finding, "id" | "commentId" | "dismissal"> {
  /** The record that was dismissed, which is what the repository learned from. */
  dismissedId: string;
  reviewId: string;
  /** Everybody in the workspace sees it, so it is not one person's to move. */
  shared: boolean;
}

/** Matches the finished whole-pull-request reviews of one pull request. */
export function finishedReviews(pullRequestId: string): SQL | undefined {
  return and(
    eq(aiJobs.pullRequestId, pullRequestId),
    eq(aiJobs.kind, "review"),
    eq(aiJobs.reviewScope, "pull_request"),
    eq(aiJobs.status, "completed"),
    inArray(aiJobs.deepReviewTerminalState, [...FINISHED_STATES]),
    isNull(aiJobs.parentJobId),
    aiJobsAboutNoUnit(aiJobs),
  );
}

/**
 * Picks the reviews that one review continues from, oldest first.
 *
 * Those are the last automatic one and the last one its author started. An
 * automatic review also continues from the last review of every other person.
 */
export function continuedReviews<T extends FinishedReview>(
  job: Pick<FinishedReview, "automatic" | "userId">,
  reviews: readonly T[],
): T[] {
  const last = new Map(
    reviews
      .filter(
        ({ automatic, userId }) =>
          automatic || job.automatic || userId === job.userId,
      )
      .map(({ automatic, id, userId }) => [automatic ? null : userId, id]),
  );
  const ids = new Set(last.values());
  return reviews.filter(({ id }) => ids.has(id));
}

/** Loads the finished reviews that started before one review, oldest first. */
export async function earlierReviews(
  db: Database,
  job: typeof aiJobs.$inferSelect,
) {
  return db
    .select({
      id: aiJobs.id,
      automatic: aiJobs.automatic,
      createdAt: aiJobs.createdAt,
      userId: aiJobs.userId,
    })
    .from(aiJobs)
    .where(
      and(
        finishedReviews(job.pullRequestId),
        lt(aiJobs.createdAt, job.createdAt),
        ne(aiJobs.id, job.id),
      ),
    )
    .orderBy(asc(aiJobs.createdAt));
}

/**
 * Loads the reuse keys of the files that a review need not read again.
 *
 * Only the reviews whose findings it continues count, because a file is
 * settled together with what was found in it. An automatic review leaves out
 * people's own reviews: it does not carry over what they kept to themselves.
 */
export async function reviewedFingerprints(
  db: Database,
  job: typeof aiJobs.$inferSelect,
): Promise<Set<string>> {
  if (job.reviewScope !== "pull_request") return new Set();
  const reviews = continuedReviews(job, await earlierReviews(db, job)).filter(
    ({ automatic }) => automatic || !job.automatic,
  );
  if (reviews.length === 0) return new Set();
  const items = await db
    .select({ fingerprint: aiReviewItems.fingerprint })
    .from(aiReviewItems)
    .where(
      and(
        inArray(
          aiReviewItems.parentJobId,
          reviews.map(({ id }) => id),
        ),
        inArray(aiReviewItems.state, ["completed", "reused"]),
      ),
    );
  return new Set(items.map(({ fingerprint }) => fingerprint));
}

/**
 * Matches the findings that no review holds.
 *
 * A review that failed or was cancelled lets go of what it had followed up.
 */
export function unclaimedFinding() {
  return or(
    isNull(aiReviewFindings.followUpJobId),
    inArray(
      aiReviewFindings.followUpJobId,
      new QueryBuilder()
        .select({ id: aiJobs.id })
        .from(aiJobs)
        .where(inArray(aiJobs.status, ["failed", "cancelled"])),
    ),
  );
}

/**
 * Finds the comment each of these findings is published in, if any.
 *
 * A finding and its copies in other reviews are one defect, so a comment
 * posted from any of them counts for all.
 */
export async function publishedComments(
  db: Database,
  findingIds: readonly string[],
): Promise<Map<string, string>> {
  if (findingIds.length === 0) return new Map();
  const findings = await db
    .select({
      id: aiReviewFindings.id,
      earlierFindingId: aiReviewFindings.earlierFindingId,
    })
    .from(aiReviewFindings)
    .where(inArray(aiReviewFindings.id, [...findingIds]));
  const ids = [
    ...new Set(
      findings.flatMap(({ earlierFindingId, id }) =>
        earlierFindingId ? [id, earlierFindingId] : [id],
      ),
    ),
  ];
  if (ids.length === 0) return new Map();
  const published = await db
    .select({
      id: aiReviewFindings.id,
      earlierFindingId: aiReviewFindings.earlierFindingId,
      commentId: reviewComments.id,
    })
    .from(aiReviewFindings)
    .innerJoin(aiReviewItems, eq(aiReviewFindings.itemId, aiReviewItems.id))
    .innerJoin(
      reviewComments,
      and(
        eq(reviewComments.status, "published"),
        or(
          eq(reviewComments.id, aiReviewFindings.commentId),
          and(
            eq(reviewComments.aiJobId, aiReviewItems.parentJobId),
            eq(reviewComments.aiFindingIndex, aiReviewFindings.orderIndex),
          ),
        ),
      ),
    )
    .where(
      or(
        inArray(aiReviewFindings.id, ids),
        inArray(aiReviewFindings.earlierFindingId, ids),
      ),
    );
  const comments = new Map(
    published.flatMap(({ commentId, earlierFindingId, id }) => [
      ...(earlierFindingId ? [[earlierFindingId, commentId] as const] : []),
      [id, commentId] as const,
    ]),
  );
  return new Map(
    findings.flatMap(({ earlierFindingId, id }) => {
      const comment =
        comments.get(id) ??
        (earlierFindingId ? comments.get(earlierFindingId) : undefined);
      return comment ? [[id, comment] as const] : [];
    }),
  );
}

/**
 * Picks the records a review follows up, one for each defect.
 *
 * Everybody sees an automatic review, so from people's own reviews it takes
 * only what is published on the pull request, or anything while its author is
 * `alone` in the workspace.
 *
 * A record that a later review follows up hands the defect on to that review.
 * Somebody's own review only copies a shared finding, so the shared record
 * stays the one that counts. A comment posted from a copy, and a dismissal of
 * it, still belong to the defect.
 *
 * `reviews` are the earlier ones, oldest first.
 */
export function findingsToFollow(
  job: Pick<FinishedReview, "automatic" | "userId">,
  reviews: readonly FinishedReview[],
  records: readonly FindingRecord[],
  alone: boolean,
): FindingToFollow[] {
  const reviewById = new Map(reviews.map((review) => [review.id, review]));
  const order = new Map(reviews.map(({ id }, index) => [id, index]));
  const recordById = new Map(records.map((record) => [record.id, record]));
  const continued = new Set(continuedReviews(job, reviews).map(({ id }) => id));

  /** Whether a record only copies one that is still followed on its own. */
  const isCopy = ({ earlierFindingId, reviewId }: FindingRecord) => {
    const earlier = earlierFindingId && recordById.get(earlierFindingId);
    return !!earlier && earlier.followUpJobId !== reviewId;
  };
  const copies = Map.groupBy(
    records
      .filter(isCopy)
      .sort(
        (a, b) => (order.get(a.reviewId) ?? 0) - (order.get(b.reviewId) ?? 0),
      ),
    ({ earlierFindingId }) => earlierFindingId,
  );

  const found = records.flatMap((record) => {
    const review = reviewById.get(record.reviewId);
    if (
      !review ||
      !continued.has(review.id) ||
      record.followUpJobId !== null ||
      isCopy(record)
    ) {
      return [];
    }
    if (
      job.automatic &&
      !review.automatic &&
      record.commentId === null &&
      !(alone && review.userId === job.userId)
    ) {
      return [];
    }
    const copied = copies.get(record.id) ?? [];
    // Restoring a copy takes back that person's dismissal, not a shared one.
    const latestByPerson = new Map(
      copied.map((copy) => [reviewById.get(copy.reviewId)?.userId, copy]),
    );
    const dismissed = [record, ...latestByPerson.values()].find(
      (candidate) =>
        candidate.dismissal !== null &&
        (candidate === record ||
          job.automatic ||
          reviewById.get(candidate.reviewId)?.userId === job.userId),
    );
    return [
      {
        id: record.id,
        reviewId: record.reviewId,
        commentId:
          [record, ...copied].find(({ commentId }) => commentId)?.commentId ??
          null,
        dismissal: dismissed?.dismissal ?? null,
        dismissedId: dismissed?.id ?? record.id,
        shared: review.automatic,
      },
    ];
  });
  // Of two records of one defect, the shared one goes first and is continued.
  return found.sort((a, b) => Number(b.shared) - Number(a.shared));
}

/** Loads the earlier findings that one review has to follow up. */
export async function loadFindingsToFollow(
  db: Database,
  job: typeof aiJobs.$inferSelect,
) {
  const reviews = await earlierReviews(db, job);
  if (reviews.length === 0) return [];
  const [records, teammate] = await Promise.all([
    db
      .select({
        id: aiReviewFindings.id,
        reviewId: aiReviewItems.parentJobId,
        commentId: sql<
          string | null
        >`coalesce(${aiReviewFindings.commentId}, ${reviewComments.id})`,
        dismissal: aiReviewFindings.dismissal,
        earlierFindingId: aiReviewFindings.earlierFindingId,
        followUpJobId: sql<
          string | null
        >`case when ${unclaimedFinding()} then null else ${aiReviewFindings.followUpJobId} end`,
      })
      .from(aiReviewFindings)
      .innerJoin(aiReviewItems, eq(aiReviewFindings.itemId, aiReviewItems.id))
      .leftJoin(
        reviewComments,
        and(
          eq(reviewComments.aiJobId, aiReviewItems.parentJobId),
          eq(reviewComments.aiFindingIndex, aiReviewFindings.orderIndex),
          eq(reviewComments.status, "published"),
        ),
      )
      .where(
        and(
          inArray(
            aiReviewItems.parentJobId,
            reviews.map(({ id }) => id),
          ),
          eq(aiReviewFindings.state, "anchored"),
          ne(aiReviewFindings.verdict, "refuted"),
        ),
      )
      .orderBy(asc(aiReviewFindings.orderIndex), asc(aiReviewFindings.id)),
    db.query.workspaceMembers.findFirst({
      columns: { userId: true },
      where: and(
        eq(workspaceMembers.workspaceId, job.workspaceId),
        ne(workspaceMembers.userId, job.userId),
      ),
    }),
  ]);
  const toFollow = findingsToFollow(job, reviews, records, !teammate);
  if (toFollow.length === 0) return [];
  const findings = await db.query.aiReviewFindings.findMany({
    where: inArray(
      aiReviewFindings.id,
      toFollow.map(({ id }) => id),
    ),
  });
  const findingById = new Map(findings.map((row) => [row.id, row]));
  return toFollow.flatMap((entry) => {
    const finding = findingById.get(entry.id);
    return finding ? [{ ...finding, ...entry }] : [];
  });
}
