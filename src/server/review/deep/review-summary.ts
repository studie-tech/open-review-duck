import "server-only";

import { eq } from "drizzle-orm";
import {
  aiJobs,
  aiPreferences,
  providerConnections,
  pullRequests,
  repositories,
  reviewSnapshots,
} from "@/drizzle/schema";
import { env } from "~/env";
import { pullRequestImportPath } from "~/lib/pull-request-link";
import type { db as database } from "~/server/db";
import { isLocalDeployment } from "~/server/deployment";
import { ProviderError } from "~/server/providers/types";
import { providerForReviewerWrite } from "~/server/providers/user-credentials";
import { deepReviewRunPayload } from "./payload";
import { reviewSummaryComment } from "./review-summary-comment";

type Database = typeof database;

/** What became of the summary a finished review called for. */
export type ReviewSummaryOutcome = "unwanted" | "posted" | "updated" | "failed";

/** Loads a finished review of a pull request with what its summary needs. */
async function summaryScope(db: Database, parentJobId: string) {
  const [scope] = await db
    .select({
      job: aiJobs,
      pullRequestId: pullRequests.id,
      pullRequestNumber: pullRequests.number,
      pullRequestUrl: pullRequests.webUrl,
      commentExternalId: pullRequests.summaryCommentExternalId,
      commentPublishedAs: pullRequests.summaryCommentPublishedAs,
      headSha: reviewSnapshots.headSha,
      repositoryExternalId: repositories.externalId,
      connection: providerConnections,
      wanted: aiPreferences.publishReviewSummary,
    })
    .from(aiJobs)
    .innerJoin(pullRequests, eq(aiJobs.pullRequestId, pullRequests.id))
    .innerJoin(reviewSnapshots, eq(aiJobs.snapshotId, reviewSnapshots.id))
    .innerJoin(repositories, eq(pullRequests.repositoryId, repositories.id))
    .innerJoin(
      providerConnections,
      eq(repositories.connectionId, providerConnections.id),
    )
    .innerJoin(aiPreferences, eq(aiPreferences.workspaceId, aiJobs.workspaceId))
    .where(eq(aiJobs.id, parentJobId))
    .limit(1);
  return scope;
}

/**
 * Keeps one comment on the pull request that sums up its latest review.
 *
 * The first review posts it and every later one rewrites it, so the summary
 * never piles up in the conversation. A comment somebody deleted is posted
 * again. A provider that refuses costs the summary only: the review is
 * complete, and the next one tries again.
 */
export async function publishReviewSummary(
  db: Database,
  parentJobId: string,
): Promise<ReviewSummaryOutcome> {
  const scope = await summaryScope(db, parentJobId);
  if (
    !scope?.wanted ||
    scope.job.kind !== "review" ||
    scope.job.parentJobId !== null ||
    scope.job.reviewScope !== "pull_request" ||
    scope.job.status !== "completed"
  ) {
    return "unwanted";
  }
  const run = await deepReviewRunPayload(db, scope.job);
  const files = run.items.filter(({ kind }) => kind === "file");
  const body = reviewSummaryComment({
    headSha: scope.headSha,
    files: {
      reviewed: files.filter(
        ({ state }) => state === "completed" || state === "reused",
      ).length,
      unchanged: files.filter(({ state }) => state === "reused").length,
      skipped: files.filter(({ state }) => state === "waived").length,
      failed: files.filter(({ state }) => state === "failed").length,
    },
    findings: run.findings.flatMap((finding) =>
      finding.publishable && finding.path !== null && finding.startLine !== null
        ? [{ ...finding, path: finding.path, startLine: finding.startLine }]
        : [],
    ),
    checks: run.checks,
    addressed: run.settledFindings.filter(
      ({ followUp }) => followUp === "addressed",
    ).length,
    // A local installation answers only on its owner's computer.
    reviewUrl:
      env.APP_URL && !isLocalDeployment()
        ? new URL(pullRequestImportPath(scope.pullRequestUrl), env.APP_URL).href
        : undefined,
  });
  const target = {
    repositoryExternalId: scope.repositoryExternalId,
    pullRequestNumber: scope.pullRequestNumber,
    body,
  };
  try {
    if (scope.commentExternalId) {
      const { provider } = await providerForReviewerWrite(
        db,
        scope.connection,
        scope.job.userId,
        scope.commentPublishedAs,
      );
      try {
        await provider.editPullRequestComment({
          ...target,
          commentExternalId: scope.commentExternalId,
        });
        return "updated";
      } catch (cause) {
        if (!(cause instanceof ProviderError && cause.status === 404)) {
          throw cause;
        }
      }
    }
    const { provider, publishedAs } = await providerForReviewerWrite(
      db,
      scope.connection,
      scope.job.userId,
    );
    const { externalId } = await provider.createPullRequestComment(target);
    await db
      .update(pullRequests)
      .set({
        summaryCommentExternalId: externalId,
        summaryCommentPublishedAs: publishedAs,
      })
      .where(eq(pullRequests.id, scope.pullRequestId));
    return "posted";
  } catch (cause) {
    console.error("Review summary could not be published", cause);
    return "failed";
  }
}
