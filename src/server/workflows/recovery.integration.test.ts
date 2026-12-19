import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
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
  aiReviewItems,
  providerConnections,
  pullRequests,
  repositories,
  repositoryBranchMonitors,
  repositoryBranchSyncRuns,
  reviewSnapshots,
  syncRuns,
  users,
  workflowRuns,
  workspaces,
} from "@/drizzle/schema";
import { db } from "~/server/db";
import { insertUnits } from "~/test/unit-storage";
import {
  ABANDONED_AI_JOB_MESSAGE,
  ABANDONED_PULL_REQUEST_SYNC_MESSAGE,
  ABANDONED_REPOSITORY_SYNC_MESSAGE,
  closeOrphanedWorkflowMirrors,
  ORPHANED_WORKFLOW_MESSAGE,
  recoverAbandonedAiJobs,
  recoverAbandonedPullRequestSyncs,
  recoverAbandonedRepositorySyncs,
} from "./recovery";
import { ensureWorkflowRunLink } from "./run-link";
import { startPullRequestSync, startRepositoryBranchSync } from "./service";

const mocks = vi.hoisted(() => ({
  start: vi.fn(),
  cancel: vi.fn(),
  statuses: new Map<string, string>(),
}));

vi.mock("workflow/api", () => ({
  start: mocks.start,
  getRun: (runId: string) => ({
    get status() {
      const status = mocks.statuses.get(runId);
      return status
        ? Promise.resolve(status)
        : Promise.reject(new Error("world unavailable"));
    },
    cancel: () => mocks.cancel(runId),
  }),
}));

const fixture = {
  userId: `workflow-recovery-${randomUUID()}`,
  workspaceId: randomUUID(),
  connectionId: randomUUID(),
  repositoryId: randomUUID(),
  pullRequestId: randomUUID(),
  monitorPullRequestId: randomUUID(),
  snapshotId: randomUUID(),
  monitorId: randomUUID(),
};

/** Returns the instant the given number of hours before now. */
const hoursAgo = (hours: number) => new Date(Date.now() - hours * 3_600_000);

/** Persists one application run already linked to a durable workflow. */
async function linkedWorkflow(
  kind: "sync_repository_branch" | "sync_pull_request" | "ai_job",
  targetId: string,
  status: string,
) {
  const providerRunId = `wrun_${randomUUID()}`;
  mocks.statuses.set(providerRunId, status);
  const [workflow] = await db
    .insert(workflowRuns)
    .values({
      workspaceId: fixture.workspaceId,
      providerRunId,
      kind,
      targetId,
      status: "running",
      createdAt: hoursAgo(1),
    })
    .returning();
  if (!workflow) throw new Error("workflow fixture was not created");
  return workflow;
}

/** Inserts a repository sync stuck while saving review units. */
async function stuckRepositorySync(input: {
  worldStatus: string;
  startedAt: Date;
}) {
  const id = randomUUID();
  const workflow = await linkedWorkflow(
    "sync_repository_branch",
    id,
    input.worldStatus,
  );
  await db.insert(repositoryBranchSyncRuns).values({
    id,
    workspaceId: fixture.workspaceId,
    monitorId: fixture.monitorId,
    workflowRunId: workflow.id,
    status: "running",
    progress: 88,
    createdAt: input.startedAt,
    startedAt: input.startedAt,
  });
  return { id, workflow };
}

beforeAll(async () => {
  await db.insert(users).values({ id: fixture.userId });
  await db.insert(workspaces).values({
    id: fixture.workspaceId,
    ownerId: fixture.userId,
    name: "Workflow recovery integration workspace",
    slug: `workflow-recovery-${randomUUID()}`,
  });
  await db.insert(providerConnections).values({
    id: fixture.connectionId,
    workspaceId: fixture.workspaceId,
    provider: "github",
    externalAccountId: `workflow-recovery-${randomUUID()}`,
    displayName: "Workflow recovery integration connection",
  });
  await db.insert(repositories).values({
    id: fixture.repositoryId,
    workspaceId: fixture.workspaceId,
    connectionId: fixture.connectionId,
    externalId: `workflow-recovery-${randomUUID()}`,
    owner: "reviewduck",
    name: "workflow-recovery",
    defaultBranch: "main",
    webUrl: "https://github.com/reviewduck/workflow-recovery",
  });
  await db.insert(pullRequests).values([
    {
      id: fixture.pullRequestId,
      repositoryId: fixture.repositoryId,
      externalId: `pull-${randomUUID()}`,
      number: 7,
      title: "Workflow recovery pull request",
      authorLogin: "reviewduck",
      sourceBranch: "feature",
      targetBranch: "main",
      headSha: "a".repeat(40),
      baseSha: "b".repeat(40),
      webUrl: "https://github.com/reviewduck/workflow-recovery/pull/7",
    },
    {
      id: fixture.monitorPullRequestId,
      repositoryId: fixture.repositoryId,
      externalId: `branch-${randomUUID()}`,
      number: 0,
      title: "Workflow recovery branch",
      authorLogin: "reviewduck",
      sourceBranch: "main",
      targetBranch: "main",
      headSha: "c".repeat(40),
      baseSha: "c".repeat(40),
      webUrl: "https://github.com/reviewduck/workflow-recovery/tree/main",
    },
  ]);
  await db.insert(reviewSnapshots).values({
    id: fixture.snapshotId,
    pullRequestId: fixture.pullRequestId,
    headSha: "a".repeat(40),
    baseSha: "b".repeat(40),
    version: 1,
  });
  await insertUnits([
    {
      snapshotId: fixture.snapshotId,
      stableKey: "src/index.ts:main",
      path: "src/index.ts",
      language: "typescript",
      kind: "function",
      name: "main",
      startLine: 1,
      endLine: 3,
      contentHash: "c".repeat(64),
      semanticHash: "s".repeat(64),
      changeType: "modified",
      depth: 0,
      reviewOrder: 0,
      complexity: 1,
      changedLineCount: 3,
    },
  ]);
  await db.insert(repositoryBranchMonitors).values({
    id: fixture.monitorId,
    workspaceId: fixture.workspaceId,
    repositoryId: fixture.repositoryId,
    pullRequestId: fixture.monitorPullRequestId,
    branch: "main",
    createdBy: fixture.userId,
  });
});

beforeEach(async () => {
  mocks.start.mockReset();
  mocks.start.mockImplementation(async () => ({
    runId: `wrun_${randomUUID()}`,
  }));
  mocks.cancel.mockReset();
  await db
    .delete(repositoryBranchSyncRuns)
    .where(eq(repositoryBranchSyncRuns.monitorId, fixture.monitorId));
});

afterAll(async () => {
  await db.delete(users).where(eq(users.id, fixture.userId));
});

describe("abandoned repository synchronization", () => {
  it("fails a months-old run stuck while saving even when the world reports it running", async () => {
    const { id, workflow } = await stuckRepositorySync({
      worldStatus: "running",
      startedAt: hoursAgo(24 * 90),
    });

    await expect(
      recoverAbandonedRepositorySyncs(db, {
        workspaceId: fixture.workspaceId,
      }),
    ).resolves.toBe(1);

    await expect(
      db.query.repositoryBranchSyncRuns.findFirst({
        where: eq(repositoryBranchSyncRuns.id, id),
      }),
    ).resolves.toMatchObject({
      status: "failed",
      error: ABANDONED_REPOSITORY_SYNC_MESSAGE,
      completedAt: expect.any(Date),
    });
    await expect(
      db.query.repositoryBranchMonitors.findFirst({
        where: eq(repositoryBranchMonitors.id, fixture.monitorId),
      }),
    ).resolves.toMatchObject({ lastError: ABANDONED_REPOSITORY_SYNC_MESSAGE });
    await expect(
      db.query.workflowRuns.findFirst({
        where: eq(workflowRuns.id, workflow.id),
      }),
    ).resolves.toMatchObject({ status: "failed" });
    expect(mocks.cancel).toHaveBeenCalledWith(workflow.providerRunId);
  });

  it("fails a recent run whose durable workflow has already ended", async () => {
    const { id } = await stuckRepositorySync({
      worldStatus: "failed",
      startedAt: hoursAgo(0.25),
    });

    await expect(
      recoverAbandonedRepositorySyncs(db, { monitorId: fixture.monitorId }),
    ).resolves.toBe(1);
    await expect(
      db.query.repositoryBranchSyncRuns.findFirst({
        where: eq(repositoryBranchSyncRuns.id, id),
      }),
    ).resolves.toMatchObject({ status: "failed" });
  });

  it("leaves a recent run alone while the world reports it running or cannot answer", async () => {
    const running = await stuckRepositorySync({
      worldStatus: "running",
      startedAt: hoursAgo(0.25),
    });
    const unknown = randomUUID();
    const unknownWorkflow = await linkedWorkflow(
      "sync_repository_branch",
      unknown,
      "running",
    );
    mocks.statuses.delete(unknownWorkflow.providerRunId);
    await db.insert(repositoryBranchSyncRuns).values({
      id: unknown,
      workspaceId: fixture.workspaceId,
      monitorId: fixture.monitorId,
      workflowRunId: unknownWorkflow.id,
      status: "running",
      progress: 40,
      createdAt: hoursAgo(0.5),
      startedAt: hoursAgo(0.5),
    });

    await expect(
      recoverAbandonedRepositorySyncs(db, { monitorId: fixture.monitorId }),
    ).resolves.toBe(0);
    for (const id of [running.id, unknown]) {
      await expect(
        db.query.repositoryBranchSyncRuns.findFirst({
          where: eq(repositoryBranchSyncRuns.id, id),
        }),
      ).resolves.toMatchObject({ status: "running" });
    }
    expect(mocks.cancel).not.toHaveBeenCalled();
  });

  it("fences a delayed workflow so it cannot revive a recovered run", async () => {
    const id = randomUUID();
    const startToken = randomUUID();
    await db.insert(repositoryBranchSyncRuns).values({
      id,
      workspaceId: fixture.workspaceId,
      monitorId: fixture.monitorId,
      workflowStartToken: startToken,
      workflowStartLeaseExpiresAt: hoursAgo(1),
      status: "queued",
      createdAt: hoursAgo(1),
    });

    await expect(
      recoverAbandonedRepositorySyncs(db, { monitorId: fixture.monitorId }),
    ).resolves.toBe(1);

    await expect(
      ensureWorkflowRunLink(db, {
        kind: "sync_repository_branch",
        targetId: id,
        providerRunId: `wrun_${randomUUID()}`,
        startToken,
      }),
    ).resolves.toBeNull();
    await expect(
      db.query.repositoryBranchSyncRuns.findFirst({
        where: eq(repositoryBranchSyncRuns.id, id),
      }),
    ).resolves.toMatchObject({ status: "failed", workflowRunId: null });
  });

  it("starts a fresh run on Check now instead of rejoining a dead one", async () => {
    const { id } = await stuckRepositorySync({
      worldStatus: "failed",
      startedAt: hoursAgo(3),
    });

    const result = await startRepositoryBranchSync(db, {
      workspaceId: fixture.workspaceId,
      monitorId: fixture.monitorId,
      force: true,
    });

    expect(result.syncId).not.toBe(id);
    expect(mocks.start).toHaveBeenCalledTimes(1);
    expect(mocks.start.mock.calls[0]?.[1]?.[0]).toBe(result.syncId);
    await expect(
      db.query.repositoryBranchSyncRuns.findFirst({
        where: eq(repositoryBranchSyncRuns.id, id),
      }),
    ).resolves.toMatchObject({ status: "failed" });
  });
});

describe("abandoned pull-request synchronization", () => {
  it("starts a fresh run instead of absorbing requests into a dead one", async () => {
    const id = randomUUID();
    const workflow = await linkedWorkflow("sync_pull_request", id, "cancelled");
    await db.insert(syncRuns).values({
      id,
      workspaceId: fixture.workspaceId,
      repositoryId: fixture.repositoryId,
      pullRequestNumber: 7,
      workflowRunId: workflow.id,
      status: "running",
      progress: 60,
      createdAt: hoursAgo(1),
      startedAt: hoursAgo(1),
    });

    const result = await startPullRequestSync(db, {
      workspaceId: fixture.workspaceId,
      repositoryId: fixture.repositoryId,
      pullRequestNumber: 7,
    });

    expect(result.syncId).not.toBe(id);
    expect(mocks.start).toHaveBeenCalledTimes(1);
    await expect(
      db.query.syncRuns.findFirst({ where: eq(syncRuns.id, id) }),
    ).resolves.toMatchObject({
      status: "failed",
      error: ABANDONED_PULL_REQUEST_SYNC_MESSAGE,
    });
  });
});

describe("pull-request synchronization silence", () => {
  it("measures silence from the latest attempt rather than the first start", async () => {
    const id = randomUUID();
    const workflow = await linkedWorkflow("sync_pull_request", id, "running");
    await db
      .update(workflowRuns)
      .set({ startedAt: hoursAgo(0.25) })
      .where(eq(workflowRuns.id, workflow.id));
    await db.insert(syncRuns).values({
      id,
      workspaceId: fixture.workspaceId,
      repositoryId: fixture.repositoryId,
      pullRequestNumber: 8,
      workflowRunId: workflow.id,
      status: "running",
      progress: 30,
      createdAt: hoursAgo(3),
      startedAt: hoursAgo(3),
    });

    await expect(
      recoverAbandonedPullRequestSyncs(db, {
        repositoryId: fixture.repositoryId,
        pullRequestNumber: 8,
      }),
    ).resolves.toBe(0);

    await db
      .update(workflowRuns)
      .set({ startedAt: hoursAgo(2.5) })
      .where(eq(workflowRuns.id, workflow.id));
    await expect(
      recoverAbandonedPullRequestSyncs(db, {
        repositoryId: fixture.repositoryId,
        pullRequestNumber: 8,
      }),
    ).resolves.toBe(1);
  });
});

describe("abandoned AI runs", () => {
  it("fails a review that died before sealing its plan", async () => {
    const parentId = randomUUID();
    const workflow = await linkedWorkflow("ai_job", parentId, "failed");
    await db.insert(aiJobs).values({
      id: parentId,
      workspaceId: fixture.workspaceId,
      pullRequestId: fixture.pullRequestId,
      snapshotId: fixture.snapshotId,
      userId: fixture.userId,
      kind: "review",
      status: "running",
      workflowRunId: workflow.id,
      createdAt: hoursAgo(1),
    });

    await expect(
      recoverAbandonedAiJobs(db, { pullRequestId: fixture.pullRequestId }),
    ).resolves.toBe(1);

    const parent = await db.query.aiJobs.findFirst({
      where: eq(aiJobs.id, parentId),
    });
    expect(parent).toMatchObject({
      status: "failed",
      error: ABANDONED_AI_JOB_MESSAGE,
    });
    expect(parent?.quotaSettledAt).toEqual(expect.any(Date));
    await expect(
      db.query.workflowRuns.findFirst({
        where: eq(workflowRuns.id, workflow.id),
      }),
    ).resolves.toMatchObject({ status: "failed" });
  });

  it("closes a sealed deep review with its unreviewed files as failed coverage", async () => {
    const parentId = randomUUID();
    const workflow = await linkedWorkflow("ai_job", parentId, "running");
    mocks.statuses.delete(workflow.providerRunId);
    await db.insert(aiJobs).values({
      id: parentId,
      workspaceId: fixture.workspaceId,
      pullRequestId: fixture.pullRequestId,
      snapshotId: fixture.snapshotId,
      userId: fixture.userId,
      kind: "review",
      status: "running",
      workflowRunId: workflow.id,
      createdAt: hoursAgo(30),
    });
    const childId = randomUUID();
    await db.insert(aiJobs).values({
      id: childId,
      workspaceId: fixture.workspaceId,
      pullRequestId: fixture.pullRequestId,
      snapshotId: fixture.snapshotId,
      userId: fixture.userId,
      kind: "review_file",
      parentJobId: parentId,
      status: "waiting_for_provider",
      createdAt: hoursAgo(30),
    });
    await db.insert(aiReviewItems).values({
      parentJobId: parentId,
      workspaceId: fixture.workspaceId,
      childJobId: childId,
      path: "src/index.ts",
      changeType: "modified",
      fingerprint: "f".repeat(64),
    });

    await expect(
      recoverAbandonedAiJobs(db, { pullRequestId: fixture.pullRequestId }),
    ).resolves.toBe(1);

    await expect(
      db.query.aiJobs.findFirst({ where: eq(aiJobs.id, parentId) }),
    ).resolves.toMatchObject({
      status: "completed",
      deepReviewTerminalState: "failed",
      runFailureClass: "unknown",
      quotaSettledAt: expect.any(Date),
    });
    await expect(
      db.query.aiJobs.findFirst({ where: eq(aiJobs.id, childId) }),
    ).resolves.toMatchObject({
      status: "failed",
      error: ABANDONED_AI_JOB_MESSAGE,
    });
    await expect(
      db.query.aiReviewItems.findFirst({
        where: eq(aiReviewItems.parentJobId, parentId),
      }),
    ).resolves.toMatchObject({
      state: "failed",
      reason: ABANDONED_AI_JOB_MESSAGE,
    });
    expect(mocks.cancel).toHaveBeenCalledWith(workflow.providerRunId);
  });

  it("leaves a live review running", async () => {
    const jobId = randomUUID();
    const workflow = await linkedWorkflow("ai_job", jobId, "running");
    await db.insert(aiJobs).values({
      id: jobId,
      workspaceId: fixture.workspaceId,
      pullRequestId: fixture.pullRequestId,
      snapshotId: fixture.snapshotId,
      userId: fixture.userId,
      kind: "review",
      status: "waiting_for_provider",
      workflowRunId: workflow.id,
      createdAt: hoursAgo(1),
    });

    await expect(
      recoverAbandonedAiJobs(db, { pullRequestId: fixture.pullRequestId }),
    ).resolves.toBe(0);
    await expect(
      db.query.aiJobs.findFirst({ where: eq(aiJobs.id, jobId) }),
    ).resolves.toMatchObject({ status: "waiting_for_provider" });
  });

  it("fails a run whose starter never linked a workflow before its lease expired", async () => {
    const jobId = randomUUID();
    await db.insert(aiJobs).values({
      id: jobId,
      workspaceId: fixture.workspaceId,
      pullRequestId: fixture.pullRequestId,
      snapshotId: fixture.snapshotId,
      userId: fixture.userId,
      kind: "review",
      status: "queued",
      workflowStartToken: randomUUID(),
      workflowStartLeaseExpiresAt: hoursAgo(0.5),
      createdAt: hoursAgo(1),
    });

    await expect(
      recoverAbandonedAiJobs(db, { pullRequestId: fixture.pullRequestId }),
    ).resolves.toBe(1);

    const job = await db.query.aiJobs.findFirst({
      where: eq(aiJobs.id, jobId),
    });
    expect(job).toMatchObject({
      status: "failed",
      error: ABANDONED_AI_JOB_MESSAGE,
      workflowStartToken: null,
    });
    expect(job?.quotaSettledAt).toEqual(expect.any(Date));
  });

  it("leaves an unlinked run alone while its starter holds the lease", async () => {
    const jobId = randomUUID();
    await db.insert(aiJobs).values({
      id: jobId,
      workspaceId: fixture.workspaceId,
      pullRequestId: fixture.pullRequestId,
      snapshotId: fixture.snapshotId,
      userId: fixture.userId,
      kind: "review",
      status: "queued",
      workflowStartToken: randomUUID(),
      workflowStartLeaseExpiresAt: new Date(Date.now() + 30_000),
      createdAt: hoursAgo(1),
    });

    await expect(
      recoverAbandonedAiJobs(db, { pullRequestId: fixture.pullRequestId }),
    ).resolves.toBe(0);
    await expect(
      db.query.aiJobs.findFirst({ where: eq(aiJobs.id, jobId) }),
    ).resolves.toMatchObject({ status: "queued" });
  });

  it("finishes a closure that stopped before settling the run", async () => {
    const jobId = randomUUID();
    const workflow = await linkedWorkflow("ai_job", jobId, "cancelled");
    await db.insert(aiJobs).values({
      id: jobId,
      workspaceId: fixture.workspaceId,
      pullRequestId: fixture.pullRequestId,
      snapshotId: fixture.snapshotId,
      userId: fixture.userId,
      kind: "review",
      status: "failed",
      error: ABANDONED_AI_JOB_MESSAGE,
      workflowRunId: workflow.id,
      workflowStartToken: null,
      createdAt: hoursAgo(1),
    });

    await expect(
      recoverAbandonedAiJobs(db, { pullRequestId: fixture.pullRequestId }),
    ).resolves.toBe(1);

    await expect(
      db.query.aiJobs.findFirst({ where: eq(aiJobs.id, jobId) }),
    ).resolves.toMatchObject({ quotaSettledAt: expect.any(Date) });
    await expect(
      db.query.workflowRuns.findFirst({
        where: eq(workflowRuns.id, workflow.id),
      }),
    ).resolves.toMatchObject({ status: "failed" });
    await expect(
      recoverAbandonedAiJobs(db, { pullRequestId: fixture.pullRequestId }),
    ).resolves.toBe(0);
  });
});

describe("recovery paging", () => {
  it("reaches an abandoned run behind live runs created within one millisecond", async () => {
    const createdAt = "2026-01-01 00:00:00.123456+00";
    const live = Array.from({ length: 60 }, () => randomUUID());
    for (const id of live) {
      const workflow = await linkedWorkflow("sync_pull_request", id, "running");
      await db
        .update(workflowRuns)
        .set({ startedAt: new Date() })
        .where(eq(workflowRuns.id, workflow.id));
      await db.insert(syncRuns).values({
        id,
        workspaceId: fixture.workspaceId,
        repositoryId: fixture.repositoryId,
        pullRequestNumber: 9,
        workflowRunId: workflow.id,
        status: "running",
        createdAt: sql`${createdAt}::timestamptz` as unknown as Date,
      });
    }
    const abandonedId = randomUUID();
    const abandoned = await linkedWorkflow(
      "sync_pull_request",
      abandonedId,
      "failed",
    );
    await db.insert(syncRuns).values({
      id: abandonedId,
      workspaceId: fixture.workspaceId,
      repositoryId: fixture.repositoryId,
      pullRequestNumber: 9,
      workflowRunId: abandoned.id,
      status: "running",
      createdAt: new Date("2026-01-01T00:00:01Z"),
    });

    await expect(
      recoverAbandonedPullRequestSyncs(db, {
        repositoryId: fixture.repositoryId,
        pullRequestNumber: 9,
      }),
    ).resolves.toBe(1);
    await expect(
      db.query.syncRuns.findFirst({ where: eq(syncRuns.id, abandonedId) }),
    ).resolves.toMatchObject({ status: "failed" });
  });
});

describe("orphaned workflow mirrors", () => {
  /** Inserts an open workflow mirror of the given age. */
  async function mirror(
    kind: "sync_pull_request" | "ai_job",
    targetId: string,
    hours: number,
  ) {
    const [row] = await db
      .insert(workflowRuns)
      .values({
        workspaceId: fixture.workspaceId,
        providerRunId: `wrun_${randomUUID()}`,
        kind,
        targetId,
        status: "running",
        createdAt: hoursAgo(hours),
      })
      .returning();
    if (!row) throw new Error("mirror fixture was not created");
    return row;
  }

  /** Reads the status a mirror ended with. */
  async function statusOf(id: string) {
    const row = await db.query.workflowRuns.findFirst({
      columns: { status: true, error: true },
      where: eq(workflowRuns.id, id),
    });
    return row;
  }

  it("closes old mirrors no run links to and keeps linked or recent ones open", async () => {
    const deletedTarget = await mirror("ai_job", randomUUID(), 48);
    const finishedSyncId = randomUUID();
    const superseded = await mirror("sync_pull_request", finishedSyncId, 48);
    const current = await mirror("sync_pull_request", finishedSyncId, 47);
    await db.insert(syncRuns).values({
      id: finishedSyncId,
      workspaceId: fixture.workspaceId,
      repositoryId: fixture.repositoryId,
      pullRequestNumber: 11,
      workflowRunId: current.id,
      status: "running",
    });
    const recent = await mirror("ai_job", randomUUID(), 2);

    await expect(
      closeOrphanedWorkflowMirrors(db, { workspaceId: fixture.workspaceId }),
    ).resolves.toBe(2);

    await expect(statusOf(deletedTarget.id)).resolves.toEqual({
      status: "failed",
      error: ORPHANED_WORKFLOW_MESSAGE,
    });
    await expect(statusOf(superseded.id)).resolves.toMatchObject({
      status: "failed",
    });
    await expect(statusOf(current.id)).resolves.toMatchObject({
      status: "running",
    });
    await expect(statusOf(recent.id)).resolves.toMatchObject({
      status: "running",
    });
    expect(mocks.cancel).toHaveBeenCalledWith(deletedTarget.providerRunId);
    expect(mocks.cancel).toHaveBeenCalledWith(superseded.providerRunId);
    expect(mocks.cancel).toHaveBeenCalledTimes(2);
  });

  it("gives a mirror whose linked run already ended that run's status", async () => {
    const syncId = randomUUID();
    const completedAt = hoursAgo(40);
    const repaired = await mirror("sync_pull_request", syncId, 48);
    await db.insert(syncRuns).values({
      id: syncId,
      workspaceId: fixture.workspaceId,
      repositoryId: fixture.repositoryId,
      pullRequestNumber: 12,
      workflowRunId: repaired.id,
      status: "completed",
      completedAt,
    });

    await expect(
      closeOrphanedWorkflowMirrors(db, { workspaceId: fixture.workspaceId }),
    ).resolves.toBe(1);

    const row = await db.query.workflowRuns.findFirst({
      columns: { status: true, error: true, completedAt: true },
      where: eq(workflowRuns.id, repaired.id),
    });
    expect(row).toEqual({ status: "completed", error: null, completedAt });
    expect(mocks.cancel).toHaveBeenCalledWith(repaired.providerRunId);
  });
});
