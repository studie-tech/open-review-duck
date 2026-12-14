import { beforeEach, describe, expect, it, vi } from "vitest";
import { repositoryBranchSyncRuns, workflowRuns } from "@/drizzle/schema";
import { REPOSITORY_SYNC_PROGRESS } from "~/lib/repository-sync-progress";

const mocks = vi.hoisted(() => ({
  sync: vi.fn(),
  prune: vi.fn(),
  update: vi.fn(),
  run: {
    id: "sync",
    monitorId: "monitor",
    force: true,
    status: "running",
    createdAt: new Date("2026-12-14T05:41:26Z"),
  },
}));

vi.mock("workflow", () => ({
  /** Supplies workflow identity without starting the durable runtime. */
  getWorkflowMetadata: () => ({ workflowRunId: "provider-run" }),
  FatalError: class FatalError extends Error {},
}));
vi.mock("workflow/runtime", () => ({
  getWorld: async () => ({ getRuntimeDeadline: async () => undefined }),
}));
vi.mock("~/server/db", () => ({
  db: {
    query: {
      repositoryBranchSyncRuns: { findFirst: async () => ({ ...mocks.run }) },
    },
    /** Captures durable status writes in execution order. */
    update: (table: unknown) => ({
      set: (values: unknown) => ({
        where: () => {
          mocks.update(table, values);
          return Object.assign(Promise.resolve(), {
            returning: async () => [{ monitorId: mocks.run.monitorId }],
          });
        },
      }),
    }),
  },
}));
vi.mock("./run-link", () => ({
  ensureWorkflowRunLink: async () => ({ id: "workflow" }),
}));
vi.mock("~/server/repo-reviews/sync", async () => {
  const { REPOSITORY_SYNC_PROGRESS } = await import(
    "~/lib/repository-sync-progress"
  );
  return {
    REPOSITORY_SYNC_PROGRESS,
    RepositorySyncTimeBudgetError: class extends Error {
      /** Mirrors whether the stage could fit in any run. */
      constructor(readonly exceedsRun: boolean) {
        super("too large");
      }
    },
    syncRepositoryBranch: mocks.sync,
    pruneRepositoryBranchSnapshots: mocks.prune,
  };
});

import { repositoryBranchSyncWorkflow } from "./repository-branch-sync";

/** Lists the values written to one table, in order. */
function writes(table: unknown) {
  return mocks.update.mock.calls
    .filter(([written]) => written === table)
    .map(([, values]) => values as Record<string, unknown>);
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.run.status = "running";
  mocks.sync.mockResolvedValue({
    pullRequestId: "pull-request",
    snapshotId: "snapshot",
    snapshotCreated: true,
    unitCount: 47_668,
    headSha: "head",
  });
  mocks.prune.mockResolvedValue(0);
});

describe("repository branch sync workflow", () => {
  it("publishes, then removes expired snapshots before it reports completion", async () => {
    mocks.prune.mockImplementation(async () => {
      expect(writes(repositoryBranchSyncRuns).at(-1)).toEqual({
        progress: REPOSITORY_SYNC_PROGRESS.finishing,
      });
      return 2;
    });

    const result = await repositoryBranchSyncWorkflow("sync", "token");

    expect(mocks.sync).toHaveBeenCalledWith(
      expect.anything(),
      "monitor",
      expect.objectContaining({
        force: true,
        publishedSince: mocks.run.createdAt,
      }),
    );
    expect(mocks.prune).toHaveBeenCalledWith(
      expect.anything(),
      "monitor",
      expect.any(Number),
    );
    const pruneDeadline = mocks.prune.mock.calls[0]?.[2] as number;
    expect(pruneDeadline - Date.now()).toBeLessThanOrEqual(5 * 60_000);
    expect(writes(repositoryBranchSyncRuns).at(-1)).toMatchObject({
      status: "completed",
      progress: REPOSITORY_SYNC_PROGRESS.completed,
    });
    expect(writes(workflowRuns).at(-1)).toMatchObject({ status: "completed" });
    expect(result).toEqual({
      pullRequestId: "pull-request",
      snapshotId: "snapshot",
      snapshotCreated: true,
      unitCount: 47_668,
      headSha: "head",
      syncId: "sync",
    });
  });

  it("leaves a run another attempt already completed as it is", async () => {
    mocks.run.status = "completed";

    await repositoryBranchSyncWorkflow("sync", "token");

    expect(mocks.prune).not.toHaveBeenCalled();
    expect(
      writes(repositoryBranchSyncRuns).filter(
        (values) => values.status === "completed",
      ),
    ).toHaveLength(0);
  });

  it("records the failure of a capture that cannot fit in any run", async () => {
    const { RepositorySyncTimeBudgetError } = await import(
      "~/server/repo-reviews/sync"
    );
    mocks.sync.mockRejectedValue(
      new (
        RepositorySyncTimeBudgetError as unknown as new (
          exceedsRun: boolean,
        ) => Error
      )(true),
    );

    await expect(repositoryBranchSyncWorkflow("sync", "token")).rejects.toThrow(
      "too large",
    );

    expect(mocks.prune).not.toHaveBeenCalled();
    expect(writes(repositoryBranchSyncRuns)).toContainEqual(
      expect.objectContaining({ status: "failed", error: "too large" }),
    );
  });
});
