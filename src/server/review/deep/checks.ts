import "server-only";

import { and, eq, gt, inArray, isNotNull, or, sql } from "drizzle-orm";
import { z } from "zod";
import { aiJobs, pullRequests, reviewCheckResults } from "@/drizzle/schema";
import { env } from "~/env";
import { mapWithLimit } from "~/lib/concurrency";
import { REVIEW_CHECK_OUTCOMES } from "~/lib/review-check";
import {
  deepReviewPromptBodies,
  loadAiPromptBodies,
} from "~/server/ai/prompt-store";
import type { db as database } from "~/server/db";
import {
  listReviewChecks,
  type ReviewCheck,
  recordReviewCheckResults,
} from "~/server/review/review-checks";
import { createDeepReviewContext, type DeepReviewContext } from "./context";
import { readFileDiff } from "./file-diff";
import { continuedReviews, earlierReviews } from "./review-lineage";
import { type ChecksPromptFile, checksUserPrompt } from "./review-prompts";
import type { DeepReviewValidationModel } from "./validate";

type Database = typeof database;

/** The largest share of a change the model reads to answer the checks. */
const MAX_DIFF_BYTES = Math.min(env.AI_MAX_SOURCE_BYTES, 400_000);
const MAX_OUTPUT_TOKENS = 6_000;
const MAX_EXPLANATION_LENGTH = 600;
const READ_CONCURRENCY = 6;

const NO_ANSWER = "The model gave no usable answer.";
const NOT_ASKED = "The review could not ask the model about this.";

const answersSchema = z.object({
  checks: z.array(
    z.object({
      id: z.string(),
      outcome: z.enum(REVIEW_CHECK_OUTCOMES),
      explanation: z.string(),
    }),
  ),
});
type Answer = Omit<z.infer<typeof answersSchema>["checks"][number], "id">;

/**
 * Collects what a pull request changes, as far as it fits.
 *
 * Small changes come first, so one generated file cannot crowd out the rest.
 * Whatever is left out is still named.
 */
async function changedFilesForChecks(
  context: DeepReviewContext,
): Promise<ChecksPromptFile[]> {
  const files = [...context.changedFiles()].sort(
    (left, right) =>
      left.additions + left.deletions - (right.additions + right.deletions) ||
      left.path.localeCompare(right.path),
  );
  const diffs = await mapWithLimit(files, READ_CONCURRENCY, async (file) =>
    file.isBinary ? undefined : await readFileDiff(context, file.path),
  );
  let remaining = MAX_DIFF_BYTES;
  return files.map((file, index) => {
    const diff = diffs[index];
    const size = diff ? Buffer.byteLength(diff.text) : 0;
    const shown = diff !== undefined && size <= remaining;
    if (shown) remaining -= size;
    return {
      path: file.path,
      previousPath: file.previousPath,
      changeType: file.changeType,
      diff: shown ? diff.text : null,
      truncated: shown && diff.truncated,
    };
  });
}

/**
 * Reads the model's answers, by the position each check was given. A check
 * answered twice, or without a reason, counts as not answered.
 */
function parseAnswers(text: string): Map<string, Answer> {
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  let parsed: unknown;
  try {
    parsed = JSON.parse(text.slice(start, end + 1));
  } catch {
    return new Map();
  }
  const answers = answersSchema.safeParse(parsed).data?.checks ?? [];
  return new Map(
    answers.flatMap(({ id, explanation, outcome }) => {
      const reason = explanation.trim().slice(0, MAX_EXPLANATION_LENGTH);
      const repeated = answers.filter((answer) => answer.id === id).length > 1;
      return reason && !repeated
        ? [[id, { outcome, explanation: reason }] as const]
        : [];
    }),
  );
}

/**
 * Lists the checks whose failure was accepted in the reviews before one.
 *
 * What the review it continues says stands. From the others it takes only what
 * was accepted there since, because their results also repeat what was accepted
 * earlier, even if somebody has taken that back.
 */
async function acceptedChecks(
  db: Database,
  review: typeof aiJobs.$inferSelect,
) {
  const reviews = continuedReviews(review, await earlierReviews(db, review));
  const previous =
    (review.automatic
      ? reviews.find(({ automatic }) => automatic)
      : undefined) ?? reviews.at(-1);
  if (!previous) return [];
  return db
    .select({
      acceptedAt: reviewCheckResults.acceptedAt,
      acceptedBy: reviewCheckResults.acceptedBy,
      checkId: reviewCheckResults.checkId,
      outcome: reviewCheckResults.outcome,
    })
    .from(reviewCheckResults)
    .innerJoin(aiJobs, eq(reviewCheckResults.jobId, aiJobs.id))
    .where(
      or(
        and(
          eq(reviewCheckResults.jobId, previous.id),
          isNotNull(reviewCheckResults.acceptedAt),
        ),
        and(
          inArray(
            reviewCheckResults.jobId,
            reviews.map(({ id }) => id),
          ),
          gt(
            reviewCheckResults.acceptedAt,
            sql`coalesce(${aiJobs.completedAt}, ${aiJobs.createdAt})`,
          ),
          gt(reviewCheckResults.acceptedAt, previous.createdAt),
        ),
      ),
    );
}

/** Asks the model about every check at once. */
async function askAboutChecks(
  db: Database,
  input: {
    checks: readonly ReviewCheck[];
    model: DeepReviewValidationModel;
    pullRequest: typeof pullRequests.$inferSelect;
    review: typeof aiJobs.$inferSelect;
  },
) {
  const [context, prompts] = await Promise.all([
    createDeepReviewContext(db, { job: input.review }),
    loadAiPromptBodies(db),
  ]);
  return parseAnswers(
    await input.model.generate({
      system: prompts["deep_review.checks.system"],
      prompt: checksUserPrompt(
        {
          pullRequest: input.pullRequest,
          files: await changedFilesForChecks(context),
          checks: input.checks.map((check, index) => ({
            ...check,
            id: `${index + 1}`,
          })),
        },
        deepReviewPromptBodies(prompts),
      ),
      maxOutputTokens: MAX_OUTPUT_TOKENS,
    }),
  );
}

/**
 * Holds a pull request against the checks its repository wrote down.
 *
 * One question answers them all, so ten checks cost about as much as one. A
 * model that cannot be reached is an error, so the caller can try again;
 * without a `model`, every check is recorded as undecided. What a reviewer
 * accepted in the review before stays accepted while the check comes out the
 * same.
 */
export async function runDeepReviewChecks(
  db: Database,
  input: {
    review: typeof aiJobs.$inferSelect;
    model?: DeepReviewValidationModel;
  },
) {
  const { review } = input;
  const pullRequest = await db.query.pullRequests.findFirst({
    where: eq(pullRequests.id, review.pullRequestId),
  });
  if (!pullRequest || review.reviewScope !== "pull_request") return;
  const checks = await listReviewChecks(db, pullRequest.repositoryId);
  if (checks.length === 0) return;
  const answered = await db.query.reviewCheckResults.findFirst({
    columns: { id: true },
    where: eq(reviewCheckResults.jobId, review.id),
  });
  if (answered) return;
  const [accepted, answers] = await Promise.all([
    acceptedChecks(db, review),
    input.model
      ? askAboutChecks(db, { checks, model: input.model, pullRequest, review })
      : new Map<string, Answer>(),
  ]);
  await recordReviewCheckResults(
    db,
    review,
    checks.map((check, index) => {
      const { explanation, outcome } = answers.get(`${index + 1}`) ?? {
        outcome: "inconclusive" as const,
        explanation: input.model ? NO_ANSWER : NOT_ASKED,
      };
      const earlier = accepted.find(
        (result) => result.checkId === check.id && result.outcome === outcome,
      );
      return {
        check,
        outcome,
        explanation,
        acceptedAt: earlier?.acceptedAt ?? null,
        acceptedBy: earlier?.acceptedBy ?? null,
      };
    }),
  );
}
