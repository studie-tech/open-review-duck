import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import {
  providerConnections,
  pullRequests,
  repositories,
  reviewComments,
  reviewSnapshots,
  reviewUnitVersions,
  users,
  workspaceMembers,
  workspaces,
} from "@/drizzle/schema";
import { createCallerFactory } from "~/server/api/trpc";
import { db } from "~/server/db";
import { insertUnits } from "~/test/unit-storage";
import { reviewRouter } from "./review";

const remote = vi.hoisted(() => ({
  listInlineCommentThreads: vi.fn(),
  replyToInlineThread: vi.fn(),
}));
vi.mock("~/server/providers/credentials", async (importOriginal) => ({
  ...(await importOriginal<typeof import("~/server/providers/credentials")>()),
  providerForConnection: async () => remote,
}));
vi.mock("~/server/providers/user-credentials", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("~/server/providers/user-credentials")
  >()),
  providerForReviewerWrite: async () => ({
    provider: remote,
    publishedAs: "workspace",
  }),
}));

const fixture = {
  userId: `review-reply-${randomUUID()}`,
  workspaceId: randomUUID(),
  connectionId: randomUUID(),
  repositoryId: randomUUID(),
  pullRequestId: randomUUID(),
  olderSnapshotId: randomUUID(),
  newestSnapshotId: randomUUID(),
  unitId: randomUUID(),
};
const headSha = "a".repeat(40);
const baseSha = "b".repeat(40);

/** Builds a caller acting as the fixture reviewer. */
const caller = () =>
  createCallerFactory(reviewRouter)({
    db,
    auth: { userId: fixture.userId, has: () => true },
    headers: new Headers(),
  });

/** Takes the older snapshot out of every read, as retention does first. */
const retireOlderSnapshot = () =>
  db
    .update(reviewSnapshots)
    .set({ version: sql`-abs(${reviewSnapshots.version})` })
    .where(eq(reviewSnapshots.id, fixture.olderSnapshotId));

beforeAll(async () => {
  await db.insert(users).values({ id: fixture.userId });
  await db.insert(workspaces).values({
    id: fixture.workspaceId,
    ownerId: fixture.userId,
    name: "Reply workspace",
    slug: `review-reply-${randomUUID()}`,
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
    externalAccountId: "reply-account",
    displayName: "Reply connection",
  });
  await db.insert(repositories).values({
    id: fixture.repositoryId,
    workspaceId: fixture.workspaceId,
    connectionId: fixture.connectionId,
    externalId: `repository-${randomUUID()}`,
    owner: "reviewduck",
    name: "reply",
    defaultBranch: "main",
    webUrl: "https://github.com/reviewduck/reply",
  });
  await db.insert(pullRequests).values({
    id: fixture.pullRequestId,
    repositoryId: fixture.repositoryId,
    externalId: `pull-request-${randomUUID()}`,
    number: 1,
    title: "Reply pull request",
    authorLogin: "reviewduck",
    sourceBranch: "feature",
    targetBranch: "main",
    headSha,
    baseSha,
    webUrl: "https://github.com/reviewduck/reply/pull/1",
  });
});

beforeEach(async () => {
  remote.listInlineCommentThreads.mockReset().mockResolvedValue([
    {
      externalId: "thread-1",
      path: "src/reply.ts",
      line: 3,
      comments: [{ externalId: "comment-1" }],
    },
  ]);
  remote.replyToInlineThread.mockReset();
  await db
    .delete(reviewSnapshots)
    .where(eq(reviewSnapshots.pullRequestId, fixture.pullRequestId));
  await db.insert(reviewSnapshots).values([
    {
      id: fixture.olderSnapshotId,
      pullRequestId: fixture.pullRequestId,
      headSha,
      baseSha,
      version: 1,
    },
    {
      id: fixture.newestSnapshotId,
      pullRequestId: fixture.pullRequestId,
      headSha,
      baseSha,
      version: 2,
    },
  ]);
  await insertUnits([
    {
      id: fixture.unitId,
      snapshotId: fixture.olderSnapshotId,
      stableKey: "reply",
      path: "src/reply.ts",
      language: "typescript",
      kind: "function",
      name: "reply",
      startLine: 1,
      endLine: 10,
      contentHash: "h",
      semanticHash: "h",
      reviewOrder: 0,
    },
  ]);
});

afterAll(async () => {
  await db.delete(workspaces).where(eq(workspaces.id, fixture.workspaceId));
  await db.delete(users).where(eq(users.id, fixture.userId));
});

describe("replyToThread on a revision retention retires", () => {
  it("refuses before posting when only a retired revision lists the unit", async () => {
    await retireOlderSnapshot();

    await expect(
      caller().replyToThread({
        unitId: fixture.unitId,
        threadExternalId: "thread-1",
        body: "Thanks",
      }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(remote.replyToInlineThread).not.toHaveBeenCalled();
  });

  it("records a reply the provider accepted while the revision was retired", async () => {
    remote.replyToInlineThread.mockImplementation(async () => {
      await retireOlderSnapshot();
      return { externalId: "reply-1" };
    });

    await expect(
      caller().replyToThread({
        unitId: fixture.unitId,
        threadExternalId: "thread-1",
        body: "Thanks",
      }),
    ).resolves.toMatchObject({ externalId: "reply-1" });
    expect(
      await db
        .select({ body: reviewComments.body })
        .from(reviewComments)
        .where(eq(reviewComments.unitVersionId, fixture.unitId)),
    ).toEqual([{ body: "Thanks" }]);
  });

  it("keeps who wrote a posted reply whose unit retention already removed", async () => {
    remote.replyToInlineThread.mockImplementation(async () => {
      await db
        .delete(reviewUnitVersions)
        .where(eq(reviewUnitVersions.id, fixture.unitId));
      return { externalId: "reply-2" };
    });

    await expect(
      caller().replyToThread({
        unitId: fixture.unitId,
        threadExternalId: "thread-1",
        body: "Thanks again",
      }),
    ).resolves.toMatchObject({ externalId: "reply-2" });
    expect(
      await db
        .select({
          userId: reviewComments.userId,
          path: reviewComments.path,
          unitVersionId: reviewComments.unitVersionId,
          providerCommentExternalId: reviewComments.providerCommentExternalId,
        })
        .from(reviewComments)
        .where(eq(reviewComments.body, "Thanks again")),
    ).toEqual([
      {
        userId: fixture.userId,
        path: "src/reply.ts",
        unitVersionId: null,
        providerCommentExternalId: expect.stringContaining("reply-2"),
      },
    ]);
  });

  it("does not fail a posted reply whose pull request was deleted", async () => {
    const pullRequest = await db.query.pullRequests.findFirst({
      where: eq(pullRequests.id, fixture.pullRequestId),
    });
    remote.replyToInlineThread.mockImplementation(async () => {
      await db
        .delete(pullRequests)
        .where(eq(pullRequests.id, fixture.pullRequestId));
      return { externalId: "reply-3" };
    });

    try {
      await expect(
        caller().replyToThread({
          unitId: fixture.unitId,
          threadExternalId: "thread-1",
          body: "Thanks once more",
        }),
      ).resolves.toMatchObject({ externalId: "reply-3" });
      expect(
        await db
          .select({ id: reviewComments.id })
          .from(reviewComments)
          .where(eq(reviewComments.body, "Thanks once more")),
      ).toEqual([]);
    } finally {
      if (pullRequest) await db.insert(pullRequests).values(pullRequest);
    }
  });
});
