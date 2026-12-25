import "server-only";

import { and, eq } from "drizzle-orm";
import {
  aiJobs,
  aiPreferences,
  aiReviewFindings,
  providerConnections,
  pullRequests,
  repositories,
  reviewComments,
} from "@/drizzle/schema";
import type { db as database } from "~/server/db";
import { providerForReviewerWrite } from "~/server/providers/user-credentials";
import { publishedThreadForComment } from "~/server/review/comments";

type Database = typeof database;

/** Loads the published comments of the findings a review found addressed. */
async function addressedComments(db: Database, parentJobId: string) {
  return db
    .select({
      commentId: reviewComments.id,
      publishedAs: reviewComments.publishedAs,
      userId: reviewComments.userId,
      pullRequestNumber: pullRequests.number,
      repositoryExternalId: repositories.externalId,
      connection: providerConnections,
    })
    .from(aiReviewFindings)
    .innerJoin(aiJobs, eq(aiReviewFindings.followUpJobId, aiJobs.id))
    .innerJoin(
      aiPreferences,
      and(
        eq(aiPreferences.workspaceId, aiJobs.workspaceId),
        // Whoever publishes findings by hand also closes them by hand.
        eq(aiPreferences.autoPublishFindings, true),
      ),
    )
    .innerJoin(
      reviewComments,
      and(
        eq(aiReviewFindings.commentId, reviewComments.id),
        eq(reviewComments.status, "published"),
      ),
    )
    .innerJoin(pullRequests, eq(aiJobs.pullRequestId, pullRequests.id))
    .innerJoin(repositories, eq(pullRequests.repositoryId, repositories.id))
    .innerJoin(
      providerConnections,
      eq(repositories.connectionId, providerConnections.id),
    )
    .where(
      and(
        eq(aiReviewFindings.followUpJobId, parentJobId),
        eq(aiReviewFindings.followUp, "addressed"),
      ),
    );
}

/**
 * Resolves the conversations of findings the code no longer has.
 *
 * A conversation somebody replied in stays open: what they asked is theirs to
 * settle. A provider that refuses costs that conversation only, since the
 * review itself is complete.
 */
export async function resolveAddressedThreads(
  db: Database,
  parentJobId: string,
) {
  const comments = await addressedComments(db, parentJobId);
  // Each reviewer's own comments are theirs to resolve, while those of the
  // workspace connection are resolved together.
  const byIdentity = Map.groupBy(comments, ({ publishedAs, userId }) =>
    publishedAs === "reviewer" ? userId : null,
  );
  let resolved = 0;
  for (const group of byIdentity.values()) {
    const [scope] = group;
    if (!scope) continue;
    try {
      const { provider } = await providerForReviewerWrite(
        db,
        scope.connection,
        scope.userId,
        scope.publishedAs,
      );
      const threads = await provider.listInlineCommentThreads(
        scope.repositoryExternalId,
        scope.pullRequestNumber,
      );
      for (const { commentId } of group) {
        const thread = publishedThreadForComment(threads, commentId);
        if (thread?.status !== "open" || thread.comments.length > 1) continue;
        await provider.setInlineThreadResolution({
          repositoryExternalId: scope.repositoryExternalId,
          pullRequestNumber: scope.pullRequestNumber,
          threadExternalId: thread.externalId,
          resolved: true,
        });
        resolved += 1;
      }
    } catch (cause) {
      console.error("Addressed conversations could not be resolved", cause);
    }
  }
  return { resolved };
}
