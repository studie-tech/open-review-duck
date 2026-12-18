import { randomUUID } from "node:crypto";
import { eq, inArray } from "drizzle-orm";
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
  reviewSnapshots,
  signOffs,
  users,
  workspaceMembers,
  workspaces,
} from "@/drizzle/schema";
import { createCallerFactory } from "~/server/api/trpc";
import { db } from "~/server/db";
import { BRANCH_HEAD_MOVED_FAILURE } from "~/server/providers/http";
import {
  ProviderError,
  type ProviderPullRequestLifecycle,
} from "~/server/providers/types";
import { insertUnits, signOffKeyOfUnit } from "~/test/unit-storage";
import { reviewRouter } from "./review";

const remote = vi.hoisted(() => ({
  load: vi.fn(),
  merge: vi.fn(),
  update: vi.fn(),
  lifecycle: vi.fn(),
}));
vi.mock("~/server/review/provider-thread", async (importOriginal) => ({
  ...(await importOriginal<typeof import("~/server/review/provider-thread")>()),
  providerLifecycleForConnection: remote.load,
}));

const fixture = {
  userId: `update-branch-${randomUUID()}`,
  workspaceId: randomUUID(),
  connectionId: randomUUID(),
  repositoryId: randomUUID(),
  pullRequestId: randomUUID(),
  snapshotId: randomUUID(),
  unitId: randomUUID(),
};
const headSha = "a".repeat(40);
const baseSha = "b".repeat(40);
const lifecycle: ProviderPullRequestLifecycle = {
  checks: [],
  summary: "empty",
  headSha,
  pullRequestState: "open",
  mergeable: true,
  canMerge: false,
  hasMergePermission: true,
  canBypassMergeRequirements: false,
  mergeBypassPermission: "denied",
  mergeBlockedReason: "Branch is behind the target and must be updated",
  mergeBlockedFix: "update_branch",
  mergeActionLabel: "Merge",
};
const createCaller = createCallerFactory(reviewRouter);
const caller = createCaller({
  auth: { userId: fixture.userId, has: () => false },
  db,
  headers: new Headers(),
});
const outsiderId = `update-branch-outsider-${randomUUID()}`;
const outsider = createCaller({
  auth: { userId: outsiderId, has: () => false },
  db,
  headers: new Headers(),
});

beforeAll(async () => {
  await db.insert(users).values([{ id: fixture.userId }, { id: outsiderId }]);
  await db.insert(workspaces).values({
    id: fixture.workspaceId,
    ownerId: fixture.userId,
    name: "Update branch test",
    slug: `update-branch-${randomUUID()}`,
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
    externalAccountId: randomUUID(),
    displayName: "Test",
  });
  await db.insert(repositories).values({
    id: fixture.repositoryId,
    workspaceId: fixture.workspaceId,
    connectionId: fixture.connectionId,
    externalId: "42",
    owner: "acme",
    name: "update",
    defaultBranch: "main",
    webUrl: "https://github.com/acme/update",
  });
  await db.insert(pullRequests).values({
    id: fixture.pullRequestId,
    repositoryId: fixture.repositoryId,
    externalId: "12",
    number: 12,
    title: "Update branch test",
    authorLogin: "acme",
    sourceBranch: "feature",
    targetBranch: "main",
    headSha,
    baseSha,
    webUrl: "https://github.com/acme/update/pull/12",
  });
  await db.insert(reviewSnapshots).values({
    id: fixture.snapshotId,
    pullRequestId: fixture.pullRequestId,
    headSha,
    baseSha,
    version: 1,
  });
  await insertUnits([
    {
      id: fixture.unitId,
      snapshotId: fixture.snapshotId,
      stableKey: "test-function",
      path: "src/test.ts",
      language: "typescript",
      kind: "function",
      name: "test",
      startLine: 1,
      endLine: 3,
      contentHash: "c".repeat(64),
      semanticHash: "d".repeat(64),
      reviewOrder: 1,
    },
  ]);
  await db.insert(signOffs).values({
    userId: fixture.userId,
    semanticHash: "d".repeat(64),
    ...signOffKeyOfUnit(fixture.unitId),
  });
});

beforeEach(async () => {
  vi.clearAllMocks();
  await db
    .update(pullRequests)
    .set({ state: "open" })
    .where(eq(pullRequests.id, fixture.pullRequestId));
  await db
    .update(signOffs)
    .set({ invalidatedAt: null })
    .where(eq(signOffs.unitVersionId, fixture.unitId));
  remote.load.mockResolvedValue({
    provider: {
      mergePullRequest: remote.merge,
      updatePullRequestBranch: remote.update,
      getPullRequestLifecycle: remote.lifecycle,
    },
    lifecycle,
    remotePullRequest: { headSha, baseSha },
  });
  remote.merge.mockResolvedValue(undefined);
  remote.update.mockResolvedValue(undefined);
  remote.lifecycle.mockResolvedValue({
    ...lifecycle,
    pullRequestState: "merged",
    canBypassMergeRequirements: false,
  });
});

afterAll(async () => {
  await db.delete(users).where(inArray(users.id, [fixture.userId, outsiderId]));
});

describe("branch update authorization matches merge", () => {
  it("hides the pull request from people outside its workspace, as merge does", async () => {
    await expect(
      outsider.updatePullRequestBranch({
        pullRequestId: fixture.pullRequestId,
      }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(
      outsider.mergePullRequest({ pullRequestId: fixture.pullRequestId }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(remote.load).not.toHaveBeenCalled();
    expect(remote.update).not.toHaveBeenCalled();
  });

  it("updates through the credential merge would use, from the reviewed head", async () => {
    expect(
      await caller.updatePullRequestBranch({
        pullRequestId: fixture.pullRequestId,
      }),
    ).toEqual({ requestedHeadSha: headSha });
    await expect(
      caller.mergePullRequest({ pullRequestId: fixture.pullRequestId }),
    ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
    // Both actions resolve their provider through the same call, so a
    // reviewer's personal account and the installation fallback apply alike.
    expect(remote.load).toHaveBeenCalledTimes(2);
    expect(remote.load.mock.calls[0]).toEqual(remote.load.mock.calls[1]);
    expect(remote.load).toHaveBeenCalledWith(
      db,
      expect.objectContaining({ id: fixture.connectionId }),
      "42",
      12,
      fixture.userId,
    );
    expect(remote.update).toHaveBeenCalledExactlyOnceWith({
      repositoryExternalId: "42",
      pullRequestNumber: 12,
      headSha,
    });
    expect(remote.merge).not.toHaveBeenCalled();
  });

  it("refuses a credential that may not merge or push", async () => {
    remote.load.mockResolvedValueOnce({
      provider: { updatePullRequestBranch: remote.update },
      lifecycle: { ...lifecycle, hasMergePermission: false },
      remotePullRequest: { headSha, baseSha },
    });
    await expect(
      caller.updatePullRequestBranch({
        pullRequestId: fixture.pullRequestId,
      }),
    ).rejects.toMatchObject({
      code: "FORBIDDEN",
      message: expect.stringMatching(/did not allow updating this branch/),
    });
    expect(remote.update).not.toHaveBeenCalled();
  });

  it("requires a complete ReviewDuck review, as merge does", async () => {
    await db
      .update(signOffs)
      .set({ invalidatedAt: new Date() })
      .where(eq(signOffs.unitVersionId, fixture.unitId));
    await expect(
      caller.updatePullRequestBranch({
        pullRequestId: fixture.pullRequestId,
      }),
    ).rejects.toMatchObject({
      code: "PRECONDITION_FAILED",
      message: "Complete every review unit before updating the branch",
    });
    await expect(
      caller.mergePullRequest({ pullRequestId: fixture.pullRequestId }),
    ).rejects.toMatchObject({
      code: "PRECONDITION_FAILED",
      message: "Complete every review unit before merging",
    });
    expect(remote.load).not.toHaveBeenCalled();
    expect(remote.update).not.toHaveBeenCalled();
  });

  it.each([
    { headSha: "new-head", baseSha },
    { headSha, baseSha: "new-base" },
  ])(
    "requires synchronization when either revision moves: %j",
    async (revision) => {
      remote.load.mockResolvedValueOnce({
        provider: { updatePullRequestBranch: remote.update },
        lifecycle,
        remotePullRequest: revision,
      });
      await expect(
        caller.updatePullRequestBranch({
          pullRequestId: fixture.pullRequestId,
        }),
      ).rejects.toMatchObject({ code: "CONFLICT" });
      expect(remote.update).not.toHaveBeenCalled();
    },
  );

  it("only updates a branch the provider reports as behind", async () => {
    remote.load.mockResolvedValueOnce({
      provider: { updatePullRequestBranch: remote.update },
      lifecycle: {
        ...lifecycle,
        mergeBlockedReason: "Required approvals are missing",
        mergeBlockedFix: undefined,
      },
      remotePullRequest: { headSha, baseSha },
    });
    await expect(
      caller.updatePullRequestBranch({
        pullRequestId: fixture.pullRequestId,
      }),
    ).rejects.toMatchObject({
      code: "PRECONDITION_FAILED",
      message: "Required approvals are missing",
    });
    expect(remote.update).not.toHaveBeenCalled();
  });

  it("asks for a refresh when the head moves before GitHub applies the update", async () => {
    remote.update.mockRejectedValueOnce(
      new ProviderError(
        "github",
        `422 Unprocessable Entity: ${BRANCH_HEAD_MOVED_FAILURE}`,
        422,
      ),
    );
    await expect(
      caller.updatePullRequestBranch({
        pullRequestId: fixture.pullRequestId,
      }),
    ).rejects.toMatchObject({
      code: "CONFLICT",
      message: "The branch changed on GitHub; refresh and try again",
    });
  });
});
