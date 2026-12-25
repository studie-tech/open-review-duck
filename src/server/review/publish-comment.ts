import "server-only";

import { randomUUID } from "node:crypto";
import { TRPCError } from "@trpc/server";
import { and, eq } from "drizzle-orm";
import type { z } from "zod";
import { aiJobs, reviewComments } from "@/drizzle/schema";
import { codeFence } from "~/lib/prompt-markdown";
import { providerLabel } from "~/lib/provider-labels";
import { UNIFIED_DIFF_CONTEXT_LINES } from "~/lib/side-by-side-diff";
import type { db as database } from "~/server/db";
import { LINE_OUTSIDE_DIFF_FAILURE } from "~/server/providers/http";
import { ProviderError } from "~/server/providers/types";
import { providerForReviewerWrite } from "~/server/providers/user-credentials";
import {
  claimCommentForPublicationRetry,
  findEquivalentUserComment,
  providerCommentBody,
  publicationAttemptKey,
  publishedThreadForComment,
} from "~/server/review/comments";
import { deepReviewFindingForPublication } from "~/server/review/deep/payload";
import { publishedComments } from "~/server/review/deep/review-lineage";
import {
  providerScopeForUnit,
  reviewUnitContainsLine,
  reviewUnitContainsRange,
} from "~/server/review/provider-thread";
import { holdPublishedSnapshots } from "~/server/review/published-snapshots";
import {
  committableSuggestion,
  suggestionBlock,
} from "~/server/review/suggested-change";
import { visibleReviews } from "~/server/review/visible-reviews";
import { snapshotFileSources } from "~/server/storage/snapshot-file-sources";
import { providerSyncErrorMessage } from "~/server/sync/error";
import type { publishReviewCommentSchema } from "~/validators/review";

type Database = typeof database;
type PublishReviewCommentInput = z.infer<typeof publishReviewCommentSchema>;

/**
 * Adds a finding's suggestion to its comment.
 *
 * The reviewer can commit it from the provider when it replaces the anchored
 * lines exactly. Otherwise it is quoted as code, so the advice is not lost and
 * nobody is offered a commit that would land on the wrong lines.
 */
async function findingCommentWithSuggestion(
  db: Database,
  scope: Awaited<ReturnType<typeof providerScopeForUnit>>,
  finding: Awaited<ReturnType<typeof deepReviewFindingForPublication>>,
): Promise<{ body: string; endLine?: number }> {
  const { body, suggestion } = finding;
  if (!suggestion) return { body };
  if (
    suggestion.matchesAnchor &&
    reviewUnitContainsRange(scope, suggestion.startLine, suggestion.endLine)
  ) {
    // An unreadable source costs the reviewer the commit button, never the
    // comment itself.
    const sources = await snapshotFileSources(
      db,
      scope.snapshotId,
      scope.path,
    ).catch(() => undefined);
    const change =
      sources &&
      committableSuggestion({
        existingCode: suggestion.existingCode,
        suggestionCode: suggestion.code,
        startLine: suggestion.startLine,
        endLine: suggestion.endLine,
        ...sources,
      });
    const block = change && suggestionBlock(scope.connection.provider, change);
    if (block) return { body: `${body}\n\n${block}`, endLine: change.endLine };
  }
  return {
    body: `${body}\n\nSuggested change:\n\n${codeFence(suggestion.code)}`,
  };
}

/**
 * Posts one review comment to the provider and records it on the unit.
 *
 * The tRPC mutation and automatic deep-review publishing share this path so a
 * finding the reviewer posts by hand and one the preference posts after a run
 * leave the same ledger row.
 */
export async function publishReviewComment(
  db: Database,
  userId: string,
  input: PublishReviewCommentInput,
) {
  const scope = await providerScopeForUnit(
    db,
    userId,
    input.unitId,
    "Synchronize the pull request before publishing a comment",
  );
  if (!reviewUnitContainsLine(scope, input.line)) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "The selected line is outside this review unit",
    });
  }

  let body = input.body;
  let endLine: number | undefined;
  let source: "user" | "ai" = "user";
  let aiResultIndex = input.aiFindingIndex ?? input.aiCommentIndex;
  if (
    input.aiJobId !== undefined &&
    (aiResultIndex !== undefined || input.aiFindingId !== undefined)
  ) {
    source = "ai";
    const job = await db.query.aiJobs.findFirst({
      where: and(
        eq(aiJobs.id, input.aiJobId),
        visibleReviews(userId),
        eq(aiJobs.pullRequestId, scope.pullRequestId),
        eq(aiJobs.snapshotId, scope.snapshotId),
        eq(aiJobs.status, "completed"),
      ),
    });
    if (input.aiFindingId !== undefined) {
      // Authorization is the job lookup above, unchanged; the row
      // predicates below only establish that the finding still describes
      // this line.
      if (job?.kind !== "review" || job.parentJobId !== null) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "This AI finding does not belong to the selected review",
        });
      }
      const finding = await deepReviewFindingForPublication(db, {
        findingId: input.aiFindingId,
        parentJobId: job.id,
        path: scope.path,
        line: input.line,
      });
      // Somebody may have posted it from another review that reports it.
      const published = (await publishedComments(db, [input.aiFindingId])).get(
        input.aiFindingId,
      );
      if (published) {
        const existing = await db.query.reviewComments.findFirst({
          where: eq(reviewComments.id, published),
        });
        if (existing) return existing;
      }
      aiResultIndex = finding.orderIndex;
      ({ body, endLine } = await findingCommentWithSuggestion(
        db,
        scope,
        finding,
      ));
    } else if (input.aiFindingIndex !== undefined) {
      const finding = job?.result?.findings[input.aiFindingIndex];
      if (
        job?.kind !== "review" ||
        !finding ||
        finding.path !== scope.path ||
        finding.line !== input.line
      ) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "This AI finding no longer matches the selected code",
        });
      }
      body = `**${finding.title}**\n\n${finding.body}`;
    } else {
      const proposal =
        job?.result?.commentProposals?.[input.aiCommentIndex ?? -1];
      if (
        job?.kind !== "explain" ||
        !job.question ||
        !proposal ||
        proposal.path !== scope.path ||
        proposal.line !== input.line
      ) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message:
            "This AI comment proposal no longer matches the selected code",
        });
      }
      body = input.body ?? proposal.body;
    }
  }
  if (!body) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "Comment text is required",
    });
  }

  let retryingPublication = false;
  let comment =
    source === "user"
      ? await findEquivalentUserComment(db, {
          pullRequestId: scope.pullRequestId,
          unitVersionId: scope.unitVersionId,
          userId,
          body,
          line: input.line,
        })
      : input.aiJobId !== undefined
        ? await db.query.reviewComments.findFirst({
            where: and(
              eq(reviewComments.aiJobId, input.aiJobId),
              eq(reviewComments.aiFindingIndex, aiResultIndex ?? -1),
            ),
          })
        : undefined;
  const existingCommentFound = comment !== undefined;
  if (comment?.status === "published") return comment;
  if (comment?.status === "failed" || comment?.status === "publishing") {
    comment = await claimCommentForPublicationRetry(db, comment.id);
    retryingPublication = comment !== undefined;
  }
  let { provider, publishedAs } = await providerForReviewerWrite(
    db,
    scope.connection,
    userId,
    comment?.userId === userId ? comment.publishedAs : undefined,
  );
  if (!comment && !existingCommentFound) {
    const publicationLeaseToken = randomUUID();
    // The comment is recorded before it is posted, on a snapshot retention
    // cannot retire until the record exists.
    [comment] = await db.transaction(async (tx) => {
      await holdPublishedSnapshots(tx, [scope.snapshotId]);
      return tx
        .insert(reviewComments)
        .values({
          pullRequestId: scope.pullRequestId,
          path: scope.path,
          unitVersionId: scope.unitVersionId,
          userId,
          aiJobId: input.aiJobId,
          aiFindingIndex: aiResultIndex,
          source,
          body,
          line: input.line,
          status: "publishing",
          publicationLeaseToken,
          publishedAs,
        })
        .onConflictDoNothing()
        .returning();
    });
  }
  if (!comment) {
    comment =
      input.aiJobId !== undefined
        ? await db.query.reviewComments.findFirst({
            where: and(
              eq(reviewComments.aiJobId, input.aiJobId),
              eq(reviewComments.aiFindingIndex, aiResultIndex ?? -1),
            ),
          })
        : undefined;
    if (comment?.status === "published") return comment;
    if (comment?.status === "failed" || comment?.status === "publishing") {
      comment = await claimCommentForPublicationRetry(db, comment.id);
      retryingPublication = comment !== undefined;
    }
  }
  if (!comment) {
    throw new TRPCError({
      code: "CONFLICT",
      message: "This comment is already being published",
    });
  }
  if (!comment.publicationLeaseToken) {
    throw new TRPCError({
      code: "CONFLICT",
      message: "This comment publication lease is unavailable",
    });
  }
  const publicationLeaseToken = comment.publicationLeaseToken;
  if (comment.userId === userId && comment.publishedAs !== publishedAs) {
    ({ provider, publishedAs } = await providerForReviewerWrite(
      db,
      scope.connection,
      userId,
      comment.publishedAs,
    ));
  }

  try {
    const existingThread = retryingPublication
      ? publishedThreadForComment(
          await provider.listInlineCommentThreads(
            scope.repositoryExternalId,
            scope.pullRequestNumber,
          ),
          comment.id,
        )
      : undefined;
    if (
      !existingThread &&
      (comment.body !== body || comment.userId !== userId)
    ) {
      // A retry can format a suggestion differently from the first attempt, or
      // come from somebody else who sees the review, and the record has to
      // match what the provider receives.
      await db
        .update(reviewComments)
        .set({ body, userId, publishedAs })
        .where(
          and(
            eq(reviewComments.id, comment.id),
            eq(reviewComments.publicationLeaseToken, publicationLeaseToken),
          ),
        );
    }
    const published = existingThread
      ? { externalId: existingThread.externalId }
      : await provider.publishInlineComment({
          repositoryExternalId: scope.repositoryExternalId,
          pullRequestNumber: scope.pullRequestNumber,
          headSha: scope.headSha,
          path: scope.path,
          line: input.line,
          endLine,
          side: scope.changeType === "deleted" ? "left" : "right",
          body: providerCommentBody(body, comment.id),
          idempotencyKey: publicationAttemptKey(comment.id),
        });
    const [updated] = await db
      .update(reviewComments)
      .set({
        status: "published",
        providerExternalId: published.externalId,
        publicationLeaseToken: null,
        error: null,
        publishedAt: new Date(),
      })
      .where(
        and(
          eq(reviewComments.id, comment.id),
          eq(reviewComments.status, "publishing"),
          eq(reviewComments.publicationLeaseToken, publicationLeaseToken),
        ),
      )
      .returning();
    if (!updated) {
      throw new Error("Comment publication lease was superseded");
    }
    return updated;
  } catch (cause) {
    const message =
      cause instanceof ProviderError &&
      cause.message.endsWith(LINE_OUTSIDE_DIFF_FAILURE)
        ? `${providerLabel(scope.connection.provider)} only accepts comments on changed lines and the ${UNIFIED_DIFF_CONTEXT_LINES} lines around them. Comment on a line inside the diff instead.`
        : providerSyncErrorMessage(scope.connection.provider, cause);
    await db
      .update(reviewComments)
      .set({
        status: "failed",
        publicationLeaseToken: null,
        error: message,
      })
      .where(
        and(
          eq(reviewComments.id, comment.id),
          eq(reviewComments.status, "publishing"),
          eq(reviewComments.publicationLeaseToken, publicationLeaseToken),
        ),
      );
    throw new TRPCError({
      code: "BAD_REQUEST",
      message,
      cause,
    });
  }
}
