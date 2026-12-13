import type { SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  createAiJob: vi.fn(),
  scheduleAiJob: vi.fn(),
  enforceRateLimit: vi.fn(async () => undefined),
  ensurePersonalWorkspace: vi.fn(async () => ({ id: "workspace-1" })),
  startRepositoryBranchSync: vi.fn(),
}));

vi.mock("~/server/ai/service", async (importOriginal) => ({
  ...(await importOriginal<typeof import("~/server/ai/service")>()),
  createAiJob: mocks.createAiJob,
  scheduleAiJob: mocks.scheduleAiJob,
}));
vi.mock("~/server/security/rate-limit", () => ({
  enforceRateLimit: mocks.enforceRateLimit,
}));
vi.mock("~/server/workflows/service", () => ({
  startRepositoryBranchSync: mocks.startRepositoryBranchSync,
}));
vi.mock("~/server/workspaces/service", () => ({
  ensurePersonalWorkspace: mocks.ensurePersonalWorkspace,
}));

import { DEEP_REVIEW_UNENTITLED_MESSAGE } from "~/server/ai/service";
import { createCallerFactory } from "~/server/api/trpc";
import type { db as database } from "~/server/db";
import { repoReviewsRouter } from "./repo-reviews";

const createCaller = createCallerFactory(repoReviewsRouter);
const dialect = new PgDialect();
const monitorId = "3f1d1f9c-6b0b-4a2f-8a1c-9d5e2b7c4a10";
const pullRequestId = "8c2b6f41-2a55-4f0e-9f7d-1b3c5a6e7d80";
const jobId = "7a4c3e21-9d8b-4f60-a2c1-5e7b9d3f6a40";

type Database = typeof database;

/** Builds the monitor + snapshot reads `startRun` needs before creating a job. */
function createFakeDb() {
  const chain = {
    from: () => chain,
    innerJoin: () => chain,
    where: () => chain,
    limit: async () => [
      {
        monitor: { pullRequestId },
        repository: {},
        connection: {},
      },
    ],
  };
  return {
    select: () => chain,
    query: {
      reviewSnapshots: {
        findFirst: async () => ({ id: "snapshot-1", version: 1 }),
      },
    },
  } as unknown as Database;
}

/** Builds a caller whose Clerk `has` matches one entitlement feature. */
function caller(features: readonly string[], db = createFakeDb()) {
  return createCaller({
    db,
    auth: {
      userId: "reviewer-1",
      has: ({ feature }: { feature: string }) => features.includes(feature),
    },
    headers: new Headers(),
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.createAiJob.mockResolvedValue({ id: "job-1" });
  mocks.scheduleAiJob.mockResolvedValue({ workflowRunId: "run-1" });
  mocks.ensurePersonalWorkspace.mockResolvedValue({ id: "workspace-1" });
});

describe("repoReviews.startRun entitlement", () => {
  it("treats Ultra as a paid plan even without paid_ai_models", async () => {
    await caller(["managed_ai_ultra"]).startRun({
      monitorId,
      purpose: "code",
    });
    expect(mocks.createAiJob).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        subscribed: true,
        planTier: "ultra",
        reviewPurpose: "code",
      }),
    );
  });

  it("treats Scale as a paid plan even without paid_ai_models", async () => {
    await caller(["managed_ai_scale"]).startRun({
      monitorId,
      purpose: "code",
    });
    expect(mocks.createAiJob).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        subscribed: true,
        planTier: "scale",
      }),
    );
  });

  it("still treats Pro as a paid plan", async () => {
    await caller(["paid_ai_models"]).startRun({
      monitorId,
      purpose: "code",
    });
    expect(mocks.createAiJob).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        subscribed: true,
        planTier: "pro",
      }),
    );
  });

  it("refuses an unsubscribed hosted account", async () => {
    mocks.createAiJob.mockRejectedValueOnce(
      new Error(DEEP_REVIEW_UNENTITLED_MESSAGE),
    );
    await expect(
      caller([]).startRun({ monitorId, purpose: "code" }),
    ).rejects.toThrow(DEEP_REVIEW_UNENTITLED_MESSAGE);
    expect(mocks.createAiJob).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        subscribed: false,
        planTier: "free",
      }),
    );
  });
});

describe("repoReviews.sync", () => {
  it("runs the regular head comparison instead of forcing a new snapshot", async () => {
    mocks.startRepositoryBranchSync.mockResolvedValue({
      status: "queued",
      syncId: "sync-1",
    });

    await caller([]).sync({ monitorId });

    expect(mocks.startRepositoryBranchSync).toHaveBeenCalledWith(
      expect.anything(),
      { workspaceId: "workspace-1", monitorId },
    );
  });
});

describe("repoReviews.startRun errors", () => {
  it("forwards shared AI start policy failures", async () => {
    for (const message of [
      "The managed SaaS model is not configured",
      "Pull request not found",
      "No review snapshot found",
    ]) {
      mocks.createAiJob.mockRejectedValueOnce(new Error(message));
      await expect(
        caller([]).startRun({ monitorId, purpose: "code" }),
      ).rejects.toThrow(message);
    }
  });

  it("forwards the workspace budget extra", async () => {
    mocks.createAiJob.mockRejectedValueOnce(
      new Error("Workspace monthly AI budget is exhausted"),
    );
    await expect(
      caller([]).startRun({ monitorId, purpose: "code" }),
    ).rejects.toThrow("Workspace monthly AI budget is exhausted");
  });

  it("does not leak unexpected start failures", async () => {
    const error = vi
      .spyOn(console, "error")
      .mockImplementation(() => undefined);
    mocks.createAiJob.mockRejectedValueOnce(
      new Error("relation ai_jobs does not exist"),
    );
    await expect(
      caller([]).startRun({ monitorId, purpose: "code" }),
    ).rejects.toThrow("Could not start the repository review. Try again.");
    error.mockRestore();
  });
});

describe("repoReviews.deleteReport", () => {
  it("deletes an authorized finished parent report", async () => {
    let capturedWhere: unknown;
    const returning = vi.fn(async () => [{ id: jobId }]);
    const where = vi.fn((predicate: unknown) => {
      capturedWhere = predicate;
      return { returning };
    });
    const deleteRow = vi.fn(() => ({ where }));
    const db = Object.assign(createFakeDb(), { delete: deleteRow });

    await expect(
      caller([], db).deleteReport({ monitorId, jobId }),
    ).resolves.toEqual({ deletedId: jobId });
    expect(deleteRow).toHaveBeenCalledTimes(1);
    expect(returning).toHaveBeenCalledTimes(1);
    const query = dialect.sqlToQuery(capturedWhere as SQL);
    expect(query.sql).toContain('"parentJobId" is null');
    expect(query.sql).toContain('"reviewScope"');
    expect(query.sql).toMatch(/"status" in/);
    expect(query.params).toEqual(
      expect.arrayContaining([
        jobId,
        "review",
        "repository_snapshot",
        "completed",
        "failed",
        "cancelled",
      ]),
    );
  });

  it("does not present an active or missing report as deleted", async () => {
    const db = Object.assign(createFakeDb(), {
      delete: () => ({
        where: () => ({ returning: async () => [] }),
      }),
    });

    await expect(
      caller([], db).deleteReport({ monitorId, jobId }),
    ).rejects.toThrow("finished repository report no longer exists");
  });
});

/** Builds the single-row monitor read, recording how many selects ran. */
function createMonitorDb(rows: readonly unknown[]) {
  const chain = {
    from: () => chain,
    innerJoin: () => chain,
    where: () => chain,
    limit: async () => rows,
  };
  const select = vi.fn(() => chain);
  return { db: { select } as unknown as Database, select };
}

describe("repoReviews.get", () => {
  it("reads one workspace-scoped monitor in a single statement", async () => {
    const monitor = {
      id: monitorId,
      branch: "main",
      pullRequestId,
      repositoryOwner: "reviewduck",
      repositoryName: "hub-app",
    };
    const { db, select } = createMonitorDb([monitor]);

    await expect(caller([], db).get({ monitorId })).resolves.toEqual(monitor);
    expect(select).toHaveBeenCalledTimes(1);
  });

  it("hides a monitor that belongs to another workspace", async () => {
    const { db } = createMonitorDb([]);

    await expect(caller([], db).get({ monitorId })).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
  });
});
