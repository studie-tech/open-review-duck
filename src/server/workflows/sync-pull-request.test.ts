import { beforeEach, describe, expect, it, vi } from "vitest";
import { syncRuns, workflowRuns } from "@/drizzle/schema";

const mocks = vi.hoisted(() => ({
  sync: vi.fn(),
  cleanup: vi.fn(),
  update: vi.fn(),
  requestVersion: 1,
  status: "running",
  completed: vi.fn().mockReturnValue([{}]),
  settle: vi.fn(),
  startAutomaticReview: vi.fn(),
  Ended: class PullRequestEndedError extends Error {},
}));
vi.mock("workflow", () => ({
  /** Supplies workflow identity without starting the durable runtime. */
  getWorkflowMetadata: () => ({ workflowRunId: "provider-run" }),
}));
vi.mock("~/server/db", () => ({
  db: {
    query: {
      syncRuns: {
        /** Answers the run as the durable steps last left it. */
        findFirst: async () => ({
          id: "sync",
          requestVersion: mocks.requestVersion,
          status: mocks.status,
          resultSnapshotId: "snapshot",
          snapshotCreated: true,
          repositoryId: "repo",
          workspaceId: "workspace",
          pullRequestNumber: 42,
        }),
      },
      syncQueueRequests: { findMany: async () => [] },
    },
    /** Captures durable status writes in execution order. */
    update: (table: unknown) => ({
      set: (values: unknown) => ({
        where: () => {
          mocks.update(table, values);
          return { returning: async () => mocks.completed() };
        },
      }),
    }),
  },
}));
vi.mock("./run-link", () => ({
  ensureWorkflowRunLink: async () => ({ id: "workflow" }),
}));
vi.mock("~/server/sync/service", () => ({
  syncPullRequest: mocks.sync,
  PullRequestEndedError: mocks.Ended,
}));
vi.mock("~/server/review/automatic-review", () => ({
  startAutomaticReview: mocks.startAutomaticReview,
}));
vi.mock("~/server/review/queue", () => ({ assignPullRequestToQueue: vi.fn() }));
vi.mock("~/server/review/shared-queue", () => ({ queueForTeam: vi.fn() }));
vi.mock("./sync-settlement", () => ({
  settleEndedPullRequestSync: mocks.settle,
}));

import { syncPullRequestWorkflow } from "./sync-pull-request";

beforeEach(() => {
  vi.clearAllMocks();
  mocks.requestVersion = 1;
  mocks.status = "running";
  mocks.completed.mockReturnValue([{}]);
  mocks.settle.mockResolvedValue(undefined);
  mocks.sync.mockResolvedValue({
    pullRequest: { id: "pr", headSha: "head" },
    snapshot: { id: "snapshot" },
    snapshotCreated: true,
    unitCount: 12,
  });
});

describe("synchronization readiness", () => {
  it("makes the revision available before waiting for retention maintenance", async () => {
    mocks.settle.mockImplementation(async () => {
      expect(mocks.update).toHaveBeenCalledWith(
        syncRuns,
        expect.objectContaining({ status: "completed" }),
      );
      expect(mocks.update).toHaveBeenCalledWith(
        workflowRuns,
        expect.objectContaining({ status: "completed" }),
      );
    });
    await expect(syncPullRequestWorkflow("sync")).resolves.toMatchObject({
      snapshotId: "snapshot",
      unitCount: 12,
    });
    expect(mocks.sync).toHaveBeenCalledWith(
      expect.anything(),
      "repo",
      42,
      expect.objectContaining({ deferRetention: true }),
    );
    expect(mocks.settle).toHaveBeenCalledWith(expect.anything(), "sync", {
      maintain: "now",
    });
  });

  it("does not announce readiness when source synchronization fails", async () => {
    mocks.sync.mockRejectedValue(new Error("Download failed"));
    await expect(syncPullRequestWorkflow("sync")).rejects.toThrow(
      "Download failed",
    );
    // The failed run still settles: its follow-up and maintenance are owed.
    expect(mocks.settle).toHaveBeenCalledOnce();
    expect(mocks.update).not.toHaveBeenCalledWith(
      syncRuns,
      expect.objectContaining({ status: "completed" }),
    );
  });
});

describe("automatic reviews", () => {
  it("offers the published revision for review before maintenance", async () => {
    await syncPullRequestWorkflow("sync");
    expect(mocks.startAutomaticReview).toHaveBeenCalledExactlyOnceWith(
      expect.anything(),
      expect.objectContaining({ repositoryId: "repo", pullRequestNumber: 42 }),
    );
    expect(mocks.startAutomaticReview).toHaveBeenCalledBefore(mocks.settle);
  });

  it("keeps the synchronization successful when a review cannot start", async () => {
    mocks.startAutomaticReview.mockRejectedValueOnce(new Error("Unreachable"));
    await expect(syncPullRequestWorkflow("sync")).resolves.toMatchObject({
      snapshotId: "snapshot",
    });
    expect(mocks.settle).toHaveBeenCalledOnce();
  });

  it("starts no review when the source could not be synchronized", async () => {
    mocks.sync.mockRejectedValue(new Error("Download failed"));
    await expect(syncPullRequestWorkflow("sync")).rejects.toThrow();
    expect(mocks.startAutomaticReview).not.toHaveBeenCalled();
  });
});

describe("synchronization ownership", () => {
  it("drains requests arriving during source preparation in the same run", async () => {
    mocks.sync.mockImplementationOnce(async () => {
      mocks.requestVersion = 2;
      return {
        pullRequest: { id: "pr", headSha: "head" },
        snapshot: { id: "older" },
        snapshotCreated: true,
        unitCount: 1,
      };
    });
    await expect(syncPullRequestWorkflow("sync")).resolves.toMatchObject({
      snapshotId: "snapshot",
    });
    expect(mocks.sync).toHaveBeenCalledTimes(2);
    expect(mocks.update).toHaveBeenCalledWith(
      syncRuns,
      expect.objectContaining({ resultSnapshotId: "snapshot" }),
    );
  });

  it("does not replay publication after a completed step is reentered", async () => {
    mocks.status = "completed";
    await expect(syncPullRequestWorkflow("sync")).resolves.toMatchObject({
      snapshotId: "snapshot",
    });
    expect(mocks.sync).not.toHaveBeenCalled();
  });

  it("keeps a published sync completed when later maintenance fails", async () => {
    mocks.settle.mockRejectedValue(new Error("Maintenance unavailable"));
    await expect(syncPullRequestWorkflow("sync")).rejects.toThrow(
      "Maintenance unavailable",
    );
    // Failure recording is fenced to queued/running rows in the real DB.
    expect(mocks.sync).toHaveBeenCalledOnce();
    expect(mocks.update).toHaveBeenCalledWith(
      syncRuns,
      expect.objectContaining({ resultSnapshotId: "snapshot" }),
    );
  });
});

describe("coalesced follow-ups", () => {
  it("asks for one follow-up instead of reanalyzing a head that moved during analysis", async () => {
    mocks.sync.mockImplementationOnce(
      async (
        _db: unknown,
        _repositoryId: string,
        _number: number,
        options: { onNewerRevision: () => Promise<void> },
      ) => {
        await options.onNewerRevision();
        return {
          pullRequest: { id: "pr", headSha: "head" },
          snapshot: { id: "snapshot" },
          snapshotCreated: true,
          unitCount: 12,
        };
      },
    );
    await expect(syncPullRequestWorkflow("sync")).resolves.toMatchObject({
      snapshotId: "snapshot",
    });
    expect(mocks.sync).toHaveBeenCalledOnce();
    expect(mocks.update).toHaveBeenCalledWith(
      syncRuns,
      expect.objectContaining({
        followUpRequestedAt: expect.anything(),
        requestVersion: expect.anything(),
      }),
    );
    expect(mocks.update).toHaveBeenCalledWith(
      syncRuns,
      expect.objectContaining({ status: "completed" }),
    );
    expect(mocks.settle).toHaveBeenCalledWith(expect.anything(), "sync", {
      maintain: "now",
    });
  });

  it("surfaces a failed follow-up start so its durable step is retried", async () => {
    mocks.settle.mockRejectedValueOnce(new Error("Follow-up start failed"));
    await expect(syncPullRequestWorkflow("sync")).rejects.toThrow(
      "Follow-up start failed",
    );
  });

  it("completes a pull request that ended before analysis without a snapshot", async () => {
    mocks.sync.mockRejectedValueOnce(new mocks.Ended("merged"));
    await expect(syncPullRequestWorkflow("sync")).resolves.toMatchObject({
      snapshotCreated: false,
      snapshotId: null,
    });
    expect(mocks.update).toHaveBeenCalledWith(
      syncRuns,
      expect.objectContaining({ status: "completed", snapshotCreated: false }),
    );
    expect(mocks.settle).toHaveBeenCalledWith(expect.anything(), "sync", {
      maintain: "now",
    });
  });
});
