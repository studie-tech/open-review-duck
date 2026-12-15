import { randomUUID } from "node:crypto";
import { and, eq, isNull } from "drizzle-orm";
import {
  afterAll,
  afterEach,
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
  syncRuns,
  users,
  workspaces,
} from "@/drizzle/schema";
import type { db as database } from "~/server/db";
import { db } from "~/server/db";

const mocks = vi.hoisted(() => ({
  refreshRepositoryPullRequestStates: vi.fn(),
  startPullRequestSync: vi.fn(),
  startPullRequestSyncFollowUp: vi.fn(),
  openPullRequests: [] as {
    number: number;
    headSha: string;
    baseSha: string;
    state: string;
  }[],
}));

vi.mock("./pull-request-state", () => ({
  refreshRepositoryPullRequestStates: mocks.refreshRepositoryPullRequestStates,
}));
vi.mock("./credentials", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  /** Answers a connection whose provider lists the configured pull requests. */
  connectionAccess: () => ({
    connection: async () => ({
      provider: "github",
      credentialKind: "github_app",
      externalAccountId: "intake-account",
    }),
    provider: async () => ({
      listOpenPullRequests: async () => mocks.openPullRequests,
    }),
  }),
}));
vi.mock("../workflows/service", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  startPullRequestSync: mocks.startPullRequestSync,
  startPullRequestSyncFollowUp: mocks.startPullRequestSyncFollowUp,
}));

import { reconcileRepositoryIntake, reconcileWorkspaceIntake } from "./intake";

type Database = typeof database;

const fixture = {
  userId: `intake-scheduling-${randomUUID()}`,
  workspaceId: randomUUID(),
  connectionId: randomUUID(),
  repositoryIdPrefix: randomUUID().slice(0, 24),
};

/** Returns a stable UUID whose lexical order matches the supplied index. */
function repositoryId(index: number) {
  return `${fixture.repositoryIdPrefix}${index.toString().padStart(12, "0")}`;
}

/** Inserts manual repositories without invoking provider credentials during a pass. */
async function insertRepositories(
  count: number,
  options?: { checkedAt?: Date | null; firstIndex?: number },
) {
  const createdAt = new Date("2026-01-01T00:00:00.000Z");
  const firstIndex = options?.firstIndex ?? 0;
  await db.insert(repositories).values(
    Array.from({ length: count }, (_value, offset) => {
      const index = firstIndex + offset;
      return {
        id: repositoryId(index),
        workspaceId: fixture.workspaceId,
        connectionId: fixture.connectionId,
        externalId: `repository-${index}`,
        owner: "reviewduck",
        name: `intake-${index}`,
        defaultBranch: "main",
        webUrl: `https://github.com/reviewduck/intake-${index}`,
        reviewIntakeMode: "manual" as const,
        pullRequestStateLastCheckedAt: options?.checkedAt,
        createdAt,
      };
    }),
  );
}

beforeAll(async () => {
  await db.insert(users).values({ id: fixture.userId });
  await db.insert(workspaces).values({
    id: fixture.workspaceId,
    ownerId: fixture.userId,
    name: "Intake scheduling workspace",
    slug: `intake-scheduling-${randomUUID()}`,
  });
  await db.insert(providerConnections).values({
    id: fixture.connectionId,
    workspaceId: fixture.workspaceId,
    provider: "github",
    externalAccountId: `intake-scheduling-${randomUUID()}`,
    displayName: "Intake scheduling connection",
  });
});

beforeEach(() => {
  mocks.refreshRepositoryPullRequestStates.mockReset();
  mocks.startPullRequestSync.mockReset();
  mocks.startPullRequestSyncFollowUp.mockReset();
  mocks.openPullRequests = [];
});

afterEach(async () => {
  await db
    .delete(repositories)
    .where(eq(repositories.workspaceId, fixture.workspaceId));
});

afterAll(async () => {
  await db.delete(users).where(eq(users.id, fixture.userId));
});

describe("workspace intake scheduling", () => {
  it("progresses beyond the first page across repeated passes", async () => {
    await insertRepositories(15);
    const claimedIds: string[] = [];
    mocks.refreshRepositoryPullRequestStates.mockImplementation(
      async (database: Database, repository: { id: string }) => {
        const [claimed] = await database
          .update(repositories)
          .set({
            pullRequestStateLastCheckedAt: new Date(
              Date.parse("2026-02-01T00:00:00.000Z") + claimedIds.length,
            ),
          })
          .where(
            and(
              eq(repositories.id, repository.id),
              isNull(repositories.pullRequestStateLastCheckedAt),
            ),
          )
          .returning({ id: repositories.id });
        if (claimed) claimedIds.push(claimed.id);
        return { checked: Boolean(claimed), changed: 0, queued: 0 };
      },
    );

    await reconcileWorkspaceIntake(db, fixture.workspaceId);
    await reconcileWorkspaceIntake(db, fixture.workspaceId);

    expect(new Set(claimedIds)).toEqual(
      new Set(
        Array.from({ length: 15 }, (_value, index) => repositoryId(index)),
      ),
    );
  });

  it("uses stable tie-breakers and prioritizes new membership", async () => {
    const checkedAt = new Date("2026-02-01T00:00:00.000Z");
    await insertRepositories(12, { checkedAt });
    mocks.refreshRepositoryPullRequestStates.mockResolvedValue({
      checked: false,
      changed: 0,
      queued: 0,
    });

    await reconcileWorkspaceIntake(db, fixture.workspaceId);

    expect(
      mocks.refreshRepositoryPullRequestStates.mock.calls.map(
        ([, repository]) => repository.id,
      ),
    ).toEqual(
      Array.from({ length: 10 }, (_value, index) => repositoryId(index)),
    );

    await db.delete(repositories).where(eq(repositories.id, repositoryId(0)));
    await insertRepositories(1, { firstIndex: 20 });
    mocks.refreshRepositoryPullRequestStates.mockClear();

    await reconcileWorkspaceIntake(db, fixture.workspaceId);

    const selected = mocks.refreshRepositoryPullRequestStates.mock.calls.map(
      ([, repository]) => repository.id,
    );
    expect(selected[0]).toBe(repositoryId(20));
    expect(selected).not.toContain(repositoryId(0));
  });

  it("does not duplicate claimed provider work across overlapping passes", async () => {
    await insertRepositories(15);
    const providerWork: string[] = [];
    mocks.refreshRepositoryPullRequestStates.mockImplementation(
      async (database: Database, repository: { id: string }) => {
        const [claimed] = await database
          .update(repositories)
          .set({ pullRequestStateLastCheckedAt: new Date() })
          .where(
            and(
              eq(repositories.id, repository.id),
              isNull(repositories.pullRequestStateLastCheckedAt),
            ),
          )
          .returning({ id: repositories.id });
        if (claimed) providerWork.push(claimed.id);
        return { checked: Boolean(claimed), changed: 0, queued: 0 };
      },
    );

    await Promise.all([
      reconcileWorkspaceIntake(db, fixture.workspaceId),
      reconcileWorkspaceIntake(db, fixture.workspaceId),
    ]);
    while (providerWork.length < 15) {
      await reconcileWorkspaceIntake(db, fixture.workspaceId);
    }

    expect(new Set(providerWork)).toEqual(
      new Set(
        Array.from({ length: 15 }, (_value, index) => repositoryId(index)),
      ),
    );
  });
});

/** Inserts an automatic-intake repository whose pull request #5 moved. */
async function insertMovedPullRequest(
  latestStatus: "cancelled" | "completed",
  latest: Partial<typeof syncRuns.$inferInsert> = {},
) {
  await insertRepositories(1);
  await db
    .update(repositories)
    .set({ reviewIntakeMode: "all", intakeOwnerId: fixture.userId })
    .where(eq(repositories.id, repositoryId(0)));
  await db.insert(pullRequests).values({
    repositoryId: repositoryId(0),
    externalId: `pull-${randomUUID()}`,
    number: 5,
    title: "Moved pull request",
    authorLogin: "reviewduck",
    sourceBranch: "feature",
    targetBranch: "main",
    headSha: "a".repeat(40),
    baseSha: "b".repeat(40),
    webUrl: "https://github.com/reviewduck/intake-0/pull/5",
  });
  await db.insert(syncRuns).values({
    workspaceId: fixture.workspaceId,
    repositoryId: repositoryId(0),
    pullRequestNumber: 5,
    status: latestStatus,
    completedAt: new Date(Date.now() - 60 * 60_000),
    ...latest,
  });
  mocks.openPullRequests = [
    {
      number: 5,
      headSha: "c".repeat(40),
      baseSha: "b".repeat(40),
      state: "open",
    },
  ];
}

describe("automatic intake after synchronizations end", () => {
  it("does not restart a pull request whose latest run a reviewer cancelled", async () => {
    await insertMovedPullRequest("cancelled", {
      completedAt: new Date(Date.now() - 10_000),
    });
    await reconcileRepositoryIntake(db, {
      workspaceId: fixture.workspaceId,
      repositoryId: repositoryId(0),
      force: true,
      retryFailed: false,
    });
    expect(mocks.startPullRequestSync).not.toHaveBeenCalled();

    // Check now asks again, and starts at once.
    await reconcileRepositoryIntake(db, {
      workspaceId: fixture.workspaceId,
      repositoryId: repositoryId(0),
      force: true,
      checkNow: true,
    });
    expect(mocks.startPullRequestSync).toHaveBeenCalledOnce();
    expect(mocks.startPullRequestSync).toHaveBeenCalledWith(
      db,
      expect.not.objectContaining({ reviewer: true, defer: true }),
    );
    expect(mocks.startPullRequestSync.mock.calls[0]?.[1]).not.toHaveProperty(
      "defer",
    );
  });

  it("catches up maintenance a run left due during a workspace pass", async () => {
    await insertMovedPullRequest("completed");
    await db
      .update(repositories)
      .set({ syncMaintenanceDueAt: new Date(Date.now() - 60_000) })
      .where(eq(repositories.id, repositoryId(0)));
    mocks.refreshRepositoryPullRequestStates.mockResolvedValue({
      checked: true,
      changed: 0,
      queued: 0,
    });
    await expect(
      reconcileWorkspaceIntake(db, fixture.workspaceId),
    ).resolves.toMatchObject({ checked: 1, queued: 1 });
    const repository = await db.query.repositories.findFirst({
      where: eq(repositories.id, repositoryId(0)),
    });
    expect(repository?.syncMaintenanceDueAt).toBeNull();
    // Forced intake ran inside maintenance and the pass did not list again.
    expect(mocks.startPullRequestSync).toHaveBeenCalledOnce();
  });
});

describe("intake of a pull request that keeps moving", () => {
  /** Runs a forced intake pass over the fixture repository. */
  function forcedIntake() {
    return reconcileRepositoryIntake(db, {
      workspaceId: fixture.workspaceId,
      repositoryId: repositoryId(0),
      force: true,
      retryFailed: false,
    });
  }

  it("waits and continues the chain after an automatic run that just ended", async () => {
    await insertMovedPullRequest("completed", {
      completedAt: new Date(Date.now() - 10_000),
      followUpCount: 2,
    });
    await forcedIntake();
    expect(mocks.startPullRequestSync).toHaveBeenCalledWith(
      db,
      expect.objectContaining({ defer: true, followUpCount: 3 }),
    );
  });

  it("starts at once after a run long ago or one a reviewer asked for", async () => {
    await insertMovedPullRequest("completed", {
      completedAt: new Date(Date.now() - 10_000),
      reviewerRequestedAt: new Date(Date.now() - 60_000),
    });
    await forcedIntake();
    expect(mocks.startPullRequestSync).toHaveBeenCalledWith(
      db,
      expect.not.objectContaining({ defer: true }),
    );
  });

  it("leaves a follow-up the last run still owes to the pending follow-ups", async () => {
    await insertMovedPullRequest("completed", {
      followUpRequestedAt: new Date(Date.now() - 10_000),
    });
    await forcedIntake();
    expect(mocks.startPullRequestSync).not.toHaveBeenCalled();
  });
});

describe("checking a repository by hand", () => {
  /** Runs intake the way the repository settings' Check now does. */
  function checkNow() {
    return reconcileRepositoryIntake(db, {
      workspaceId: fixture.workspaceId,
      repositoryId: repositoryId(0),
      force: true,
      checkNow: true,
    });
  }

  it("starts a pull request at once after an automatic run that just ended", async () => {
    await insertMovedPullRequest("completed", {
      completedAt: new Date(Date.now() - 10_000),
      followUpCount: 2,
    });
    await checkNow();
    expect(mocks.startPullRequestSync).toHaveBeenCalledOnce();
    expect(mocks.startPullRequestSync).toHaveBeenCalledWith(
      db,
      expect.not.objectContaining({ defer: true }),
    );
  });

  it("starts a run waiting for the pull request to settle at once", async () => {
    await insertMovedPullRequest("completed");
    // State refresh already tracks the head the waiting run will read.
    await db
      .update(pullRequests)
      .set({ headSha: "c".repeat(40) })
      .where(eq(pullRequests.repositoryId, repositoryId(0)));
    await db.insert(syncRuns).values({
      workspaceId: fixture.workspaceId,
      repositoryId: repositoryId(0),
      pullRequestNumber: 5,
      deferredUntil: new Date(Date.now() + 60_000),
    });
    await reconcileRepositoryIntake(db, {
      workspaceId: fixture.workspaceId,
      repositoryId: repositoryId(0),
      force: true,
      retryFailed: false,
    });
    expect(mocks.startPullRequestSync).not.toHaveBeenCalled();
    await checkNow();
    expect(mocks.startPullRequestSync).toHaveBeenCalledOnce();
    expect(mocks.startPullRequestSync.mock.calls[0]?.[1]).toMatchObject({
      pullRequestNumber: 5,
    });
    expect(mocks.startPullRequestSync.mock.calls[0]?.[1]).not.toHaveProperty(
      "defer",
    );
  });

  it("opens a follow-up the last run owes even for a head already tracked", async () => {
    await insertMovedPullRequest("completed", {
      followUpRequestedAt: new Date(Date.now() - 10_000),
    });
    await db
      .update(pullRequests)
      .set({ headSha: "c".repeat(40) })
      .where(eq(pullRequests.repositoryId, repositoryId(0)));
    const latest = await db.query.syncRuns.findFirst({
      where: eq(syncRuns.repositoryId, repositoryId(0)),
    });
    await checkNow();
    expect(mocks.startPullRequestSyncFollowUp).toHaveBeenCalledWith(
      db,
      latest?.id,
      { immediate: true },
    );
  });

  it("opens a follow-up the last run owes at once", async () => {
    await insertMovedPullRequest("completed", {
      followUpRequestedAt: new Date(Date.now() - 10_000),
    });
    const latest = await db.query.syncRuns.findFirst({
      where: eq(syncRuns.repositoryId, repositoryId(0)),
    });
    await checkNow();
    expect(mocks.startPullRequestSyncFollowUp).toHaveBeenCalledWith(
      db,
      latest?.id,
      { immediate: true },
    );
    expect(mocks.startPullRequestSync).toHaveBeenCalledWith(
      db,
      expect.not.objectContaining({ defer: true }),
    );
  });
});
