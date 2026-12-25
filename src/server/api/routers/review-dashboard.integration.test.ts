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
  reviewEvents,
  reviewQueueItems,
  reviewSnapshots,
  signOffs,
  users,
  workspaceMembers,
  workspaces,
} from "@/drizzle/schema";
import { createCallerFactory } from "~/server/api/trpc";
import { db } from "~/server/db";
import { insertUnits, keyedSignOffs } from "~/test/unit-storage";
import { reviewRouter } from "./review";

const fixture = {
  userId: `integration-${randomUUID()}`,
  otherUserId: `integration-${randomUUID()}`,
  workspaceId: randomUUID(),
  connectionId: randomUUID(),
  repositoryId: randomUUID(),
  reviewedPullRequestId: randomUUID(),
  freshPullRequestId: randomUUID(),
  supersededSnapshotId: randomUUID(),
  latestSnapshotId: randomUUID(),
  carriedUnitId: randomUUID(),
  freshUnitId: randomUUID(),
  openUnitId: randomUUID(),
  fileUnitId: randomUUID(),
};

const unitCreatedAt = new Date("2026-03-02T00:00:00.000Z");

/** Builds one review unit of the latest snapshot with distinct identity. */
function unit(id: string, kind: "function" | "file", order: number) {
  return {
    id,
    snapshotId: fixture.latestSnapshotId,
    stableKey: `unit-${order}`,
    path: `src/unit-${order}.ts`,
    language: "typescript",
    kind,
    name: `unit${order}`,
    startLine: 1,
    endLine: 10,
    contentHash: "c".repeat(64),
    semanticHash: "d".repeat(64),
    reviewOrder: order,
    createdAt: unitCreatedAt,
  };
}

const createCaller = createCallerFactory(reviewRouter);

type FindingRow = typeof aiReviewFindings.$inferInsert;

/** Records a finished AI review of the latest snapshot with these findings. */
async function finishAiReview(
  createdAt: Date,
  findings: readonly Pick<FindingRow, "followUp" | "severity" | "verdict">[],
) {
  const id = randomUUID();
  const childJobId = randomUUID();
  const job = {
    workspaceId: fixture.workspaceId,
    pullRequestId: fixture.reviewedPullRequestId,
    snapshotId: fixture.latestSnapshotId,
    userId: fixture.userId,
    provider: "openrouter",
    model: "test",
    createdAt,
  };
  await db.insert(aiJobs).values({
    ...job,
    id,
    kind: "review",
    status: "completed",
    deepReviewTerminalState: "complete",
  });
  await db
    .insert(aiJobs)
    .values({ ...job, id: childJobId, kind: "review_file", parentJobId: id });
  const [item] = await db
    .insert(aiReviewItems)
    .values({
      workspaceId: fixture.workspaceId,
      parentJobId: id,
      childJobId,
      path: "src/unit-1.ts",
      changeType: "added",
      fingerprint: "f".repeat(64),
      state: "completed",
    })
    .returning({ id: aiReviewItems.id });
  if (!item) throw new Error("Review item missing");
  await db.insert(aiReviewFindings).values(
    findings.map((finding) => ({
      ...finding,
      id: randomUUID(),
      itemId: item.id,
      jobId: childJobId,
      workspaceId: fixture.workspaceId,
      path: "src/unit-1.ts",
      category: "bug" as const,
      state: "anchored" as const,
      encryptedContent: "sealed",
    })),
  );
}

beforeAll(async () => {
  await db
    .insert(users)
    .values([{ id: fixture.userId }, { id: fixture.otherUserId }]);
  await db.insert(workspaces).values({
    id: fixture.workspaceId,
    ownerId: fixture.userId,
    name: "Dashboard integration workspace",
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
    name: "dashboard-counts",
    defaultBranch: "main",
    webUrl: "https://github.com/reviewduck/dashboard-counts",
  });
  await db.insert(pullRequests).values(
    [
      { id: fixture.reviewedPullRequestId, number: 1 },
      { id: fixture.freshPullRequestId, number: 2 },
    ].map(({ id, number }) => ({
      id,
      repositoryId: fixture.repositoryId,
      externalId: `pull-request-${randomUUID()}`,
      number,
      title: `Dashboard pull request ${number}`,
      authorLogin: "reviewduck",
      sourceBranch: `feature-${number}`,
      targetBranch: "main",
      headSha: "a".repeat(40),
      baseSha: "b".repeat(40),
      webUrl: `https://github.com/reviewduck/dashboard-counts/pull/${number}`,
    })),
  );
  await db.insert(reviewQueueItems).values([
    { pullRequestId: fixture.reviewedPullRequestId, userId: fixture.userId },
    { pullRequestId: fixture.freshPullRequestId, userId: fixture.userId },
  ]);
  await db.insert(reviewSnapshots).values([
    {
      id: fixture.supersededSnapshotId,
      pullRequestId: fixture.reviewedPullRequestId,
      headSha: "a".repeat(40),
      baseSha: "b".repeat(40),
      version: 1,
    },
    {
      id: fixture.latestSnapshotId,
      pullRequestId: fixture.reviewedPullRequestId,
      headSha: "e".repeat(40),
      baseSha: "b".repeat(40),
      version: 2,
    },
  ]);
  await insertUnits([
    unit(fixture.carriedUnitId, "function", 1),
    unit(fixture.freshUnitId, "function", 2),
    unit(fixture.openUnitId, "function", 3),
    unit(fixture.fileUnitId, "file", 4),
    {
      ...unit(randomUUID(), "function", 5),
      snapshotId: fixture.supersededSnapshotId,
    },
  ]);
  await db.insert(signOffs).values(
    keyedSignOffs([
      {
        unitId: fixture.carriedUnitId,
        userId: fixture.userId,
        semanticHash: "d".repeat(64),
        durationSeconds: 45,
        signedOffAt: new Date("2026-03-01T00:00:00.000Z"),
      },
      {
        unitId: fixture.freshUnitId,
        userId: fixture.userId,
        semanticHash: "d".repeat(64),
        durationSeconds: 30,
        signedOffAt: new Date("2026-03-03T00:00:00.000Z"),
      },
      {
        unitId: fixture.openUnitId,
        userId: fixture.userId,
        semanticHash: "d".repeat(64),
        durationSeconds: 90,
        signedOffAt: new Date("2026-03-03T00:00:00.000Z"),
        invalidatedAt: new Date("2026-03-04T00:00:00.000Z"),
      },
      {
        unitId: fixture.openUnitId,
        userId: fixture.otherUserId,
        semanticHash: "d".repeat(64),
        durationSeconds: 120,
        signedOffAt: new Date("2026-03-03T00:00:00.000Z"),
      },
      {
        unitId: fixture.fileUnitId,
        userId: fixture.userId,
        semanticHash: "d".repeat(64),
        durationSeconds: 30,
        signedOffAt: new Date("2026-03-03T00:00:00.000Z"),
      },
    ]),
  );
  await db.insert(reviewEvents).values([
    {
      userId: fixture.userId,
      semanticHash: "d".repeat(64),
      signedOffAt: new Date("2026-03-01T00:00:00.000Z"),
      durationSeconds: 45,
      complexity: 1,
      experience: 10,
    },
    {
      userId: fixture.userId,
      semanticHash: "d".repeat(64),
      signedOffAt: new Date("2026-03-03T00:00:00.000Z"),
      durationSeconds: 30,
      complexity: 1,
      experience: 9,
    },
    {
      userId: fixture.userId,
      semanticHash: "d".repeat(64),
      signedOffAt: new Date("2026-03-03T00:00:00.000Z"),
      durationSeconds: 90,
      complexity: 1,
      experience: 11,
      invalidatedAt: new Date("2026-03-04T00:00:00.000Z"),
    },
    {
      userId: fixture.otherUserId,
      semanticHash: "d".repeat(64),
      signedOffAt: new Date("2026-03-03T00:00:00.000Z"),
      durationSeconds: 120,
      complexity: 1,
      experience: 12,
    },
  ]);
});

afterAll(async () => {
  await db.delete(users).where(eq(users.id, fixture.userId));
  await db.delete(users).where(eq(users.id, fixture.otherUserId));
});

describe("dashboard review progress", () => {
  it("counts the latest snapshot's own reviewable units and sign-offs", async () => {
    const rows = await createCaller({
      db,
      auth: { userId: fixture.userId, has: () => true },
      headers: new Headers(),
    }).dashboard();

    const reviewed = rows.find(
      ({ id }) => id === fixture.reviewedPullRequestId,
    );
    expect(reviewed).toMatchObject({ totalUnits: 3, signedUnits: 2 });
    expect(
      rows.find(({ id }) => id === fixture.freshPullRequestId),
    ).toMatchObject({ totalUnits: 0, signedUnits: 0 });
  });
});

describe("dashboard findings", () => {
  it("counts what the latest AI review left open", async () => {
    await finishAiReview(new Date("2026-03-05T00:00:00.000Z"), [
      { severity: "critical" },
    ]);
    await finishAiReview(new Date("2026-03-06T00:00:00.000Z"), [
      { severity: "critical", verdict: "refuted" },
      { severity: "high" },
      { severity: "high", followUp: "open" },
      { severity: "high", followUp: "addressed" },
      { severity: "medium" },
    ]);
    const rows = await createCaller({
      db,
      auth: { userId: fixture.userId, has: () => true },
      headers: new Headers(),
    }).dashboard();

    expect(
      Object.fromEntries(
        rows.map(({ id, openFindings }) => [id, openFindings]),
      ),
    ).toEqual({
      [fixture.reviewedPullRequestId]: { critical: 0, high: 2 },
      [fixture.freshPullRequestId]: { critical: 0, high: 0 },
    });
  });
});

describe("next review", () => {
  it("picks an unfinished queued review other than the current one", async () => {
    const caller = createCaller({
      db,
      auth: { userId: fixture.userId, has: () => true },
      headers: new Headers(),
    });

    await expect(
      caller.nextReview({ pullRequestId: fixture.freshPullRequestId }),
    ).resolves.toMatchObject({
      id: fixture.reviewedPullRequestId,
      totalUnits: 3,
      signedUnits: 2,
    });
    // The only other queued pull request has no reviewable units yet.
    await expect(
      caller.nextReview({ pullRequestId: fixture.reviewedPullRequestId }),
    ).resolves.toBeNull();
  });

  it("skips pull requests the reviewer removed from the queue", async () => {
    await db
      .update(reviewQueueItems)
      .set({ state: "removed", removedAt: new Date() })
      .where(eq(reviewQueueItems.pullRequestId, fixture.reviewedPullRequestId));
    try {
      await expect(
        createCaller({
          db,
          auth: { userId: fixture.userId, has: () => true },
          headers: new Headers(),
        }).nextReview({ pullRequestId: fixture.freshPullRequestId }),
      ).resolves.toBeNull();
    } finally {
      await db
        .update(reviewQueueItems)
        .set({ state: "active", removedAt: null })
        .where(
          eq(reviewQueueItems.pullRequestId, fixture.reviewedPullRequestId),
        );
    }
  });
});

describe("achievement totals", () => {
  it("totals the reviewer's own active review events", async () => {
    const stats = await createCaller({
      db,
      auth: { userId: fixture.userId, has: () => true },
      headers: new Headers(),
    }).gamification();

    expect(stats).toMatchObject({
      totalSignOffs: 2,
      reviewSeconds: 75,
      currentStreak: 0,
      longestStreak: 0,
      experiencePoints: 0,
    });
  });
});
