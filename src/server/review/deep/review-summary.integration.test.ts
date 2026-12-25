import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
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
  aiJobs,
  aiPreferences,
  aiReviewItems,
  providerConnections,
  pullRequests,
  repositories,
  reviewSnapshots,
  users,
  workspaceMembers,
  workspaces,
} from "@/drizzle/schema";
import { db } from "~/server/db";
import { ProviderError } from "~/server/providers/types";
import { publishReviewSummary } from "./review-summary";

const provider = vi.hoisted(() => ({
  createPullRequestComment: vi.fn(),
  editPullRequestComment: vi.fn(),
  writeAs: vi.fn(),
}));

vi.mock("~/server/providers/user-credentials", () => ({
  providerForReviewerWrite: provider.writeAs,
}));

const userId = `review-summary-${randomUUID()}`;
const workspaceId = randomUUID();
const repositoryId = randomUUID();
const pullRequestId = randomUUID();
let version = 0;

/** Records one finished review of the pull request's next revision. */
async function finishedReview(
  overrides: Partial<typeof aiJobs.$inferInsert> = {},
) {
  version += 1;
  const snapshotId = randomUUID();
  await db.insert(reviewSnapshots).values({
    id: snapshotId,
    pullRequestId,
    headSha: version.toString().repeat(40),
    baseSha: "b".repeat(40),
    version,
  });
  const id = randomUUID();
  await db.insert(aiJobs).values({
    id,
    workspaceId,
    pullRequestId,
    snapshotId,
    userId,
    kind: "review",
    status: "completed",
    ...overrides,
  });
  await db.insert(aiReviewItems).values({
    workspaceId,
    parentJobId: id,
    path: "src/refund.ts",
    changeType: "modified",
    changedLineCount: 4,
    fingerprint: "f".repeat(64),
    state: "completed",
  });
  return id;
}

/** Reads which comment the pull request's summary lives in. */
async function storedComment() {
  return db.query.pullRequests.findFirst({
    columns: {
      summaryCommentExternalId: true,
      summaryCommentPublishedAs: true,
    },
    where: eq(pullRequests.id, pullRequestId),
  });
}

beforeAll(async () => {
  await db.insert(users).values({ id: userId });
  await db.insert(workspaces).values({
    id: workspaceId,
    ownerId: userId,
    name: "Review summary",
    slug: `review-summary-${randomUUID()}`,
  });
  await db
    .insert(workspaceMembers)
    .values({ workspaceId, userId, role: "owner" });
  const connectionId = randomUUID();
  await db.insert(providerConnections).values({
    id: connectionId,
    workspaceId,
    provider: "github",
    externalAccountId: `summary-${randomUUID()}`,
    displayName: "Review summary",
  });
  await db.insert(repositories).values({
    id: repositoryId,
    workspaceId,
    connectionId,
    externalId: "repository-1",
    owner: "reviewduck",
    name: "summary",
    defaultBranch: "main",
    webUrl: "https://github.com/reviewduck/summary",
  });
  await db
    .insert(aiPreferences)
    .values({ workspaceId, publishReviewSummary: true });
});

beforeEach(async () => {
  vi.clearAllMocks();
  version = 0;
  provider.createPullRequestComment.mockResolvedValue({ externalId: "71" });
  provider.editPullRequestComment.mockResolvedValue(undefined);
  provider.writeAs.mockImplementation(
    async (_db, _connection, _userId, publishedAs) => ({
      provider,
      publishedAs: publishedAs ?? "workspace",
    }),
  );
  await db
    .update(aiPreferences)
    .set({ publishReviewSummary: true })
    .where(eq(aiPreferences.workspaceId, workspaceId));
  await db.delete(pullRequests).where(eq(pullRequests.id, pullRequestId));
  await db.insert(pullRequests).values({
    id: pullRequestId,
    repositoryId,
    externalId: `pull-request-${randomUUID()}`,
    number: 7,
    title: "Review summary",
    authorLogin: "reviewduck",
    sourceBranch: "feature",
    targetBranch: "main",
    headSha: "a".repeat(40),
    baseSha: "b".repeat(40),
    webUrl: "https://github.com/reviewduck/summary/pull/7",
  });
});

afterAll(async () => {
  await db.delete(workspaces).where(eq(workspaces.id, workspaceId));
  await db.delete(users).where(eq(users.id, userId));
});

describe("publishReviewSummary", () => {
  it("posts one comment and rewrites it after every later review", async () => {
    await expect(
      publishReviewSummary(db, await finishedReview()),
    ).resolves.toBe("posted");
    expect(provider.createPullRequestComment).toHaveBeenCalledWith({
      repositoryExternalId: "repository-1",
      pullRequestNumber: 7,
      body: expect.stringContaining("Reviewed 1 file at `111111111`."),
    });
    await expect(storedComment()).resolves.toEqual({
      summaryCommentExternalId: "71",
      summaryCommentPublishedAs: "workspace",
    });

    await expect(
      publishReviewSummary(db, await finishedReview()),
    ).resolves.toBe("updated");
    expect(provider.createPullRequestComment).toHaveBeenCalledOnce();
    expect(provider.editPullRequestComment).toHaveBeenCalledWith(
      expect.objectContaining({
        commentExternalId: "71",
        body: expect.stringContaining("`222222222`"),
      }),
    );
  });

  it("edits as the identity that posted the comment", async () => {
    await db
      .update(pullRequests)
      .set({
        summaryCommentExternalId: "71",
        summaryCommentPublishedAs: "reviewer",
      })
      .where(eq(pullRequests.id, pullRequestId));
    await publishReviewSummary(db, await finishedReview());
    expect(provider.writeAs).toHaveBeenCalledExactlyOnceWith(
      expect.anything(),
      expect.objectContaining({ workspaceId }),
      userId,
      "reviewer",
    );
  });

  it("posts again when somebody deleted the comment", async () => {
    await publishReviewSummary(db, await finishedReview());
    provider.editPullRequestComment.mockRejectedValueOnce(
      new ProviderError("github", "Not found", 404),
    );
    provider.createPullRequestComment.mockResolvedValueOnce({
      externalId: "72",
    });
    await expect(
      publishReviewSummary(db, await finishedReview()),
    ).resolves.toBe("posted");
    await expect(storedComment()).resolves.toMatchObject({
      summaryCommentExternalId: "72",
    });
  });

  it("keeps the comment it knows when the provider refuses the edit", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    await publishReviewSummary(db, await finishedReview());
    provider.editPullRequestComment.mockRejectedValueOnce(
      new ProviderError("github", "Unavailable", 503),
    );
    await expect(
      publishReviewSummary(db, await finishedReview()),
    ).resolves.toBe("failed");
    expect(provider.createPullRequestComment).toHaveBeenCalledOnce();
    await expect(storedComment()).resolves.toMatchObject({
      summaryCommentExternalId: "71",
    });
  });

  it("posts nothing unless the workspace asked for it", async () => {
    await db
      .update(aiPreferences)
      .set({ publishReviewSummary: false })
      .where(eq(aiPreferences.workspaceId, workspaceId));
    await expect(
      publishReviewSummary(db, await finishedReview()),
    ).resolves.toBe("unwanted");
    expect(provider.writeAs).not.toHaveBeenCalled();
  });

  it.each([
    { status: "failed" as const },
    { reviewScope: "repository_snapshot" },
  ])("posts nothing for a review with %o", async (overrides) => {
    await expect(
      publishReviewSummary(db, await finishedReview(overrides)),
    ).resolves.toBe("unwanted");
  });
});
