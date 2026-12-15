import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  startPullRequestSync: vi.fn(async () => ({})),
  cancelWaitingPullRequestSyncs: vi.fn(async () => 0),
}));

vi.mock("~/server/workflows/service", () => ({
  cancelWaitingPullRequestSyncs: mocks.cancelWaitingPullRequestSyncs,
  startPullRequestSync: mocks.startPullRequestSync,
}));

import { pullRequests, type repositories } from "@/drizzle/schema";
import type { db as database } from "~/server/db";
import type { ConnectionAccess } from "./credentials";
import {
  applyTerminalPullRequestState,
  refreshRepositoryPullRequestStates,
} from "./pull-request-state";
import type { PullRequestSummary } from "./types";

type Database = typeof database;
type TrackedPullRequest = typeof pullRequests.$inferSelect;

/** Builds a database whose throttle claim rejects the pass. */
function createThrottledDb() {
  const update = {
    set: () => update,
    where: () => update,
    returning: async () => [],
  };
  return { update: () => update } as unknown as Database;
}

/** Builds connection access that fails if the pass reaches the provider. */
function createUnusedAccess() {
  const connection = vi.fn(async () => {
    throw new Error("connection read");
  });
  const access = {
    connection,
    provider: async () => {
      throw new Error("provider resolved");
    },
  } as unknown as ConnectionAccess;
  return { access, connection };
}

/** Builds a database that claims the pass and records every write it issues. */
function createClaimedDb(tracked: TrackedPullRequest[]) {
  const writes: { table: unknown; values: Record<string, unknown> }[] = [];
  const db = {
    update(table: unknown) {
      let values: Record<string, unknown> = {};
      const builder = {
        set(next: Record<string, unknown>) {
          values = next;
          return builder;
        },
        where() {
          writes.push({ table, values });
          return Object.assign(Promise.resolve(), {
            returning: async () => [{ id: "repository-1" }],
          });
        },
      };
      return builder;
    },
    query: { pullRequests: { findMany: async () => tracked } },
  } as unknown as Database;
  return { db, writes };
}

/** Builds connection access serving a fixed open pull-request listing. */
function createListingAccess(open: PullRequestSummary[]) {
  return {
    connection: async () => ({ provider: "github" }),
    provider: async () => ({
      listOpenPullRequests: async () => open,
      getPullRequest: async () => {
        throw new Error("unexpected detail fetch");
      },
    }),
  } as unknown as ConnectionAccess;
}

/** Builds connection access that records the detail fetches it serves. */
function createDetailAccess(
  open: PullRequestSummary[],
  details: Map<number, PullRequestSummary>,
  failures: Map<number, Error> = new Map(),
) {
  const getPullRequest = vi.fn(
    async (_externalId: string, pullRequestNumber: number) => {
      const failure = failures.get(pullRequestNumber);
      if (failure) throw failure;
      const detail = details.get(pullRequestNumber);
      if (!detail) throw new Error("unexpected detail fetch");
      return detail;
    },
  );
  const access = {
    connection: async () => ({ provider: "github" }),
    provider: async () => ({
      listOpenPullRequests: async () => open,
      getPullRequest,
    }),
  } as unknown as ConnectionAccess;
  return { access, getPullRequest };
}

const repository = {
  id: "repository-1",
  workspaceId: "workspace-1",
  connectionId: "connection-1",
  externalId: "octo/repo",
  reviewIntakeMode: "manual",
  intakeOwnerId: null,
} as typeof repositories.$inferSelect;

describe("terminal pull-request state", () => {
  it("updates tracked rows directly without starting synchronization", async () => {
    const writes: Record<string, unknown>[] = [];
    const update = {
      set(values: Record<string, unknown>) {
        writes.push(values);
        return update;
      },
      where() {
        return update;
      },
      returning: async () => [{ id: "pull-request-1" }],
    };
    const db = { update: () => update } as unknown as Database;

    const changed = await applyTerminalPullRequestState(db, {
      repositoryIds: [repository.id],
      pullRequestNumber: 10,
      state: "merged",
    });

    expect(changed).toBe(1);
    expect(writes).toEqual([
      expect.objectContaining({
        state: "merged",
        lastSyncedAt: expect.any(Date),
      }),
    ]);
    expect(mocks.startPullRequestSync).not.toHaveBeenCalled();
  });

  it("leaves the pull request open when its waiting runs cannot be cancelled", async () => {
    const update = vi.fn();
    const db = { update } as unknown as Database;
    const failure = new Error("database unavailable");
    mocks.cancelWaitingPullRequestSyncs.mockRejectedValueOnce(failure);

    await expect(
      applyTerminalPullRequestState(db, {
        repositoryIds: [repository.id],
        pullRequestNumber: 10,
        state: "merged",
      }),
    ).rejects.toBe(failure);
    expect(update).not.toHaveBeenCalled();
  });
});

/** Builds a tracked row that agrees with the remote summary below. */
function createTracked(
  overrides: Partial<TrackedPullRequest> = {},
): TrackedPullRequest {
  return {
    id: "pull-request-1",
    repositoryId: repository.id,
    externalId: "10",
    number: 10,
    title: "Add the reader",
    description: "Body",
    authorLogin: "octocat",
    authorAvatarUrl: "https://example.test/avatar.png",
    authorExternalId: null,
    reviewerExternalIds: [],
    assigneeExternalIds: [],
    sourceBranch: "feature",
    targetBranch: "main",
    headSha: "aaa",
    baseSha: "bbb",
    state: "open",
    webUrl: "https://example.test/pull/10",
    additions: 12,
    deletions: 3,
    changedFiles: 2,
    labels: [],
    lastSyncedAt: new Date("2026-08-01T00:00:00Z"),
    createdAt: new Date("2026-08-01T00:00:00Z"),
    updatedAt: new Date("2026-08-01T00:00:00Z"),
    ...overrides,
  } as TrackedPullRequest;
}

/** Builds the remote summary matching the tracked row above. */
function createSummary(
  overrides: Partial<PullRequestSummary> = {},
): PullRequestSummary {
  return {
    externalId: "10",
    number: 10,
    title: "Add the reader",
    description: "Body",
    authorLogin: "octocat",
    authorAvatarUrl: "https://example.test/avatar.png",
    sourceBranch: "feature",
    targetBranch: "main",
    headSha: "aaa",
    baseSha: "bbb",
    state: "open",
    webUrl: "https://example.test/pull/10",
    additions: 0,
    deletions: 0,
    changedFiles: 0,
    labels: [],
    ...overrides,
  };
}

describe("repository pull-request state refresh", () => {
  beforeEach(() => {
    mocks.startPullRequestSync.mockClear();
  });

  it("skips the connection read when the throttle claim fails", async () => {
    const { access, connection } = createUnusedAccess();

    const result = await refreshRepositoryPullRequestStates(
      createThrottledDb(),
      {
        id: "repository-1",
        workspaceId: "workspace-1",
        connectionId: "connection-1",
      } as typeof repositories.$inferSelect,
      access,
    );

    expect(result).toEqual({ checked: false, changed: 0, queued: 0 });
    expect(connection).not.toHaveBeenCalled();
  });

  it("writes nothing for tracked rows the provider still agrees with", async () => {
    const { db, writes } = createClaimedDb([createTracked()]);

    const result = await refreshRepositoryPullRequestStates(
      db,
      repository,
      createListingAccess([createSummary()]),
    );

    expect(result).toEqual({ checked: true, changed: 0, queued: 0 });
    expect(writes.filter((write) => write.table === pullRequests)).toEqual([]);
    expect(mocks.startPullRequestSync).not.toHaveBeenCalled();
  });

  it("writes and resyncs only the pull requests whose revision moved", async () => {
    const { db, writes } = createClaimedDb([
      createTracked(),
      createTracked({
        id: "pull-request-2",
        externalId: "11",
        number: 11,
        headSha: "ccc",
      }),
    ]);

    const result = await refreshRepositoryPullRequestStates(
      db,
      repository,
      createListingAccess([
        createSummary(),
        createSummary({ externalId: "11", number: 11, headSha: "ddd" }),
      ]),
    );

    expect(result).toEqual({ checked: true, changed: 1, queued: 1 });
    const pullRequestWrites = writes.filter(
      (write) => write.table === pullRequests,
    );
    expect(pullRequestWrites).toHaveLength(1);
    expect(pullRequestWrites[0]?.values).toMatchObject({ headSha: "ddd" });
    expect(pullRequestWrites[0]?.values.lastSyncedAt).toBeInstanceOf(Date);
    expect(mocks.startPullRequestSync).toHaveBeenCalledTimes(1);
    expect(mocks.startPullRequestSync).toHaveBeenCalledWith(
      db,
      expect.objectContaining({ pullRequestNumber: 11 }),
    );
  });

  it("writes provider labels when they change without a revision move", async () => {
    const { db, writes } = createClaimedDb([createTracked()]);

    await refreshRepositoryPullRequestStates(
      db,
      repository,
      createListingAccess([
        createSummary({
          labels: [{ name: "size:L", color: "d93f0b" }],
        }),
      ]),
    );

    const [write] = writes.filter((entry) => entry.table === pullRequests);
    expect(write?.values).toMatchObject({
      labels: [{ name: "size:L", color: "d93f0b" }],
      headSha: "aaa",
    });
    expect(mocks.startPullRequestSync).not.toHaveBeenCalled();
  });

  it("keeps the stored diff counts for pull requests seen only in the listing", async () => {
    const { db, writes } = createClaimedDb([
      createTracked({ title: "Old title" }),
    ]);

    await refreshRepositoryPullRequestStates(
      db,
      repository,
      createListingAccess([createSummary()]),
    );

    const [write] = writes.filter((entry) => entry.table === pullRequests);
    expect(write?.values).toMatchObject({
      title: "Add the reader",
      additions: 12,
      deletions: 3,
      changedFiles: 2,
    });
  });

  it("fetches the detail of a pull request that left the open listing", async () => {
    const { db, writes } = createClaimedDb([createTracked()]);
    const { access, getPullRequest } = createDetailAccess(
      [],
      new Map([
        [
          10,
          createSummary({
            state: "merged",
            additions: 40,
            deletions: 5,
            changedFiles: 4,
          }),
        ],
      ]),
    );

    const result = await refreshRepositoryPullRequestStates(
      db,
      repository,
      access,
    );

    expect(getPullRequest).toHaveBeenCalledTimes(1);
    expect(getPullRequest).toHaveBeenCalledWith(repository.externalId, 10);
    const [write] = writes.filter((entry) => entry.table === pullRequests);
    expect(write?.values).toMatchObject({
      state: "merged",
      additions: 40,
      deletions: 5,
      changedFiles: 4,
    });
    expect(result).toEqual({ checked: true, changed: 1, queued: 0 });
    expect(mocks.startPullRequestSync).not.toHaveBeenCalled();
  });

  it("never asks the provider for a synthetic repository-monitor row", async () => {
    const { db, writes } = createClaimedDb([
      createTracked({
        id: "monitor-pull-request",
        externalId: "monitor",
        number: 0,
      }),
      createTracked(),
    ]);
    const { access, getPullRequest } = createDetailAccess(
      [],
      new Map([[10, createSummary({ state: "merged" })]]),
    );

    await refreshRepositoryPullRequestStates(db, repository, access);

    expect(getPullRequest).toHaveBeenCalledTimes(1);
    expect(getPullRequest).toHaveBeenCalledWith(repository.externalId, 10);
    expect(writes.filter((entry) => entry.table === pullRequests)).toEqual([
      expect.objectContaining({
        values: expect.objectContaining({ state: "merged" }),
      }),
    ]);
  });

  it("saves no ended state when its waiting runs cannot be cancelled", async () => {
    const { db, writes } = createClaimedDb([createTracked()]);
    const { access } = createDetailAccess(
      [],
      new Map([[10, createSummary({ state: "merged" })]]),
    );
    const failure = new Error("database unavailable");
    mocks.cancelWaitingPullRequestSyncs.mockRejectedValueOnce(failure);

    await expect(
      refreshRepositoryPullRequestStates(db, repository, access),
    ).rejects.toBe(failure);
    expect(writes.filter((entry) => entry.table === pullRequests)).toEqual([]);
  });

  it("persists successful detail refreshes before reporting another PR failure", async () => {
    const { db, writes } = createClaimedDb([
      createTracked(),
      createTracked({ id: "pull-request-2", externalId: "11", number: 11 }),
    ]);
    const missing = new Error("pull request 11 was not found");
    const { access, getPullRequest } = createDetailAccess(
      [],
      new Map([[10, createSummary({ state: "merged" })]]),
      new Map([[11, missing]]),
    );

    await expect(
      refreshRepositoryPullRequestStates(db, repository, access),
    ).rejects.toBe(missing);

    expect(getPullRequest).toHaveBeenCalledTimes(2);
    expect(writes.filter((entry) => entry.table === pullRequests)).toEqual([
      expect.objectContaining({
        values: expect.objectContaining({ state: "merged" }),
      }),
    ]);
  });
});
