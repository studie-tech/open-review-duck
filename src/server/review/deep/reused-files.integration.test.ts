import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import {
  aiJobs,
  aiReviewFindings,
  aiReviewItems,
  pullRequests,
  reviewSnapshots,
  users,
  workspaces,
} from "@/drizzle/schema";
import { CURRENT_AI_AGENT_VERSION } from "~/server/ai/service";
import { db } from "~/server/db";
import { sealVaultSecret } from "~/server/security/vault";
import {
  createMovedCodeFixture,
  publishFixtureRevision,
} from "~/test/moved-code-fixture";
import { failDeepReviewTree } from "./cancel";
import { followUpEarlierFindings } from "./earlier-findings";
import { finalizeDeepReview } from "./finalize";
import { sealReviewPlan } from "./plan";

vi.mock("~/server/providers/credentials", async (importOriginal) => ({
  ...(await importOriginal<typeof import("~/server/providers/credentials")>()),
  providerForConnection: async () => ({
    listRepositoryFiles: async () => [],
    getFileContent: async () => undefined,
  }),
}));

let userId: string;
let workspaceId: string;
let pullRequestId: string;
let version = 0;

/** Publishes a revision whose files return the given values. */
async function publishRevision(files: Record<string, number>) {
  version += 1;
  const { snapshotId } = await publishFixtureRevision({
    workspaceId,
    pullRequestId,
    headSha: version.toString().repeat(40),
    version,
    files: Object.entries(files).map(([name, value]) => ({
      path: `src/${name}.ts`,
      content: `export function ${name}() {\n  return ${value};\n}`,
      changeType: "added" as const,
    })),
  });
  return snapshotId;
}

/** Plans a review of a revision and tells what it does with each file. */
async function planReview(
  snapshotId: string,
  overrides: Partial<typeof aiJobs.$inferInsert> = {},
) {
  const id = randomUUID();
  await db.insert(aiJobs).values({
    id,
    workspaceId,
    pullRequestId,
    snapshotId,
    userId,
    kind: "review",
    automatic: true,
    status: "queued",
    provider: "openrouter",
    model: "reviewer",
    agentVersion: CURRENT_AI_AGENT_VERSION,
    ...overrides,
  });
  await sealReviewPlan(db, id);
  return { id, files: await filesOf(id) };
}

/** Reads the state of every file of a review, by path. */
async function filesOf(parentJobId: string) {
  const items = await db.query.aiReviewItems.findMany({
    where: eq(aiReviewItems.parentJobId, parentJobId),
  });
  return Object.fromEntries(
    items.map(({ path, state }) => [path.slice(4, -3), state]),
  );
}

/** Records the named files as read, and closes the review. */
async function finishReview(parentJobId: string, read: readonly string[]) {
  for (const name of read) {
    await db
      .update(aiReviewItems)
      .set({ state: "completed" })
      .where(
        and(
          eq(aiReviewItems.parentJobId, parentJobId),
          eq(aiReviewItems.path, `src/${name}.ts`),
        ),
      );
  }
  return finalizeDeepReview(db, parentJobId);
}

/** Reports a finding on the only line of code in a file. */
async function reportFinding(parentJobId: string, name: string) {
  const path = `src/${name}.ts`;
  const item = await db.query.aiReviewItems.findFirst({
    where: and(
      eq(aiReviewItems.parentJobId, parentJobId),
      eq(aiReviewItems.path, path),
    ),
  });
  if (!item?.childJobId) throw new Error("Review item missing");
  const id = randomUUID();
  await db.insert(aiReviewFindings).values({
    id,
    itemId: item.id,
    jobId: item.childJobId,
    workspaceId,
    path,
    severity: "critical",
    category: "bug",
    state: "anchored",
    anchorTier: "file_current",
    anchorSide: "current",
    startLine: 2,
    endLine: 2,
    encryptedContent: await sealVaultSecret(
      { workspaceId, recordId: id, provider: "ai-review-finding" },
      JSON.stringify({
        title: "Wrong value",
        body: "Details",
        existingCode: "  return 1;",
      }),
    ),
  });
}

beforeAll(async () => {
  ({
    ownerId: userId,
    workspaceId,
    pullRequestId,
  } = await createMovedCodeFixture());
});

beforeEach(async () => {
  version = 0;
  await db.delete(aiJobs).where(eq(aiJobs.workspaceId, workspaceId));
  await db
    .delete(reviewSnapshots)
    .where(eq(reviewSnapshots.pullRequestId, pullRequestId));
});

afterAll(async () => {
  await db.delete(pullRequests).where(eq(pullRequests.id, pullRequestId));
  await db.delete(workspaces).where(eq(workspaces.id, workspaceId));
  await db.delete(users).where(eq(users.id, userId));
});

it("continues where a review that ran out of time stopped", async () => {
  const first = await planReview(await publishRevision({ a: 1, b: 1, c: 1 }));
  expect(first.files).toEqual({
    a: "selected",
    b: "selected",
    c: "selected",
  });
  await reportFinding(first.id, "a");
  await expect(finishReview(first.id, ["a", "b"])).resolves.toMatchObject({
    terminalState: "partial",
  });
  await expect(
    db.query.aiJobs.findFirst({ where: eq(aiJobs.id, first.id) }),
  ).resolves.toMatchObject({
    status: "completed",
    completionReason: "deep_review_partial",
  });

  const second = await planReview(await publishRevision({ a: 1, b: 2, c: 1 }));
  expect(second.files).toEqual({ a: "reused", b: "selected", c: "selected" });
  await followUpEarlierFindings(db, second.id, { judge: false });
  await expect(finishReview(second.id, ["b", "c"])).resolves.toMatchObject({
    terminalState: "complete",
    surfacedFindingCount: 1,
    coverage: { completed: 2, reused: 1, failed: 0 },
  });

  // What the second review took over counts for the third as well.
  const third = await planReview(await publishRevision({ a: 1, b: 2, c: 3 }));
  expect(third.files).toEqual({ a: "reused", b: "reused", c: "selected" });
});

it("reads every file again for a person who asks when nothing is left", async () => {
  const snapshotId = await publishRevision({ a: 1, b: 1 });
  const first = await planReview(snapshotId);
  await finishReview(first.id, ["a"]);
  const second = await planReview(snapshotId, { automatic: false });
  expect(second.files).toEqual({ a: "reused", b: "selected" });
  await finishReview(second.id, ["b"]);
  const third = await planReview(snapshotId, { automatic: false });
  expect(third.files).toEqual({ a: "selected", b: "selected" });
});

it("keeps a person's own review out of the automatic ones", async () => {
  const own = await planReview(await publishRevision({ a: 1 }), {
    automatic: false,
  });
  await finishReview(own.id, ["a"]);
  const automatic = await planReview(await publishRevision({ a: 1, b: 1 }));
  expect(automatic.files).toEqual({ a: "selected", b: "selected" });
});

it("reads files again after the reviewing model changed", async () => {
  const first = await planReview(await publishRevision({ a: 1 }));
  await finishReview(first.id, ["a"]);
  const second = await planReview(await publishRevision({ a: 1, b: 1 }), {
    model: "another",
  });
  expect(second.files).toEqual({ a: "selected", b: "selected" });
});

it("does not count a reused file whose findings were not carried over", async () => {
  const first = await planReview(await publishRevision({ a: 1 }));
  await finishReview(first.id, ["a"]);
  const next = { a: 1, b: 1 };
  const lost = await planReview(await publishRevision(next));
  await finalizeDeepReview(db, lost.id, { earlierFindingsLost: true });
  await expect(filesOf(lost.id)).resolves.toEqual({ a: "failed", b: "failed" });
  const stopped = await planReview(await publishRevision(next));
  await finishReview(stopped.id, ["a"]);
  const crashed = await planReview(await publishRevision(next));
  expect(crashed.files).toEqual({ a: "reused", b: "selected" });
  await failDeepReviewTree(db, crashed.id, "Stopped");
  await expect(filesOf(crashed.id)).resolves.toEqual({
    a: "failed",
    b: "failed",
  });
});
