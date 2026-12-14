import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  repositoryBranchMonitors,
  repositoryBranchSyncRuns,
  workflowRuns,
} from "@/drizzle/schema";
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
    progress: 0,
    createdAt: new Date("2026-12-14T05:41:26Z"),
  },
  mirror: { status: "running" },
}));

vi.mock("workflow", () => ({
  /** Supplies workflow identity without starting the durable runtime. */
  getWorkflowMetadata: () => ({ workflowRunId: "provider-run" }),
  FatalError: class FatalError extends Error {},
}));
vi.mock("workflow/runtime", () => ({
  getWorld: async () => ({ getRuntimeDeadline: async () => undefined }),
}));
vi.mock("~/server/db", async () => {
  const { PgDialect } = await import("drizzle-orm/pg-core");
  const schema = await import("@/drizzle/schema");
  const dialect = new PgDialect();
  const records = new Map<unknown, { status: string }>([
    [schema.repositoryBranchSyncRuns, mocks.run],
    [schema.workflowRuns, mocks.mirror],
  ]);
  /** Lists the statuses a status-guarded write accepts; undefined when unguarded. */
  function acceptedStatuses(condition: unknown) {
    const query = dialect.sqlToQuery(
      condition as Parameters<typeof dialect.sqlToQuery>[0],
    );
    return query.sql.includes('"status" in') ? query.params : undefined;
  }
  const database = {
    query: {
      repositoryBranchSyncRuns: { findFirst: async () => ({ ...mocks.run }) },
    },
    /** Applies status writes that their guard admits, recording them in order. */
    update: (table: unknown) => ({
      set: (values: Record<string, unknown>) => ({
        where: (condition: unknown) => {
          const record = records.get(table);
          const accepted = acceptedStatuses(condition);
          const applies =
            !record || !accepted || accepted.includes(record.status);
          if (applies) {
            mocks.update(table, values);
            if (record) Object.assign(record, values);
          }
          return Object.assign(Promise.resolve(), {
            returning: async () =>
              applies
                ? [{ id: mocks.run.id, monitorId: mocks.run.monitorId }]
                : [],
          });
        },
      }),
    }),
    /** Restores the recorded state when the transaction body fails. */
    transaction: async (write: (tx: unknown) => Promise<unknown>) => {
      const before = { run: { ...mocks.run }, mirror: { ...mocks.mirror } };
      try {
        return await write(database);
      } catch (cause) {
        Object.assign(mocks.run, before.run);
        Object.assign(mocks.mirror, before.mirror);
        throw cause;
      }
    },
  };
  return { db: database };
});
vi.mock("./run-link", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./run-link")>()),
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
  vi.resetAllMocks();
  Object.assign(mocks.run, { status: "running", progress: 0 });
  mocks.mirror.status = "running";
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

  it("leaves a run another attempt completed during capture as it is", async () => {
    mocks.sync.mockImplementation(async () => {
      mocks.run.status = "completed";
      mocks.mirror.status = "completed";
      return { pullRequestId: "pull-request", snapshotId: "snapshot" };
    });

    await repositoryBranchSyncWorkflow("sync", "token");

    expect(writes(repositoryBranchSyncRuns)[0]).toMatchObject({
      status: "running",
    });
    expect(mocks.prune).not.toHaveBeenCalled();
    expect(
      writes(repositoryBranchSyncRuns).filter(
        (values) => values.status === "completed",
      ),
    ).toHaveLength(0);
  });

  it("keeps the outcome another attempt recorded when this capture fails late", async () => {
    mocks.sync.mockImplementation(async (_db, _monitorId, { onProgress }) => {
      Object.assign(mocks.run, {
        status: "completed",
        progress: REPOSITORY_SYNC_PROGRESS.completed,
      });
      mocks.mirror.status = "completed";
      await onProgress(REPOSITORY_SYNC_PROGRESS.fetching);
      throw new Error("lost the race");
    });

    await expect(repositoryBranchSyncWorkflow("sync", "token")).rejects.toThrow(
      "lost the race",
    );

    expect(mocks.run).toMatchObject({
      status: "completed",
      progress: REPOSITORY_SYNC_PROGRESS.completed,
    });
    expect(mocks.mirror.status).toBe("completed");
    expect(writes(repositoryBranchMonitors)).toHaveLength(0);
  });

  it("completes neither record when the workflow mirror cannot be completed", async () => {
    mocks.update.mockImplementation((table, values) => {
      if (table === workflowRuns && values.status === "completed") {
        throw new Error("connection lost");
      }
    });

    await expect(repositoryBranchSyncWorkflow("sync", "token")).rejects.toThrow(
      "connection lost",
    );

    expect(mocks.run.status).toBe("failed");
    expect(mocks.mirror.status).toBe("failed");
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
