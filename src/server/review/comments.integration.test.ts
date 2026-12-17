import { randomUUID } from "node:crypto";
import { TRPCError } from "@trpc/server";
import { eq, inArray } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  providerConnections,
  pullRequests,
  repositories,
  reviewComments,
  reviewSnapshots,
  reviewUnits,
  snapshotFiles,
  users,
  workspaceMembers,
  workspaces,
} from "@/drizzle/schema";
import { db } from "~/server/db";
import { storeUnitsAsVersionsWhenRead } from "~/test/unit-storage";
import {
  assertCommentIsTheReviewersToChange,
  type CommentLedgerScope,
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
  path: "src/lib/discountCodes.ts",
  line: 36,
  comments: [{ externalId: "910009" }, { externalId: "910010" }],
};

const github: CommentLedgerScope = {
  provider: "github",
  pullRequestId: fixture.pullRequestId,
};
const azure: CommentLedgerScope = {
  provider: "azure_devops",
  pullRequestId: fixture.pullRequestId,
};

/** An Azure DevOps thread, whose comment ids restart at 1 in every thread. */
function azureThread(externalId: string, line: number) {
  return {
    externalId,
    path: "src/lib/discountCodes.ts",
    line,
    comments: [{ externalId: "1" }, { externalId: "2" }],
  };
}

/** Builds one published ledger row on the first revision's unit. */
function publishedRow(
  userId: string,
  keys: { providerCommentExternalId?: string; providerExternalId?: string },
  line = 36,
) {
  return {
    unitId: fixture.firstUnitId,
    pullRequestId: fixture.pullRequestId,
    path: "src/lib/discountCodes.ts",
    userId,
    source: "user" as const,
    body: "Comment",
    line,
    status: "published" as const,
    ...keys,
  };
}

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
  const snapshotIds = [
    fixture.firstSnapshotId,
    fixture.secondSnapshotId,
    fixture.otherSnapshotId,
  ];
  const files = await db
    .insert(snapshotFiles)
    .values(
      snapshotIds.map((snapshotId) => ({
        snapshotId,
        path: "src/lib/discountCodes.ts",
        language: "typescript",
        changeType: "modified" as const,
      })),
    )
    .returning({ id: snapshotFiles.id, snapshotId: snapshotFiles.snapshotId });
  const fileOf = new Map(files.map((file) => [file.snapshotId, file.id]));
  await db
    .insert(reviewUnits)
    .values(
      [
        unit(fixture.firstUnitId, fixture.firstSnapshotId),
        unit(fixture.secondUnitId, fixture.secondSnapshotId),
        unit(fixture.otherUnitId, fixture.otherSnapshotId),
      ].map((row) => ({ ...row, snapshotFileId: fileOf.get(row.snapshotId) })),
    );
  await storeUnitsAsVersionsWhenRead([
    fixture.pullRequestId,
    fixture.otherPullRequestId,
  ]);
});

// Every test starts from the same ledger, so none depends on what another
// test wrote or deleted.
beforeEach(async () => {
  await db
    .delete(reviewComments)
    .where(
      inArray(reviewComments.unitId, [
        fixture.firstUnitId,
        fixture.secondUnitId,
        fixture.otherUnitId,
      ]),
    );
  // The conversation was opened and answered while the first revision was
  // current, so both rows hang off that revision's unit.
  await db.insert(reviewComments).values([
    {
      ...publishedRow(fixture.authorId, {
        providerExternalId: thread.externalId,
      }),
      publishedAs: "reviewer",
    },
    publishedRow(fixture.authorId, { providerCommentExternalId: "910010" }),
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
      publishedCommentLedger(db, github, thread, "910009"),
    ).resolves.toEqual({ userId: fixture.authorId, publishedAs: "reviewer" });
    await expect(
      publishedCommentLedger(db, github, thread, "910010"),
    ).resolves.toEqual({ userId: fixture.authorId, publishedAs: "workspace" });
  });

  it("reads nothing from another pull request that reused the provider ids", async () => {
    await expect(
      publishedCommentLedger(
        db,
        { ...github, pullRequestId: fixture.otherPullRequestId },
        thread,
        "910009",
      ),
    ).resolves.toBeUndefined();
  });

  it("keeps another reviewer from changing a comment published on an earlier revision", async () => {
    await expect(
      assertCommentIsTheReviewersToChange(
        db,
        fixture.otherReviewerId,
        github,
        thread,
        "910010",
      ),
    ).rejects.toBeInstanceOf(TRPCError);
  });

  it("names a reply's own author once it leads the conversation", async () => {
    await db
      .update(reviewComments)
      .set({ userId: fixture.otherReviewerId })
      .where(eq(reviewComments.providerCommentExternalId, "910010"));
    const withoutRoot = { ...thread, comments: [{ externalId: "910010" }] };

    await expect(
      publishedCommentLedger(db, github, withoutRoot, "910010"),
    ).resolves.toEqual({
      userId: fixture.otherReviewerId,
      publishedAs: "workspace",
    });
    await expect(
      assertCommentIsTheReviewersToChange(
        db,
        fixture.otherReviewerId,
        github,
        withoutRoot,
        "910010",
      ),
    ).resolves.toMatchObject({ userId: fixture.otherReviewerId });
  });

  it("forgets a deleted conversation recorded against an earlier revision", async () => {
    await forgetPublishedComments(db, github, thread, {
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

describe("Azure DevOps replies, whose ids repeat across threads", () => {
  const first = azureThread("71", 36);
  const second = azureThread("72", 40);

  it("names each reply's own author when two threads reuse its id", async () => {
    await db
      .insert(reviewComments)
      .values([
        publishedRow(fixture.authorId, { providerCommentExternalId: "71/2" }),
        publishedRow(
          fixture.otherReviewerId,
          { providerCommentExternalId: "72/2" },
          40,
        ),
      ]);

    await expect(
      publishedCommentLedger(db, azure, first, "2"),
    ).resolves.toMatchObject({ userId: fixture.authorId });
    await expect(
      publishedCommentLedger(db, azure, second, "2"),
    ).resolves.toMatchObject({ userId: fixture.otherReviewerId });
  });

  it("forgets only the deleted thread's reply", async () => {
    await db
      .insert(reviewComments)
      .values([
        publishedRow(fixture.authorId, { providerCommentExternalId: "71/2" }),
        publishedRow(
          fixture.otherReviewerId,
          { providerCommentExternalId: "72/2" },
          40,
        ),
      ]);

    await forgetPublishedComments(db, azure, first, { commentIds: ["2"] });

    await expect(
      db
        .select({ key: reviewComments.providerCommentExternalId })
        .from(reviewComments)
        .where(
          inArray(reviewComments.providerCommentExternalId, ["71/2", "72/2"]),
        ),
    ).resolves.toEqual([{ key: "72/2" }]);
  });

  it("matches a reply row holding only its own id on its thread's line", async () => {
    await db.insert(reviewComments).values(
      publishedRow(fixture.otherReviewerId, {
        providerCommentExternalId: "2",
      }),
    );

    await expect(
      publishedCommentLedger(db, azure, first, "2"),
    ).resolves.toMatchObject({ userId: fixture.otherReviewerId });
    await expect(
      publishedCommentLedger(db, azure, second, "2"),
    ).resolves.toBeUndefined();
  });
});
