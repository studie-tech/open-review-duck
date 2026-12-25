import "server-only";

import { randomUUID } from "node:crypto";
import { TRPCError } from "@trpc/server";
import { and, asc, count, eq, inArray } from "drizzle-orm";
import {
  aiJobs,
  repositories,
  reviewCheckResults,
  reviewChecks,
  users,
} from "@/drizzle/schema";
import {
  REVIEW_CHECK_LIMIT,
  type ReviewCheckOutcome,
} from "~/lib/review-check";
import type { db as database } from "~/server/db";
import { visibleReviews } from "~/server/review/visible-reviews";
import { openVaultSecret, sealVaultSecret } from "~/server/security/vault";
import { requireWorkspaceMembership } from "~/server/workspaces/access";
import { queueMergeCheck, updateRepositoryMergeChecks } from "./merge-check";

type Database = typeof database;

/** What a team wrote down for its pull requests to be held against. */
export interface ReviewCheck {
  id: string;
  name: string;
  instructions: string;
}

/** The sealed part of a check. */
type CheckContent = Omit<ReviewCheck, "id">;

/** The sealed part of what a review concluded about a check. */
interface ResultContent {
  name: string;
  explanation: string;
}

/** Names the vault entry that seals one check. */
function checkSecret(workspaceId: string, recordId: string) {
  return { workspaceId, recordId, provider: "review-check" };
}

/** Names the vault entry that seals one result. */
function resultSecret(workspaceId: string, recordId: string) {
  return { workspaceId, recordId, provider: "review-check-result" };
}

/** Opens the sealed part of a check. */
async function checkContent({
  encryptedContent,
  id,
  workspaceId,
}: typeof reviewChecks.$inferSelect) {
  return JSON.parse(
    await openVaultSecret(checkSecret(workspaceId, id), encryptedContent),
  ) as CheckContent;
}

/** Lists the checks of a repository, oldest first. */
export async function listReviewChecks(
  db: Pick<Database, "select">,
  repositoryId: string,
): Promise<ReviewCheck[]> {
  const rows = await db
    .select()
    .from(reviewChecks)
    .where(eq(reviewChecks.repositoryId, repositoryId))
    .orderBy(asc(reviewChecks.createdAt), asc(reviewChecks.id));
  return Promise.all(
    rows.map(async (row) => ({ id: row.id, ...(await checkContent(row)) })),
  );
}

/**
 * Adds a check to a repository, or rewrites the one `id` names. New
 * instructions ask something else, so what reviews concluded about the old ones
 * no longer counts for the check.
 */
export async function saveReviewCheck(
  db: Database,
  input: CheckContent & {
    id?: string;
    repositoryId: string;
    workspaceId: string;
  },
) {
  const { repositoryId, workspaceId } = input;
  const id = input.id ?? randomUUID();
  const encryptedContent = await sealVaultSecret(
    checkSecret(workspaceId, id),
    JSON.stringify({
      name: input.name,
      instructions: input.instructions,
    } satisfies CheckContent),
  );
  if (input.id) {
    const changed = await db.transaction(async (tx) => {
      const [existing] = await tx
        .select()
        .from(reviewChecks)
        .where(
          and(
            eq(reviewChecks.id, id),
            eq(reviewChecks.repositoryId, repositoryId),
            eq(reviewChecks.workspaceId, workspaceId),
          ),
        )
        .for("update");
      if (!existing) throw new TRPCError({ code: "NOT_FOUND" });
      await tx
        .update(reviewChecks)
        .set({ encryptedContent })
        .where(eq(reviewChecks.id, id));
      const { instructions } = await checkContent(existing);
      if (instructions === input.instructions) return false;
      await tx
        .update(reviewCheckResults)
        .set({ checkId: null })
        .where(eq(reviewCheckResults.checkId, id));
      return true;
    });
    if (changed) await updateRepositoryMergeChecks(db, repositoryId);
    return;
  }
  await db.transaction(async (tx) => {
    // Locked, so two people adding a check at once cannot pass the limit.
    const [repository] = await tx
      .select({ id: repositories.id })
      .from(repositories)
      .where(
        and(
          eq(repositories.id, repositoryId),
          eq(repositories.workspaceId, workspaceId),
        ),
      )
      .for("update");
    if (!repository) throw new TRPCError({ code: "NOT_FOUND" });
    const [existing] = await tx
      .select({ total: count() })
      .from(reviewChecks)
      .where(eq(reviewChecks.repositoryId, repositoryId));
    if ((existing?.total ?? 0) >= REVIEW_CHECK_LIMIT) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: `A repository can have ${REVIEW_CHECK_LIMIT} checks`,
      });
    }
    await tx
      .insert(reviewChecks)
      .values({ id, workspaceId, repositoryId, encryptedContent });
  });
  await updateRepositoryMergeChecks(db, repositoryId);
}

/** Removes a check. What reviews concluded about it stays readable. */
export async function removeReviewCheck(
  db: Database,
  input: { id: string; workspaceId: string },
) {
  const [removed] = await db
    .delete(reviewChecks)
    .where(
      and(
        eq(reviewChecks.id, input.id),
        eq(reviewChecks.workspaceId, input.workspaceId),
      ),
    )
    .returning({ repositoryId: reviewChecks.repositoryId });
  if (removed) await updateRepositoryMergeChecks(db, removed.repositoryId);
}

/**
 * Records what a review concluded about each check, once. A conclusion about a
 * check that was removed or rewritten in the meantime does not count for it.
 */
export async function recordReviewCheckResults(
  db: Database,
  review: { id: string; workspaceId: string },
  results: readonly {
    check: ReviewCheck;
    explanation: string;
    outcome: ReviewCheckOutcome;
    acceptedAt: Date | null;
    acceptedBy: string | null;
  }[],
) {
  if (results.length === 0) return;
  const { workspaceId } = review;
  await db.transaction(async (tx) => {
    const rows = await tx
      .select()
      .from(reviewChecks)
      .where(
        inArray(
          reviewChecks.id,
          results.map(({ check }) => check.id),
        ),
      )
      .for("share");
    const current = new Map(
      await Promise.all(
        rows.map(
          async (row) =>
            [row.id, (await checkContent(row)).instructions] as const,
        ),
      ),
    );
    await tx
      .insert(reviewCheckResults)
      .values(
        await Promise.all(
          results.map(async ({ check, explanation, ...result }, position) => {
            const id = randomUUID();
            return {
              ...result,
              id,
              workspaceId,
              jobId: review.id,
              checkId:
                current.get(check.id) === check.instructions ? check.id : null,
              position,
              encryptedContent: await sealVaultSecret(
                resultSecret(workspaceId, id),
                JSON.stringify({
                  name: check.name,
                  explanation,
                } satisfies ResultContent),
              ),
            };
          }),
        ),
      )
      .onConflictDoNothing();
  });
}

/** Reads what a review concluded about each check, in the checks' order. */
export async function reviewCheckResultsOf(
  db: Pick<Database, "select">,
  jobId: string,
) {
  const rows = await db
    .select({ result: reviewCheckResults, acceptedBy: users.displayName })
    .from(reviewCheckResults)
    .leftJoin(users, eq(reviewCheckResults.acceptedBy, users.id))
    .where(eq(reviewCheckResults.jobId, jobId))
    .orderBy(asc(reviewCheckResults.position));
  return Promise.all(
    rows.map(async ({ acceptedBy, result }) => {
      let content: ResultContent | undefined;
      try {
        content = JSON.parse(
          await openVaultSecret(
            resultSecret(result.workspaceId, result.id),
            result.encryptedContent,
          ),
        ) as ResultContent;
      } catch {
        // The outcome still counts when its wording cannot be read.
      }
      return {
        id: result.id,
        name: content?.name ?? "Unreadable check",
        explanation: content?.explanation ?? "",
        outcome: result.outcome,
        accepted: result.acceptedAt !== null,
        acceptedBy,
      };
    }),
  );
}

/**
 * Accepts what a check found wrong in a review the person sees, or takes that
 * back. An accepted result no longer holds back the merge check.
 */
export async function acceptReviewCheckResult(
  db: Database,
  input: { accepted: boolean; resultId: string; userId: string },
) {
  const [found] = await db
    .select({
      pullRequestId: aiJobs.pullRequestId,
      workspaceId: reviewCheckResults.workspaceId,
    })
    .from(reviewCheckResults)
    .innerJoin(aiJobs, eq(reviewCheckResults.jobId, aiJobs.id))
    .where(
      and(
        eq(reviewCheckResults.id, input.resultId),
        visibleReviews(input.userId),
      ),
    );
  if (!found) throw new TRPCError({ code: "NOT_FOUND" });
  await requireWorkspaceMembership(db, found.workspaceId, input.userId);
  await db
    .update(reviewCheckResults)
    .set({
      acceptedAt: input.accepted ? new Date() : null,
      acceptedBy: input.accepted ? input.userId : null,
    })
    .where(eq(reviewCheckResults.id, input.resultId));
  queueMergeCheck(db, found.pullRequestId);
}
