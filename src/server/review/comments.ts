import { randomUUID } from "node:crypto";
import { TRPCError } from "@trpc/server";
import {
  and,
  desc,
  eq,
  inArray,
  isNull,
  lte,
  notExists,
  or,
  sql,
} from "drizzle-orm";
import { reviewComments } from "@/drizzle/schema";
import type { db as database } from "~/server/db";
import type {
  ProviderName,
  ProviderReviewThread,
} from "~/server/providers/types";
import { pullRequestComments } from "~/server/review/snapshot-units";

type Database = typeof database;

/** The pull request whose ledger is read, and the provider that numbered it. */
export interface CommentLedgerScope {
  provider: ProviderName;
  pullRequestId: string;
}

/** The parts of a provider conversation that locate its ledger rows. */
type LedgerThread = Pick<
  ProviderReviewThread,
  "externalId" | "line" | "path"
> & {
  comments: { externalId: string }[];
};

const COMMENT_MARKER = /\n?<!-- reviewduck-comment:([0-9a-f-]{36}) -->/i;
const COMMENT_MARKER_PATTERN = new RegExp(COMMENT_MARKER.source, "gi");

/** Appends an invisible provider-side identifier used to reconcile ambiguous publishes. */
export function providerCommentBody(body: string, commentId: string) {
  return `${body}\n\n<!-- reviewduck-comment:${commentId} -->`;
}

/** Derives one stable provider idempotency key for a logical comment. */
export function publicationAttemptKey(commentId: string) {
  return commentId;
}

/**
 * Carries an existing comment's publication marker onto its rewritten body.
 *
 * The conversation reaches the reviewer with the marker stripped, so an edited
 * body arrives without it. Losing it would leave the publication unreconcilable
 * with its local record, which is what stops a retry publishing twice.
 */
export function rewrittenProviderCommentBody(
  existingBody: string,
  body: string,
) {
  // The canonical marker is appended last, so a marker quoted in the comment
  // text ahead of it must not be the one carried across.
  const commentId = [...existingBody.matchAll(COMMENT_MARKER_PATTERN)].at(
    -1,
  )?.[1];
  return commentId ? providerCommentBody(body, commentId) : body;
}

/** Removes ReviewDuck's invisible publication marker before rendering a conversation. */
export function visibleProviderCommentBody(body: string) {
  return body.replace(COMMENT_MARKER_PATTERN, "").trimEnd();
}

/** Finds a provider thread that already contains a locally identified comment. */
export function publishedThreadForComment(
  threads: ProviderReviewThread[],
  commentId: string,
) {
  const marker = `<!-- reviewduck-comment:${commentId} -->`;
  return threads.find((thread) =>
    thread.comments.some((comment) => comment.body.includes(marker)),
  );
}

/**
 * Finds the latest equivalent user comment so retries reuse one publication
 * record: on the same code of the same pull request when the unit is read
 * from versions, so a comment written on an earlier snapshot holding that
 * code is the same comment, and otherwise on the same `review_unit` row.
 */
export async function findEquivalentUserComment(
  db: Database,
  input: {
    /** The unit's row, which a unit read from rows is matched by. */
    unitId: string | null;
    /** The pull request and version of a unit read from versions. */
    pullRequestId: string;
    unitVersionId: string | null;
    userId: string;
    body: string;
    line: number;
  },
) {
  return db.query.reviewComments.findFirst({
    where: and(
      input.unitVersionId
        ? and(
            eq(reviewComments.unitVersionId, input.unitVersionId),
            eq(reviewComments.pullRequestId, input.pullRequestId),
          )
        : input.unitId === null
          ? sql`false`
          : eq(reviewComments.unitId, input.unitId),
      eq(reviewComments.userId, input.userId),
      eq(reviewComments.source, "user"),
      eq(reviewComments.body, input.body),
      eq(reviewComments.line, input.line),
      // A reply carries its own provider identifier and opened no
      // conversation. It is a record of authorship, never a publication this
      // one could stand in for: matching it would let a new inline comment
      // report itself as already posted on the strength of a reply that
      // happened to say the same thing on the same line.
      isNull(reviewComments.providerCommentExternalId),
    ),
    orderBy: [desc(reviewComments.createdAt)],
  });
}

/** Atomically leases a failed or stale in-flight comment for one publication retry. */
export async function claimCommentForPublicationRetry(
  db: Database,
  commentId: string,
) {
  const staleBefore = new Date(Date.now() - 5 * 60_000);
  const publicationLeaseToken = randomUUID();
  const [claimed] = await db
    .update(reviewComments)
    .set({ status: "publishing", error: null, publicationLeaseToken })
    .where(
      and(
        eq(reviewComments.id, commentId),
        or(
          eq(reviewComments.status, "failed"),
          and(
            eq(reviewComments.status, "publishing"),
            lte(reviewComments.updatedAt, staleBefore),
          ),
        ),
      ),
    )
    .returning();
  return claimed;
}

/** Reads the ledger scope of the pull request a provider thread belongs to. */
export function commentLedgerScope(scope: {
  connection: { provider: ProviderName };
  pullRequestId: string;
}): CommentLedgerScope {
  return {
    provider: scope.connection.provider,
    pullRequestId: scope.pullRequestId,
  };
}

/**
 * Names a reply the way the ledger records it.
 *
 * Azure DevOps numbers the comments of every thread from one, so a reply id
 * repeats across the threads of one pull request and is recorded together
 * with its thread. Other providers' comment ids are unique on their own.
 */
export function ledgerReplyId(
  provider: ProviderName,
  threadExternalId: string,
  commentExternalId: string,
) {
  return provider === "azure_devops"
    ? `${threadExternalId}/${commentExternalId}`
    : commentExternalId;
}

/**
 * Matches the reply rows recorded for some comments of one thread.
 *
 * An Azure DevOps reply row that holds only the comment's own id could belong
 * to any thread, so it matches only on this thread's file and line.
 */
function replyRows(
  db: Database,
  scope: CommentLedgerScope,
  thread: LedgerThread,
  commentIds: readonly string[],
) {
  const recorded = inArray(
    reviewComments.providerCommentExternalId,
    commentIds.map((id) =>
      ledgerReplyId(scope.provider, thread.externalId, id),
    ),
  );
  if (scope.provider !== "azure_devops") return recorded;
  return or(
    recorded,
    and(
      inArray(reviewComments.providerCommentExternalId, [...commentIds]),
      eq(reviewComments.line, thread.line),
      pullRequestComments(db, scope.pullRequestId, thread.path),
    ),
  );
}

/**
 * Matches the ledger rows recorded for one provider comment of a pull request.
 *
 * A root comment is recorded against the conversation it opened and a reply
 * against itself. The first comment of a conversation is found under either
 * key, but a reply that leads it because the provider dropped a deleted root
 * keeps its own row, so the conversation's row counts only without one.
 */
export function publishedCommentRows(
  db: Database,
  scope: CommentLedgerScope,
  thread: LedgerThread,
  commentExternalId: string,
) {
  const conversationId = publishedCommentId(thread, commentExternalId);
  const reply = and(
    pullRequestComments(db, scope.pullRequestId),
    replyRows(db, scope, thread, [commentExternalId]),
  );
  if (!conversationId) return reply;
  return and(
    pullRequestComments(db, scope.pullRequestId),
    or(
      reply,
      and(
        eq(reviewComments.providerExternalId, conversationId),
        notExists(
          db
            .select({ id: reviewComments.id })
            .from(reviewComments)
            .where(reply),
        ),
      ),
    ),
  );
}

/**
 * Names the ledger row one comment of a conversation was published as.
 *
 * `publishInlineComment` opens a conversation and returns the identifier the
 * provider gives that conversation: a discussion on GitLab, a thread on Azure
 * DevOps, and the root comment on GitHub, which is what GitHub keys a thread
 * by. So the ledger is keyed by conversation, and only the comment a
 * conversation hangs from is ever a row of it — a reply is keyed by its own
 * identifier instead.
 */
export function publishedCommentId(
  thread: { comments: { externalId: string }[]; externalId: string },
  commentExternalId: string,
) {
  return thread.comments[0]?.externalId === commentExternalId
    ? thread.externalId
    : undefined;
}

/**
 * Returns the ledger row ReviewDuck stored for one provider comment.
 *
 * The workspace connection used to speak for every member, so authorship and
 * the identity that posted live here: a root comment through the conversation
 * it opened, a reply through its own identifier. A comment ReviewDuck did not
 * publish has no row and stays open to whoever the provider itself would allow.
 */
export async function publishedCommentLedger(
  db: typeof database,
  scope: CommentLedgerScope,
  thread: LedgerThread,
  commentExternalId: string,
) {
  const [owned] = await db
    .select({
      userId: reviewComments.userId,
      publishedAs: reviewComments.publishedAs,
    })
    .from(reviewComments)
    .where(
      and(
        eq(reviewComments.status, "published"),
        publishedCommentRows(db, scope, thread, commentExternalId),
      ),
    )
    .limit(1);
  return owned;
}

/**
 * Refuses one reviewer's change to a comment ReviewDuck published for another.
 *
 * Editing puts words in their mouth and deleting takes their feedback away,
 * and the provider records neither as anyone but the shared connection. The
 * ledger is returned so the write can reuse the identity it already loaded.
 */
export async function assertCommentIsTheReviewersToChange(
  db: typeof database,
  userId: string,
  scope: CommentLedgerScope,
  thread: LedgerThread,
  commentExternalId: string,
) {
  const ledger = await publishedCommentLedger(
    db,
    scope,
    thread,
    commentExternalId,
  );
  if (ledger?.userId && ledger.userId !== userId) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message:
        "Another reviewer published this comment through ReviewDuck. Only they can change it.",
    });
  }
  return ledger;
}

/**
 * Drops the local record of comments that no longer exist at the provider.
 *
 * The ledger of what ReviewDuck published is what marks an AI finding as
 * posted and hides a duplicate of the provider conversation, so a deleted
 * comment has to leave it or the reviewer keeps being told it is still there.
 */
export async function forgetPublishedComments(
  db: typeof database,
  scope: CommentLedgerScope,
  thread: LedgerThread,
  gone: {
    commentIds?: readonly (string | undefined)[];
    conversationIds?: readonly (string | undefined)[];
  },
) {
  const conversationIds = [...new Set(gone.conversationIds ?? [])].filter(
    (id): id is string => Boolean(id),
  );
  const commentIds = [...new Set(gone.commentIds ?? [])].filter(
    (id): id is string => Boolean(id),
  );
  // A root comment is recorded against the conversation it opened and a reply
  // against itself, so both keys are given up together.
  const named = [
    ...(conversationIds.length
      ? [inArray(reviewComments.providerExternalId, conversationIds)]
      : []),
    ...(commentIds.length ? [replyRows(db, scope, thread, commentIds)] : []),
  ];
  if (named.length === 0) return;
  await db
    .delete(reviewComments)
    .where(and(pullRequestComments(db, scope.pullRequestId), or(...named)));
}
