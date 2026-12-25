import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  aiJobs,
  aiReviewFindings,
  aiReviewItems,
  pullRequests,
  repositoryLearnings,
  users,
  workspaceMembers,
  workspaces,
} from "@/drizzle/schema";
import { CURRENT_AI_AGENT_VERSION } from "~/server/ai/service";
import { findingRouter } from "~/server/api/routers/finding";
import { createCallerFactory } from "~/server/api/trpc";
import { db } from "~/server/db";
import { sealVaultSecret } from "~/server/security/vault";
import {
  createMovedCodeFixture,
  publishFixtureRevision,
} from "~/test/moved-code-fixture";
import { pressingFindings } from "./pressing-findings";

const strangerId = `integration-${randomUUID()}`;
const teammateId = `integration-${randomUUID()}`;
let ownerId: string;
let workspaceId: string;
let pullRequestId: string;
let repositoryId: string;
let snapshotId: string;
let findingId: string;

/** Calls the finding procedures as one person. */
function as(userId: string) {
  return createCallerFactory(findingRouter)({
    db,
    auth: { userId, has: () => true },
    headers: new Headers(),
  });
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
    headSha: "a".repeat(40),
    version: 2,
    files: [
      {
        path: "src/a.ts",
        content: "export const a = 1;",
        changeType: "added",
      },
    ],
  }));
  await db.insert(users).values([{ id: strangerId }, { id: teammateId }]);
  await db
    .insert(workspaceMembers)
    .values({ workspaceId, userId: teammateId, role: "member" });
});

beforeEach(async () => {
  await db.delete(aiJobs).where(eq(aiJobs.workspaceId, workspaceId));
  await db
    .delete(repositoryLearnings)
    .where(eq(repositoryLearnings.workspaceId, workspaceId));
  const parentJobId = randomUUID();
  const childJobId = randomUUID();
  const job = {
    workspaceId,
    pullRequestId,
    snapshotId,
    userId: ownerId,
    agentVersion: CURRENT_AI_AGENT_VERSION,
    provider: "openrouter",
    model: "test",
  };
  await db.insert(aiJobs).values({
    ...job,
    id: parentJobId,
    kind: "review",
    status: "completed",
    deepReviewTerminalState: "complete",
  });
  await db
    .insert(aiJobs)
    .values({ ...job, id: childJobId, kind: "review_file", parentJobId });
  const [item] = await db
    .insert(aiReviewItems)
    .values({
      workspaceId,
      parentJobId,
      childJobId,
      path: "src/a.ts",
      changeType: "added",
      fingerprint: "f".repeat(64),
      state: "completed",
    })
    .returning({ id: aiReviewItems.id });
  if (!item) throw new Error("Review item missing");
  findingId = randomUUID();
  await db.insert(aiReviewFindings).values({
    id: findingId,
    itemId: item.id,
    jobId: childJobId,
    workspaceId,
    path: "src/a.ts",
    severity: "critical",
    category: "bug",
    state: "anchored",
    startLine: 1,
    endLine: 1,
    encryptedContent: await sealVaultSecret(
      { workspaceId, recordId: findingId, provider: "ai-review-finding" },
      JSON.stringify({ title: "Off by one", body: "Why", existingCode: "1" }),
    ),
  });
});

afterAll(async () => {
  await db.delete(pullRequests).where(eq(pullRequests.id, pullRequestId));
  await db.delete(workspaces).where(eq(workspaces.id, workspaceId));
  for (const id of [ownerId, strangerId, teammateId]) {
    await db.delete(users).where(eq(users.id, id));
  }
});

describe("dismissing a finding", () => {
  it("stops counting it and teaches the repository why", async () => {
    await expect(
      pressingFindings(db, ownerId, [pullRequestId]),
    ).resolves.toEqual(new Map([[pullRequestId, { critical: 1, high: 0 }]]));
    await as(ownerId).dismiss({ findingId, dismissal: "minor" });
    await as(ownerId).dismiss({
      findingId,
      dismissal: "intended",
      note: "  Counting starts at one.  ",
    });
    await expect(
      pressingFindings(db, ownerId, [pullRequestId]),
    ).resolves.toEqual(new Map());
    await expect(as(teammateId).learnings({ repositoryId })).resolves.toEqual([
      expect.objectContaining({
        dismissal: "intended",
        note: "Counting starts at one.",
        path: "src/a.ts",
        title: "Off by one",
      }),
    ]);

    await as(ownerId).restore({ findingId });
    await expect(as(ownerId).learnings({ repositoryId })).resolves.toEqual([]);
    await expect(
      pressingFindings(db, ownerId, [pullRequestId]),
    ).resolves.toHaveProperty("size", 1);
  });

  it("keeps what was learned when the review is deleted", async () => {
    await as(ownerId).dismiss({ findingId, dismissal: "incorrect" });
    await db.delete(aiJobs).where(eq(aiJobs.workspaceId, workspaceId));
    await expect(as(ownerId).learnings({ repositoryId })).resolves.toHaveLength(
      1,
    );
  });

  it("belongs to the reviewer the finding was reported to", async () => {
    for (const userId of [strangerId, teammateId]) {
      await expect(
        as(userId).dismiss({ findingId, dismissal: "minor" }),
      ).rejects.toThrow("Finding not found");
    }
    await expect(as(strangerId).learnings({ repositoryId })).rejects.toThrow(
      "Workspace access denied",
    );
  });

  it("lets its author or an administrator have it forgotten", async () => {
    await as(ownerId).dismiss({ findingId, dismissal: "minor" });
    const [learning] = await as(ownerId).learnings({ repositoryId });
    if (!learning) throw new Error("Learning missing");
    await expect(
      as(teammateId).forget({ learningId: learning.id }),
    ).rejects.toThrow("Only its author");
    await as(ownerId).forget({ learningId: learning.id });
    await expect(as(ownerId).learnings({ repositoryId })).resolves.toEqual([]);
  });
});
