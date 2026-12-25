import "server-only";

import { randomUUID } from "node:crypto";
import { TRPCError } from "@trpc/server";
import { and, desc, eq, inArray, or } from "drizzle-orm";
import {
  aiJobs,
  aiReviewFindings,
  aiReviewItems,
  pullRequests,
  repositoryLearnings,
  users,
} from "@/drizzle/schema";
import type { FindingDismissal } from "~/lib/finding-dismissal";
import type { db as database } from "~/server/db";
import { openDeepReviewFindingContent } from "~/server/review/deep/payload";
import { unclaimedFinding } from "~/server/review/deep/review-lineage";
import { visibleReviews } from "~/server/review/visible-reviews";
import { openVaultSecret, sealVaultSecret } from "~/server/security/vault";
import { requireWorkspaceMembership } from "~/server/workspaces/access";
import type { ReviewLearning } from "./deep/learnings";
import { queueMergeCheck } from "./merge-check";

type Database = typeof database;

/** The most learnings of one repository that are read back. */
const LEARNING_LIMIT = 300;

/** The sealed part of a learning. */
interface LearningContent {
  title: string;
  note: string | null;
}

/** Names the vault entry that seals one learning's wording. */
function learningSecret(workspaceId: string, recordId: string) {
  return { workspaceId, recordId, provider: "repository-learning" };
}

/** Loads a finding of a pull-request review the person sees. */
async function visibleFinding(db: Database, findingId: string, userId: string) {
  const [row] = await db
    .select({
      finding: aiReviewFindings,
      pullRequestId: pullRequests.id,
      repositoryId: pullRequests.repositoryId,
    })
    .from(aiReviewFindings)
    .innerJoin(aiReviewItems, eq(aiReviewFindings.itemId, aiReviewItems.id))
    .innerJoin(aiJobs, eq(aiReviewItems.parentJobId, aiJobs.id))
    .innerJoin(pullRequests, eq(aiJobs.pullRequestId, pullRequests.id))
    .where(
      and(
        eq(aiReviewFindings.id, findingId),
        visibleReviews(userId),
        eq(aiJobs.reviewScope, "pull_request"),
      ),
    )
    .limit(1);
  if (!row) {
    throw new TRPCError({ code: "NOT_FOUND", message: "Finding not found" });
  }
  await requireWorkspaceMembership(db, row.finding.workspaceId, userId);
  return row;
}

/**
 * Dismisses a finding and has the repository's later reviews learn from it.
 *
 * Dismissing it again replaces the reason and the note.
 */
export async function dismissFinding(
  db: Database,
  input: {
    dismissal: FindingDismissal;
    findingId: string;
    note: string | null;
    userId: string;
  },
) {
  const { finding, pullRequestId, repositoryId } = await visibleFinding(
    db,
    input.findingId,
    input.userId,
  );
  const content = await openDeepReviewFindingContent(finding);
  const id = randomUUID();
  const learned: LearningContent | undefined = content?.title
    ? { title: content.title, note: input.note }
    : undefined;
  const encryptedContent =
    learned &&
    (await sealVaultSecret(
      learningSecret(finding.workspaceId, id),
      JSON.stringify(learned),
    ));
  await db.transaction(async (tx) => {
    await tx
      .update(aiReviewFindings)
      .set({ dismissal: input.dismissal })
      .where(eq(aiReviewFindings.id, finding.id));
    await tx
      .delete(repositoryLearnings)
      .where(eq(repositoryLearnings.findingId, finding.id));
    // A finding whose wording cannot be read leaves nothing to learn.
    if (!encryptedContent) return;
    await tx.insert(repositoryLearnings).values({
      id,
      workspaceId: finding.workspaceId,
      repositoryId,
      findingId: finding.id,
      dismissal: input.dismissal,
      path: finding.path,
      encryptedContent,
      createdBy: input.userId,
    });
  });
  queueMergeCheck(db, pullRequestId);
}

/**
 * Takes a dismissal back, along with what was learned from it.
 *
 * Copies in people's own reviews repeat the dismissal, and the next automatic
 * review reads them, so it is taken back there too.
 */
export async function restoreFinding(
  db: Database,
  input: { findingId: string; userId: string },
) {
  const { finding, pullRequestId } = await visibleFinding(
    db,
    input.findingId,
    input.userId,
  );
  await db.transaction(async (tx) => {
    const [current] = await tx
      .select({ id: aiReviewFindings.id })
      .from(aiReviewFindings)
      .where(and(eq(aiReviewFindings.id, finding.id), unclaimedFinding()));
    const restored = await tx
      .update(aiReviewFindings)
      .set({ dismissal: null })
      .where(
        or(
          eq(aiReviewFindings.id, finding.id),
          // Once a later review follows it up, that review's record counts.
          current && eq(aiReviewFindings.earlierFindingId, finding.id),
        ),
      )
      .returning({ id: aiReviewFindings.id });
    await tx.delete(repositoryLearnings).where(
      inArray(
        repositoryLearnings.findingId,
        restored.map(({ id }) => id),
      ),
    );
  });
  queueMergeCheck(db, pullRequestId);
}

/** Lists what a repository's reviews have learned, newest first. */
export async function listRepositoryLearnings(
  db: Pick<Database, "select">,
  repositoryId: string,
): Promise<
  (ReviewLearning & { createdAt: Date; createdBy: string | null; id: string })[]
> {
  const rows = await db
    .select({ learning: repositoryLearnings, createdBy: users.displayName })
    .from(repositoryLearnings)
    .leftJoin(users, eq(repositoryLearnings.createdBy, users.id))
    .where(eq(repositoryLearnings.repositoryId, repositoryId))
    .orderBy(desc(repositoryLearnings.createdAt), desc(repositoryLearnings.id))
    .limit(LEARNING_LIMIT);
  const opened = await Promise.all(
    rows.map(async ({ createdBy, learning }) => {
      try {
        const { note, title } = JSON.parse(
          await openVaultSecret(
            learningSecret(learning.workspaceId, learning.id),
            learning.encryptedContent,
          ),
        ) as LearningContent;
        return [
          {
            id: learning.id,
            createdAt: learning.createdAt,
            createdBy,
            dismissal: learning.dismissal,
            note,
            path: learning.path,
            title,
          },
        ];
      } catch {
        // One entry that cannot be read must not hide the others.
        return [];
      }
    }),
  );
  return opened.flat();
}
