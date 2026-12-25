import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import {
  aiJobs,
  pullRequests,
  reviewCheckResults,
  users,
  workspaces,
} from "@/drizzle/schema";
import { db } from "~/server/db";
import {
  acceptReviewCheckResult,
  listReviewChecks,
  removeReviewCheck,
  reviewCheckResultsOf,
  saveReviewCheck,
} from "~/server/review/review-checks";
import { createAiReviewFixture } from "~/test/ai-review-fixture";
import {
  createMovedCodeFixture,
  publishFixtureRevision,
} from "~/test/moved-code-fixture";
import { runDeepReviewChecks } from "./checks";
import type { DeepReviewValidationModelRequest } from "./validate";

vi.mock("~/server/providers/credentials", async (importOriginal) => ({
  ...(await importOriginal<typeof import("~/server/providers/credentials")>()),
  providerForConnection: async () => ({
    listRepositoryFiles: async () => [],
    getFileContent: async () => undefined,
  }),
}));

let ownerId: string;
let workspaceId: string;
let pullRequestId: string;
let repositoryId: string;
let snapshotId: string;

const generate =
  vi.fn<(request: DeepReviewValidationModelRequest) => Promise<string>>();

/** Writes the model's answer to the checks. */
function answering(
  ...checks: { id: string; outcome: string; explanation: string }[]
) {
  return `Here you go: ${JSON.stringify({ checks })}`;
}

/** Starts a review of the fixture's newest revision. */
async function startReview(automatic = false) {
  const { jobId } = await createAiReviewFixture({
    automatic,
    workspaceId,
    pullRequestId,
    snapshotId,
    userId: ownerId,
  });
  const review = await db.query.aiJobs.findFirst({
    where: eq(aiJobs.id, jobId),
  });
  if (!review) throw new Error("Review missing");
  return review;
}

beforeAll(async () => {
  ({ ownerId, workspaceId, pullRequestId } = await createMovedCodeFixture());
  const pullRequest = await db.query.pullRequests.findFirst({
    where: eq(pullRequests.id, pullRequestId),
  });
  if (!pullRequest) throw new Error("Pull request missing");
  repositoryId = pullRequest.repositoryId;
  ({ snapshotId } = await publishFixtureRevision({
    workspaceId,
    pullRequestId,
    headSha: "c".repeat(40),
    version: 2,
    files: [
      {
        path: "src/a.ts",
        previousContent: "export const a = 1;\n",
        content: "export const a = 2;\n",
        changeType: "modified",
      },
      {
        path: "src/huge.ts",
        content: "export const row = 1;\n".repeat(2_000),
        changeType: "added",
      },
      {
        path: "config/.env",
        content: "TOKEN=1\n",
        changeType: "added",
      },
    ],
  }));
  for (const name of ["Changelog", "Tests"]) {
    await saveReviewCheck(db, {
      workspaceId,
      repositoryId,
      name,
      instructions: `Has <${name}>`,
    });
  }
});

beforeEach(async () => {
  generate.mockReset();
  await db.delete(aiJobs).where(eq(aiJobs.workspaceId, workspaceId));
});

afterAll(async () => {
  await db.delete(pullRequests).where(eq(pullRequests.id, pullRequestId));
  await db.delete(workspaces).where(eq(workspaces.id, workspaceId));
  await db.delete(users).where(eq(users.id, ownerId));
});

it("asks once about every check and records each answer", async () => {
  const review = await startReview();
  generate.mockResolvedValue(
    answering({ id: "1", outcome: "failed", explanation: " No entry. " }),
  );
  await runDeepReviewChecks(db, { review, model: { generate } });
  await runDeepReviewChecks(db, { review, model: { generate } });

  expect(generate).toHaveBeenCalledTimes(1);
  const prompt = generate.mock.calls[0]?.[0].prompt ?? "";
  expect(prompt).toContain("-export const a = 1;\n+export const a = 2;");
  expect(prompt).toContain('<check id="2" name="Tests">\nHas &lt;Tests&gt;');
  // Secrets stay out, and a diff that was cut short says so.
  expect(prompt).toMatch(/path="config\/\.env"[^>]*>\n\(diff not shown\)/);
  expect(prompt).toMatch(/path="src\/huge\.ts"[^>]* truncated="true"/);
  await expect(reviewCheckResultsOf(db, review.id)).resolves.toMatchObject([
    { name: "Changelog", outcome: "failed", explanation: "No entry." },
    {
      name: "Tests",
      outcome: "inconclusive",
      explanation: "The model gave no usable answer.",
    },
  ]);
});

it("leaves every check undecided without a model", async () => {
  const review = await startReview();
  await runDeepReviewChecks(db, { review });
  const undecided = {
    outcome: "inconclusive",
    explanation: "The review could not ask the model about this.",
  };
  await expect(reviewCheckResultsOf(db, review.id)).resolves.toMatchObject([
    undecided,
    undecided,
  ]);
});

it("takes no answer that is given twice or without a reason", async () => {
  const review = await startReview();
  generate.mockResolvedValue(
    answering(
      { id: "1", outcome: "failed", explanation: "No entry." },
      { id: "1", outcome: "passed", explanation: "Has one." },
      { id: "2", outcome: "passed", explanation: "  " },
    ),
  );
  await runDeepReviewChecks(db, { review, model: { generate } });
  await expect(reviewCheckResultsOf(db, review.id)).resolves.toMatchObject([
    { outcome: "inconclusive" },
    { outcome: "inconclusive" },
  ]);
});

it("does not count an answer about instructions that changed since", async () => {
  const review = await startReview();
  const [changelog] = await listReviewChecks(db, repositoryId);
  if (!changelog) throw new Error("Check missing");
  generate.mockImplementation(async () => {
    await saveReviewCheck(db, {
      ...changelog,
      workspaceId,
      repositoryId,
      instructions: "Has <Changelog> and a link",
    });
    return answering(
      { id: "1", outcome: "passed", explanation: "Has one." },
      { id: "2", outcome: "passed", explanation: "Has some." },
    );
  });
  await runDeepReviewChecks(db, { review, model: { generate } });
  const results = await db.query.reviewCheckResults.findMany({
    columns: { checkId: true },
    where: eq(reviewCheckResults.jobId, review.id),
    orderBy: reviewCheckResults.position,
  });
  expect(results).toEqual([{ checkId: null }, { checkId: expect.any(String) }]);
});

it("records nothing when the model cannot be reached", async () => {
  const review = await startReview();
  generate.mockRejectedValue(new Error("Unavailable"));
  await expect(
    runDeepReviewChecks(db, { review, model: { generate } }),
  ).rejects.toThrow("Unavailable");
  await expect(reviewCheckResultsOf(db, review.id)).resolves.toEqual([]);
});

it("keeps what a reviewer accepted while it comes out the same", async () => {
  const first = await startReview();
  generate.mockResolvedValue(
    answering(
      { id: "1", outcome: "failed", explanation: "No entry." },
      { id: "2", outcome: "failed", explanation: "No tests." },
    ),
  );
  await runDeepReviewChecks(db, { review: first, model: { generate } });
  for (const { id } of await reviewCheckResultsOf(db, first.id)) {
    await acceptReviewCheckResult(db, {
      accepted: true,
      resultId: id,
      userId: ownerId,
    });
  }
  const second = await startReview();
  generate.mockResolvedValue(
    answering(
      { id: "1", outcome: "failed", explanation: "Still no entry." },
      { id: "2", outcome: "inconclusive", explanation: "Cannot tell." },
    ),
  );
  await runDeepReviewChecks(db, { review: second, model: { generate } });
  await expect(reviewCheckResultsOf(db, second.id)).resolves.toMatchObject([
    { outcome: "failed", accepted: true },
    { outcome: "inconclusive", accepted: false },
  ]);
});

it("follows the shared review, and what was accepted beside it", async () => {
  generate.mockResolvedValue(
    answering(
      { id: "1", outcome: "failed", explanation: "No entry." },
      { id: "2", outcome: "failed", explanation: "No tests." },
    ),
  );
  /** Accepts one of a review's results, or takes that back. */
  async function accept(jobId: string, index: number, accepted: boolean) {
    const results = await reviewCheckResultsOf(db, jobId);
    await acceptReviewCheckResult(db, {
      accepted,
      resultId: results[index]?.id ?? "",
      userId: ownerId,
    });
  }
  const shared = await startReview(true);
  await runDeepReviewChecks(db, { review: shared, model: { generate } });
  const personal = await startReview();
  await accept(shared.id, 0, true);
  await runDeepReviewChecks(db, { review: personal, model: { generate } });
  await db
    .update(aiJobs)
    .set({ completedAt: new Date() })
    .where(eq(aiJobs.id, personal.id));
  await expect(reviewCheckResultsOf(db, personal.id)).resolves.toMatchObject([
    { accepted: true },
    { accepted: false },
  ]);

  // The personal review still repeats what is taken back in the shared one.
  await accept(shared.id, 0, false);
  await accept(personal.id, 1, true);
  const next = await startReview(true);
  await runDeepReviewChecks(db, { review: next, model: { generate } });
  await expect(reviewCheckResultsOf(db, next.id)).resolves.toMatchObject([
    { accepted: false },
    { accepted: true },
  ]);
});

it("does not let others accept a reviewer's results", async () => {
  const review = await startReview();
  await runDeepReviewChecks(db, { review });
  const [result] = await reviewCheckResultsOf(db, review.id);
  await expect(
    acceptReviewCheckResult(db, {
      accepted: true,
      resultId: result?.id ?? "",
      userId: "somebody-else",
    }),
  ).rejects.toThrow("NOT_FOUND");
});

it("limits a repository's checks and leaves removed ones alone", async () => {
  /** Adds a check with this name. */
  const add = (name: string) =>
    saveReviewCheck(db, {
      workspaceId,
      repositoryId,
      name,
      instructions: "Anything",
    });
  for (let index = 3; index <= 10; index += 1) await add(`Check ${index}`);
  await expect(add("One more")).rejects.toThrow("can have 10 checks");
  const checks = await listReviewChecks(db, repositoryId);
  expect(checks.map(({ name }) => name).slice(0, 3)).toEqual([
    "Changelog",
    "Tests",
    "Check 3",
  ]);
  for (const { id } of checks) await removeReviewCheck(db, { id, workspaceId });
  const review = await startReview();
  await runDeepReviewChecks(db, { review, model: { generate } });
  expect(generate).not.toHaveBeenCalled();
});
