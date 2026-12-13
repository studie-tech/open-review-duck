import { randomUUID } from "node:crypto";
import { TRPCError } from "@trpc/server";
import { eq, inArray } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  providerConnections,
  pullRequests,
  repositories,
  reviewComments,
  reviewSnapshots,
  reviewUnits,
  users,
  workspaceMembers,
  workspaces,
} from "@/drizzle/schema";
import { db } from "~/server/db";
import {
  assertCommentIsTheReviewersToChange,
  forgetPublishedComments,
  publishedCommentLedger,
} from "./comments";

const fixture = {
  authorId: `integration-${randomUUID()}`,
  otherReviewerId: `integration-${randomUUID()}`,
  workspaceId: randomUUID(),
  connectionId: randomUUID(),
  repositoryId: randomUUID(),
  pullRequestId: randomUUID(),
  otherPullRequestId: randomUUID(),
  firstSnapshotId: randomUUID(),
  secondSnapshotId: randomUUID(),
  otherSnapshotId: randomUUID(),
  firstUnitId: randomUUID(),
  secondUnitId: randomUUID(),
  otherUnitId: randomUUID(),
};

/** A provider conversation whose root comment ReviewDuck published. */
const thread = {
  externalId: "910009",
  comments: [{ externalId: "910009" }, { externalId: "910010" }],
};

/** Builds one review unit of a snapshot. */
function unit(id: string, snapshotId: string) {
  return {
    id,
    snapshotId,
    stableKey: "src/lib/discountCodes.ts:function:discountFor",
    path: "src/lib/discountCodes.ts",
    language: "typescript",
    kind: "function" as const,
    name: "discountFor",
    startLine: 35,
    endLine: 42,
    contentHash: "c".repeat(64),
    semanticHash: "d".repeat(64),
    reviewOrder: 0,
  };
}

beforeAll(async () => {
  await db
    .insert(users)
    .values([{ id: fixture.authorId }, { id: fixture.otherReviewerId }]);
  await db.insert(workspaces).values({
    id: fixture.workspaceId,
    ownerId: fixture.authorId,
    name: "Comment ledger integration workspace",
    slug: `integration-${randomUUID()}`,
  });
  await db.insert(workspaceMembers).values([
    {
      workspaceId: fixture.workspaceId,
      userId: fixture.authorId,
      role: "owner",
    },
    {
      workspaceId: fixture.workspaceId,
      userId: fixture.otherReviewerId,
      role: "member",
    },
  ]);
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
    name: "comment-ledger",
    defaultBranch: "main",
    webUrl: "https://github.com/reviewduck/comment-ledger",
  });
  await db.insert(pullRequests).values(
    [fixture.pullRequestId, fixture.otherPullRequestId].map((id, index) => ({
      id,
      repositoryId: fixture.repositoryId,
      externalId: `pull-request-${randomUUID()}`,
      number: index + 1,
      title: "Comment ledger",
      authorLogin: "reviewduck",
      sourceBranch: `feature-${index}`,
      targetBranch: "main",
      headSha: "a".repeat(40),
      baseSha: "b".repeat(40),
      webUrl: `https://github.com/reviewduck/comment-ledger/pull/${index + 1}`,
    })),
  );
  await db.insert(reviewSnapshots).values([
    {
      id: fixture.firstSnapshotId,
      pullRequestId: fixture.pullRequestId,
      headSha: "e".repeat(40),
      baseSha: "b".repeat(40),
      version: 1,
    },
    {
      id: fixture.secondSnapshotId,
      pullRequestId: fixture.pullRequestId,
      headSha: "a".repeat(40),
      baseSha: "b".repeat(40),
      version: 2,
    },
    {
      id: fixture.otherSnapshotId,
      pullRequestId: fixture.otherPullRequestId,
      headSha: "a".repeat(40),
      baseSha: "b".repeat(40),
      version: 1,
    },
  ]);
  await db
    .insert(reviewUnits)
    .values([
      unit(fixture.firstUnitId, fixture.firstSnapshotId),
      unit(fixture.secondUnitId, fixture.secondSnapshotId),
      unit(fixture.otherUnitId, fixture.otherSnapshotId),
    ]);
  // The conversation was opened and answered while the first revision was
  // current, so both rows hang off that revision's unit.
  await db.insert(reviewComments).values([
    {
      unitId: fixture.firstUnitId,
      userId: fixture.authorId,
      source: "user",
      body: "Root",
      line: 36,
      status: "published",
      publishedAs: "reviewer",
      providerExternalId: thread.externalId,
    },
    {
      unitId: fixture.firstUnitId,
      userId: fixture.authorId,
      source: "user",
      body: "Reply",
      line: 36,
      status: "published",
      providerCommentExternalId: "910010",
    },
  ]);
});

afterAll(async () => {
  await db
    .delete(users)
    .where(inArray(users.id, [fixture.authorId, fixture.otherReviewerId]));
});

describe("published comment ledger across revisions", () => {
  it("still names the author after the pull request moved to a new revision", async () => {
    await expect(
      publishedCommentLedger(db, fixture.pullRequestId, thread, "910009"),
    ).resolves.toEqual({ userId: fixture.authorId, publishedAs: "reviewer" });
    await expect(
      publishedCommentLedger(db, fixture.pullRequestId, thread, "910010"),
    ).resolves.toEqual({ userId: fixture.authorId, publishedAs: "workspace" });
  });

  it("reads nothing from another pull request that reused the provider ids", async () => {
    await expect(
      publishedCommentLedger(db, fixture.otherPullRequestId, thread, "910009"),
    ).resolves.toBeUndefined();
  });

  it("keeps another reviewer from changing a comment published on an earlier revision", async () => {
    await expect(
      assertCommentIsTheReviewersToChange(
        db,
        fixture.otherReviewerId,
        fixture.pullRequestId,
        thread,
        "910010",
      ),
    ).rejects.toBeInstanceOf(TRPCError);
  });

  it("forgets a deleted conversation recorded against an earlier revision", async () => {
    await forgetPublishedComments(db, fixture.pullRequestId, {
      conversationIds: [thread.externalId],
      commentIds: ["910010"],
    });

    await expect(
      db
        .select({ id: reviewComments.id })
        .from(reviewComments)
        .where(eq(reviewComments.unitId, fixture.firstUnitId)),
    ).resolves.toEqual([]);
  });
});
