import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  aiJobs,
  aiReviewFindings,
  aiReviewItems,
  providerConnections,
  pullRequests,
  repositories,
  repositoryBranchMonitors,
  reviewSnapshots,
  snapshotFiles,
  sourceBlobs,
  users,
  workspaceMembers,
  workspaces,
} from "@/drizzle/schema";
import { CURRENT_AI_AGENT_VERSION } from "~/server/ai/service";
import { createCallerFactory } from "~/server/api/trpc";
import { db } from "~/server/db";
import { DEEP_REVIEW_SURVEY_ITEM_PATH } from "~/server/review/deep/survey";
import { aiRouter } from "./ai";
import { repoReviewsRouter } from "./repo-reviews";

const fixture = {
  userId: `integration-${randomUUID()}`,
  workspaceId: randomUUID(),
  connectionId: randomUUID(),
  repositoryId: randomUUID(),
  pullRequestId: randomUUID(),
  monitorId: randomUUID(),
  snapshotId: randomUUID(),
  historyParentId: randomUUID(),
  runningParentId: randomUUID(),
  reviewedChildId: randomUUID(),
  failedChildId: randomUUID(),
  waitingChildId: randomUUID(),
  reviewedItemId: randomUUID(),
  failedItemId: randomUUID(),
  waitingItemId: randomUUID(),
  surveyChildId: randomUUID(),
  findingId: `finding-${randomUUID()}`,
};

/** Source sizes of the reviewable files; their order is irrelevant. */
const reviewableSizes = [
  2_000, 4_000, 6_000, 8_000, 10_000, 12_000, 14_000, 16_000,
];

const createRepoReviewsCaller = createCallerFactory(repoReviewsRouter);
const createAiCaller = createCallerFactory(aiRouter);
const context = {
  db,
  auth: { userId: fixture.userId, has: () => true },
  headers: new Headers(),
};

beforeAll(async () => {
  await db.insert(users).values({ id: fixture.userId });
  await db.insert(workspaces).values({
    id: fixture.workspaceId,
    ownerId: fixture.userId,
    name: "Repository run integration workspace",
    slug: `integration-${randomUUID()}`,
  });
  await db.insert(workspaceMembers).values({
    workspaceId: fixture.workspaceId,
    userId: fixture.userId,
    role: "owner",
  });
  await db.insert(providerConnections).values({
    id: fixture.connectionId,
    workspaceId: fixture.workspaceId,
    provider: "github",
    externalAccountId: `integration-${randomUUID()}`,
    displayName: "Integration connection",
  });
  await db.insert(repositories).values({
    id: fixture.repositoryId,
    workspaceId: fixture.workspaceId,
    connectionId: fixture.connectionId,
    externalId: `repository-${randomUUID()}`,
    owner: "reviewduck",
    name: "run-guard",
    defaultBranch: "main",
    webUrl: "https://github.com/reviewduck/run-guard",
  });
  await db.insert(pullRequests).values({
    id: fixture.pullRequestId,
    repositoryId: fixture.repositoryId,
    externalId: `repository-branch:${fixture.monitorId}`,
    number: 0,
    title: "Repository run guard",
    authorLogin: "Repository branch",
    sourceBranch: "main",
    targetBranch: "main",
    headSha: "a".repeat(40),
    baseSha: "a".repeat(40),
    webUrl: "https://github.com/reviewduck/run-guard",
  });
  await db.insert(repositoryBranchMonitors).values({
    id: fixture.monitorId,
    workspaceId: fixture.workspaceId,
    repositoryId: fixture.repositoryId,
    pullRequestId: fixture.pullRequestId,
    branch: "main",
    createdBy: fixture.userId,
  });
  await db.insert(reviewSnapshots).values({
    id: fixture.snapshotId,
    pullRequestId: fixture.pullRequestId,
    headSha: "a".repeat(40),
    baseSha: "a".repeat(40),
    version: 1,
  });

  // Eight reviewable files, one binary, one unsupported and one protected.
  const files = [
    ...reviewableSizes.map((bytes, index) => ({
      path: `src/module-${index}.ts`,
      bytes,
      isBinary: false,
    })),
    { path: "assets/logo.png", bytes: 3_000, isBinary: true },
    { path: "docs/notes.txt", bytes: 1_000, isBinary: false },
    { path: "config/secrets.ts", bytes: 1_000, isBinary: false },
  ];
  for (const [index, file] of files.entries()) {
    const blobId = randomUUID();
    await db.insert(sourceBlobs).values({
      id: blobId,
      workspaceId: fixture.workspaceId,
      digest: `${index}`.padStart(64, "0"),
      storage: "local",
      state: "ready",
      byteLength: file.bytes,
    });
    await db.insert(snapshotFiles).values({
      snapshotId: fixture.snapshotId,
      path: file.path,
      language: "typescript",
      changeType: "added",
      currentBlobId: blobId,
      additions: Math.ceil(file.bytes / 40),
      isBinary: file.isBinary,
    });
  }

  const job = {
    workspaceId: fixture.workspaceId,
    pullRequestId: fixture.pullRequestId,
    snapshotId: fixture.snapshotId,
    userId: fixture.userId,
    reviewScope: "repository_snapshot" as const,
    reviewPurpose: "code" as const,
    agentVersion: CURRENT_AI_AGENT_VERSION,
  };
  // A finished audit whose files cost exactly 10k + 1 token per byte, which
  // the estimate should learn.
  const startedAt = new Date("2026-12-01T10:00:00Z");
  await db.insert(aiJobs).values({
    ...job,
    id: fixture.historyParentId,
    kind: "review",
    status: "completed",
    quotaSettledAt: new Date("2026-12-01T11:00:00Z"),
    createdAt: new Date("2026-12-01T09:59:00Z"),
  });
  for (const [index, bytes] of reviewableSizes.entries()) {
    const childId = randomUUID();
    await db.insert(aiJobs).values({
      ...job,
      id: childId,
      kind: "review_file",
      parentJobId: fixture.historyParentId,
      status: "completed",
      inputTokens: 10_000 + bytes - 500,
      outputTokens: 500,
      totalTokens: 10_000 + bytes,
      startedAt,
      completedAt: new Date(startedAt.getTime() + 30_000),
    });
    await db.insert(aiReviewItems).values({
      parentJobId: fixture.historyParentId,
      workspaceId: fixture.workspaceId,
      childJobId: childId,
      path: `src/module-${index}.ts`,
      changeType: "added",
      state: "completed",
      fingerprint: `${index}`.padStart(64, "f"),
    });
  }

  // A running audit: one file reviewed with a finding, one failed after it
  // started, one never reached, and the cross-file survey, which is not a
  // file. The reviewed file follows the same cost line, so it also counts as a
  // calibration sample.
  await db.insert(aiJobs).values([
    { ...job, id: fixture.runningParentId, kind: "review", status: "running" },
    {
      ...job,
      id: fixture.reviewedChildId,
      kind: "review_file",
      parentJobId: fixture.runningParentId,
      status: "completed",
      inputTokens: 11_000,
      outputTokens: 1_000,
      totalTokens: 12_000,
      startedAt: new Date(),
      completedAt: new Date(),
    },
    {
      ...job,
      id: fixture.failedChildId,
      kind: "review_file",
      parentJobId: fixture.runningParentId,
      status: "failed",
      inputTokens: 20_000,
      outputTokens: 0,
      totalTokens: 20_000,
      startedAt: new Date(),
      completedAt: new Date(),
    },
    {
      ...job,
      id: fixture.waitingChildId,
      kind: "review_file",
      parentJobId: fixture.runningParentId,
      status: "queued",
    },
    {
      ...job,
      id: fixture.surveyChildId,
      kind: "review_survey",
      parentJobId: fixture.runningParentId,
      status: "completed",
      completedAt: new Date(),
    },
  ]);
  await db.insert(aiReviewItems).values([
    {
      id: fixture.reviewedItemId,
      parentJobId: fixture.runningParentId,
      workspaceId: fixture.workspaceId,
      childJobId: fixture.reviewedChildId,
      path: "src/module-0.ts",
      changeType: "added",
      state: "completed",
      fingerprint: "1".repeat(64),
    },
    {
      id: fixture.failedItemId,
      parentJobId: fixture.runningParentId,
      workspaceId: fixture.workspaceId,
      childJobId: fixture.failedChildId,
      path: "src/module-1.ts",
      changeType: "added",
      state: "failed",
      failureClass: "provider",
      reason: "The provider returned an error.",
      fingerprint: "2".repeat(64),
    },
    {
      id: fixture.waitingItemId,
      parentJobId: fixture.runningParentId,
      workspaceId: fixture.workspaceId,
      childJobId: fixture.waitingChildId,
      path: "src/module-2.ts",
      changeType: "added",
      state: "selected",
      fingerprint: "3".repeat(64),
    },
    {
      parentJobId: fixture.runningParentId,
      workspaceId: fixture.workspaceId,
      childJobId: fixture.surveyChildId,
      path: DEEP_REVIEW_SURVEY_ITEM_PATH,
      changeType: "modified",
      state: "completed",
      fingerprint: "4".repeat(64),
    },
  ]);
  await db.insert(aiReviewFindings).values({
    id: fixture.findingId,
    itemId: fixture.reviewedItemId,
    jobId: fixture.reviewedChildId,
    workspaceId: fixture.workspaceId,
    path: "src/module-0.ts",
    startLine: 3,
    severity: "high",
    category: "bug",
    state: "anchored",
    encryptedContent: "sealed finding",
  });
});

afterAll(async () => {
  await db
    .delete(repositoryBranchMonitors)
    .where(eq(repositoryBranchMonitors.id, fixture.monitorId));
  await db
    .delete(pullRequests)
    .where(eq(pullRequests.id, fixture.pullRequestId));
  await db
    .delete(sourceBlobs)
    .where(eq(sourceBlobs.workspaceId, fixture.workspaceId));
  await db.delete(users).where(eq(users.id, fixture.userId));
});

describe("repoReviews.runEstimate", () => {
  it("previews the plan and calibrates the cost from finished files", async () => {
    const estimate = await createRepoReviewsCaller(context).runEstimate({
      monitorId: fixture.monitorId,
      purpose: "code",
    });

    expect(estimate.files).toEqual({
      selected: 8,
      waived: 3,
      sourceBytes: reviewableSizes.reduce((sum, bytes) => sum + bytes, 0),
      survey: true,
    });
    expect(estimate.waivedByReason).toEqual(
      expect.arrayContaining([
        { reason: "binary", count: 1 },
        { reason: "unsupported_extension", count: 1 },
        { reason: "protected_path", count: 1 },
      ]),
    );
    expect(estimate.tokens.basis).toBe("history");
    expect(estimate.tokens.sampleCount).toBe(9);
    expect(estimate.tokens.perFileTokens).toBe(10_000);
    expect(estimate.tokens.tokensPerByte).toBe(1);
    expect(estimate.duration.perFileSeconds).toBe(30);
    // The appliance has no managed allowance to compare against.
    expect(estimate.allowance).toBeNull();
    expect(estimate.planUsage).toBeNull();
  });

  it("refuses a compliance estimate without an enabled rule", async () => {
    await expect(
      createRepoReviewsCaller(context).runEstimate({
        monitorId: fixture.monitorId,
        purpose: "compliance",
      }),
    ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
  });
});

describe("a running repository run", () => {
  it("reports the tokens and files its children have spent so far", async () => {
    const history = await createRepoReviewsCaller(context).history({
      monitorId: fixture.monitorId,
    });
    expect(
      history.find(({ id }) => id === fixture.runningParentId),
    ).toMatchObject({
      status: "running",
      tokensUsed: 32_000,
      filesReviewed: 1,
      filesPlanned: 3,
    });
  });

  it("keeps its findings visible after it is stopped", async () => {
    await expect(
      createAiCaller(context).cancel({ jobId: fixture.runningParentId }),
    ).resolves.toEqual({ status: "cancelled" });

    const findings = await createRepoReviewsCaller(context).findings({
      monitorId: fixture.monitorId,
      jobId: fixture.runningParentId,
    });
    expect(findings.status).toBe("cancelled");
    expect(findings.findings.map(({ id }) => id)).toEqual([fixture.findingId]);
    expect(findings.coverage).toMatchObject({
      completed: 2,
      failed: 1,
      notReviewed: 1,
    });
    expect(
      findings.items.find(({ id }) => id === fixture.waitingItemId),
    ).toMatchObject({ state: "failed", notReviewed: true });

    const parent = await db.query.aiJobs.findFirst({
      where: eq(aiJobs.id, fixture.runningParentId),
    });
    expect(parent?.quotaSettledAt).toBeTruthy();
    expect((parent?.inputTokens ?? 0) + (parent?.outputTokens ?? 0)).toBe(
      32_000,
    );

    const history = await createRepoReviewsCaller(context).history({
      monitorId: fixture.monitorId,
    });
    expect(
      history.find(({ id }) => id === fixture.runningParentId),
    ).toMatchObject({ status: "cancelled", tokensUsed: 32_000 });
  });

  it("finishes a stop that was recorded but never closed its tree", async () => {
    const parentId = randomUUID();
    const childId = randomUUID();
    const base = {
      workspaceId: fixture.workspaceId,
      pullRequestId: fixture.pullRequestId,
      snapshotId: fixture.snapshotId,
      userId: fixture.userId,
      reviewScope: "repository_snapshot" as const,
      reviewPurpose: "code" as const,
    };
    await db.insert(aiJobs).values([
      {
        ...base,
        id: parentId,
        kind: "review",
        status: "cancelled",
        cancelledAt: new Date(),
      },
      {
        ...base,
        id: childId,
        kind: "review_file",
        parentJobId: parentId,
        status: "running",
        inputTokens: 6_000,
        outputTokens: 0,
        totalTokens: 6_000,
      },
    ]);
    await db.insert(aiReviewItems).values({
      parentJobId: parentId,
      workspaceId: fixture.workspaceId,
      childJobId: childId,
      path: "src/module-9.ts",
      changeType: "added",
      state: "selected",
      fingerprint: "5".repeat(64),
    });
    /** Reads whether History still offers to finish this run's stop. */
    const stopPending = async () =>
      (
        await createRepoReviewsCaller(context).history({
          monitorId: fixture.monitorId,
        })
      ).find(({ id }) => id === parentId)?.stopPending;
    await expect(stopPending()).resolves.toBe(true);

    await expect(
      createAiCaller(context).cancel({ jobId: parentId }),
    ).resolves.toEqual({ status: "cancelled" });
    await expect(stopPending()).resolves.toBe(false);

    const parent = await db.query.aiJobs.findFirst({
      where: eq(aiJobs.id, parentId),
    });
    expect(parent?.quotaSettledAt).toBeTruthy();
    expect(parent?.inputTokens).toBe(6_000);
    await expect(
      db.query.aiJobs.findFirst({ where: eq(aiJobs.id, childId) }),
    ).resolves.toMatchObject({ status: "cancelled" });
    await expect(
      db.query.aiReviewItems.findFirst({
        where: eq(aiReviewItems.childJobId, childId),
      }),
    ).resolves.toMatchObject({ state: "failed", failureClass: "cancelled" });
  });

  it("does not relabel a finished run when asked to stop it", async () => {
    await expect(
      createAiCaller(context).cancel({ jobId: fixture.historyParentId }),
    ).resolves.toEqual({ status: "completed" });
  });
});
