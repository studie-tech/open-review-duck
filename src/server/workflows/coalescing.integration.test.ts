import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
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
  repositoryBranchMonitors,
  repositoryBranchSyncRuns,
  syncQueueRequests,
  syncRuns,
  users,
  workspaces,
} from "@/drizzle/schema";
import { db } from "~/server/db";
import { SYNC_QUIET_PERIOD_MS } from "~/server/sync/coalescing";
import { deferredSyncStartWorkflow } from "./deferred-sync-start";
import { recoverAbandonedPullRequestSyncs } from "./recovery";
import { repositoryBranchSyncWorkflow } from "./repository-branch-sync";
import {
  startDeferredSyncIfDue,
  startPullRequestSync,
  startPullRequestSyncFollowUp,
  startRepositoryBranchSync,
} from "./service";
import { syncPullRequestWorkflow } from "./sync-pull-request";

const mocks = vi.hoisted(() => ({ start: vi.fn() }));
vi.mock("workflow/api", () => ({ getRun: vi.fn(), start: mocks.start }));

const fixture = {
  userId: `coalescing-${randomUUID()}`,
  workspaceId: randomUUID(),
  connectionId: randomUUID(),
  repositoryId: randomUUID(),
  monitorId: randomUUID(),
};
const NUMBER = 7;
const T0 = new Date(Math.floor(Date.now() / 1_000) * 1_000);
/** Returns the instant a number of seconds after the test's start. */
function seconds(count: number) {
  return new Date(T0.getTime() + count * 1_000);
}

/** Moves the application clock; the database keeps its own. */
function at(instant: Date) {
  vi.setSystemTime(instant);
}

/** Lists how often each durable workflow was started. */
function starts() {
  const calls = mocks.start.mock.calls as [unknown, unknown[]][];
  return {
    timers: calls.filter(([workflow]) => workflow === deferredSyncStartWorkflow)
      .length,
    analyses: calls.filter(([workflow]) => workflow === syncPullRequestWorkflow)
      .length,
    captures: calls.filter(
      ([workflow]) => workflow === repositoryBranchSyncWorkflow,
    ).length,
  };
}

/** Requests a synchronization the way a provider webhook does. */
function push(queue = false) {
  return startPullRequestSync(db, {
    workspaceId: fixture.workspaceId,
    repositoryId: fixture.repositoryId,
    pullRequestNumber: NUMBER,
    defer: true,
    queue: queue
      ? { userId: fixture.userId, source: "all", explicit: false }
      : undefined,
  });
}

/** Requests a synchronization the way an open review page does. */
function open() {
  return startPullRequestSync(db, {
    workspaceId: fixture.workspaceId,
    repositoryId: fixture.repositoryId,
    pullRequestNumber: NUMBER,
  });
}

/** Lists the pull request's synchronization runs, oldest first. */
async function runs() {
  const rows = await db.query.syncRuns.findMany({
    where: eq(syncRuns.repositoryId, fixture.repositoryId),
  });
  return rows.sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
}

beforeAll(async () => {
  await db.insert(users).values({ id: fixture.userId });
  await db.insert(workspaces).values({
    id: fixture.workspaceId,
    ownerId: fixture.userId,
    name: "Coalescing workspace",
    slug: `coalescing-${randomUUID()}`,
  });
  await db.insert(providerConnections).values({
    id: fixture.connectionId,
    workspaceId: fixture.workspaceId,
    provider: "github",
    externalAccountId: `coalescing-${randomUUID()}`,
    displayName: "Coalescing connection",
  });
  await db.insert(repositories).values({
    id: fixture.repositoryId,
    workspaceId: fixture.workspaceId,
    connectionId: fixture.connectionId,
    externalId: `coalescing-${randomUUID()}`,
    owner: "reviewduck",
    name: "coalescing",
    defaultBranch: "main",
    webUrl: "https://github.com/reviewduck/coalescing",
  });
  const monitorPullRequestId = randomUUID();
  await db.insert(pullRequests).values({
    id: monitorPullRequestId,
    repositoryId: fixture.repositoryId,
    externalId: `branch-${randomUUID()}`,
    number: 0,
    title: "Coalescing branch",
    authorLogin: "reviewduck",
    sourceBranch: "main",
    targetBranch: "main",
    headSha: "c".repeat(40),
    baseSha: "c".repeat(40),
    webUrl: "https://github.com/reviewduck/coalescing/tree/main",
  });
  await db.insert(repositoryBranchMonitors).values({
    id: fixture.monitorId,
    workspaceId: fixture.workspaceId,
    repositoryId: fixture.repositoryId,
    pullRequestId: monitorPullRequestId,
    branch: "main",
    createdBy: fixture.userId,
  });
});

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  at(T0);
  await db
    .delete(syncRuns)
    .where(eq(syncRuns.repositoryId, fixture.repositoryId));
  await db
    .delete(repositoryBranchSyncRuns)
    .where(eq(repositoryBranchSyncRuns.monitorId, fixture.monitorId));
  mocks.start.mockReset();
  mocks.start.mockImplementation(async (workflow, args: string[]) => ({
    runId:
      workflow === deferredSyncStartWorkflow
        ? `timer_${args[1]}`
        : `wrun_${args[0]}`,
  }));
});

afterEach(() => {
  vi.useRealTimers();
});

afterAll(async () => {
  await db.delete(users).where(eq(users.id, fixture.userId));
});

describe("pull-request synchronization coalescing", () => {
  it("analyzes a burst of pushes once, after the last one has settled", async () => {
    const first = await push();
    at(seconds(30));
    const second = await push();
    at(seconds(60));
    const third = await push();

    expect(new Set([first.syncId, second.syncId, third.syncId]).size).toBe(1);
    const [waiting, ...others] = await runs();
    expect(others).toEqual([]);
    expect(waiting).toMatchObject({
      status: "queued",
      workflowRunId: null,
      deferredUntil: new Date(seconds(60).getTime() + SYNC_QUIET_PERIOD_MS),
    });
    expect(starts()).toEqual({ timers: 1, analyses: 0, captures: 0 });

    // The timer wakes at the first push's quiet deadline and sleeps again.
    at(new Date(T0.getTime() + SYNC_QUIET_PERIOD_MS));
    await expect(
      startDeferredSyncIfDue(db, {
        kind: "sync_pull_request",
        runId: first.syncId,
      }),
    ).resolves.toEqual({
      syncId: first.syncId,
      started: false,
      wakeAt: seconds(60).getTime() + SYNC_QUIET_PERIOD_MS,
    });
    expect(starts().analyses).toBe(0);

    at(new Date(seconds(61).getTime() + SYNC_QUIET_PERIOD_MS));
    await expect(
      startDeferredSyncIfDue(db, {
        kind: "sync_pull_request",
        runId: first.syncId,
      }),
    ).resolves.toEqual({ syncId: first.syncId, started: true });
    const [started] = await runs();
    expect(started).toMatchObject({ id: first.syncId, deferredUntil: null });
    expect(started?.workflowRunId).not.toBeNull();
    expect(starts()).toEqual({ timers: 1, analyses: 1, captures: 0 });

    // A retried timer step finds the run started and starts nothing more.
    await expect(
      startDeferredSyncIfDue(db, {
        kind: "sync_pull_request",
        runId: first.syncId,
      }),
    ).resolves.toEqual({ syncId: first.syncId, started: false });
    expect(starts().analyses).toBe(1);
  });

  it("starts a waiting run at once when a reviewer opens the pull request", async () => {
    const pushed = await push();
    at(seconds(10));
    const opened = await open();

    expect(opened.syncId).toBe(pushed.syncId);
    expect(opened.workflowRunId).toBe(`wrun_${pushed.syncId}`);
    expect(starts()).toEqual({ timers: 1, analyses: 1, captures: 0 });
    const [run, ...others] = await runs();
    expect(others).toEqual([]);
    expect(run?.deferredUntil).toBeNull();

    // The timer later finds nothing left to start.
    at(new Date(T0.getTime() + SYNC_QUIET_PERIOD_MS + 1_000));
    await expect(
      startDeferredSyncIfDue(db, {
        kind: "sync_pull_request",
        runId: pushed.syncId,
      }),
    ).resolves.toEqual({ syncId: pushed.syncId, started: false });
    expect(starts().analyses).toBe(1);
  });

  it("starts a reviewer's request at once when nothing is waiting", async () => {
    const opened = await open();
    expect(opened.workflowRunId).toBe(`wrun_${opened.syncId}`);
    expect(starts()).toEqual({ timers: 0, analyses: 1, captures: 0 });
  });

  it("follows pushes during an analysis with one run of the newest head", async () => {
    const analysis = await open();
    await db
      .update(syncRuns)
      .set({ status: "running", startedAt: new Date() })
      .where(eq(syncRuns.id, analysis.syncId));

    at(seconds(20));
    const during = await push(true);
    at(seconds(50));
    const later = await push(true);
    expect(during.syncId).toBe(analysis.syncId);
    expect(later.syncId).toBe(analysis.syncId);
    expect(await runs()).toHaveLength(1);
    await expect(
      db.query.syncRuns.findFirst({ where: eq(syncRuns.id, analysis.syncId) }),
    ).resolves.toMatchObject({
      followUpRequestedAt: seconds(50),
      requestVersion: 1,
    });

    at(seconds(90));
    await db
      .update(syncRuns)
      .set({ status: "completed", completedAt: new Date() })
      .where(eq(syncRuns.id, analysis.syncId));
    const followUp = await startPullRequestSyncFollowUp(db, analysis.syncId);
    expect(followUp?.syncId).not.toBe(analysis.syncId);
    // A retried maintenance step opens nothing more.
    await expect(
      startPullRequestSyncFollowUp(db, analysis.syncId),
    ).resolves.toBeUndefined();

    const [, next, ...others] = await runs();
    expect(others).toEqual([]);
    expect(next).toMatchObject({
      id: followUp?.syncId,
      status: "queued",
      deferredUntil: new Date(seconds(50).getTime() + SYNC_QUIET_PERIOD_MS),
    });
    await expect(
      db.query.syncQueueRequests.findMany({
        where: eq(syncQueueRequests.syncRunId, followUp?.syncId ?? ""),
      }),
    ).resolves.toEqual([
      expect.objectContaining({ userId: fixture.userId, explicit: false }),
    ]);
    expect(starts()).toEqual({ timers: 1, analyses: 1, captures: 0 });
  });

  it("holds a waiting run from recovery and lets a late request start it", async () => {
    const pushed = await push();
    at(new Date(T0.getTime() + SYNC_QUIET_PERIOD_MS + 30_000));
    await expect(
      recoverAbandonedPullRequestSyncs(db, {
        repositoryId: fixture.repositoryId,
      }),
    ).resolves.toBe(0);
    expect((await runs())[0]?.status).toBe("queued");

    // The timer never fired: the next request starts the run itself.
    at(new Date(T0.getTime() + SYNC_QUIET_PERIOD_MS + 90_000));
    const late = await push();
    expect(late.syncId).toBe(pushed.syncId);
    expect(late.workflowRunId).toBe(`wrun_${pushed.syncId}`);
    expect(starts()).toEqual({ timers: 1, analyses: 1, captures: 0 });
  });

  it("starts at once when no timer can be started", async () => {
    mocks.start.mockImplementation(async (workflow, args: string[]) => {
      if (workflow === deferredSyncStartWorkflow) {
        throw new Error("Workflow world unavailable");
      }
      return { runId: `wrun_${args[0]}` };
    });
    const pushed = await push();
    expect(pushed.workflowRunId).toBe(`wrun_${pushed.syncId}`);
    expect((await runs())[0]?.deferredUntil).toBeNull();
    expect(starts().analyses).toBe(1);
  });
});

describe("repository-branch synchronization coalescing", () => {
  /** Requests a branch check the way background reconciliation does. */
  const check = () =>
    startRepositoryBranchSync(db, {
      workspaceId: fixture.workspaceId,
      monitorId: fixture.monitorId,
      defer: true,
    });

  it("waits for the branch to settle and starts at once when checked by hand", async () => {
    const first = await check();
    at(seconds(40));
    const second = await check();
    expect(second.syncId).toBe(first.syncId);
    expect(starts()).toEqual({ timers: 1, analyses: 0, captures: 0 });
    await expect(
      db.query.repositoryBranchSyncRuns.findFirst({
        where: eq(repositoryBranchSyncRuns.id, first.syncId),
      }),
    ).resolves.toMatchObject({
      deferredUntil: new Date(seconds(40).getTime() + SYNC_QUIET_PERIOD_MS),
    });

    const [manual, concurrent] = await Promise.all([
      startRepositoryBranchSync(db, {
        workspaceId: fixture.workspaceId,
        monitorId: fixture.monitorId,
      }),
      startRepositoryBranchSync(db, {
        workspaceId: fixture.workspaceId,
        monitorId: fixture.monitorId,
      }),
    ]);
    expect(manual.syncId).toBe(first.syncId);
    expect(concurrent.syncId).toBe(first.syncId);
    expect(starts()).toEqual({ timers: 1, analyses: 0, captures: 1 });

    // A background check while it captures joins the one run.
    await db
      .update(repositoryBranchSyncRuns)
      .set({ status: "running" })
      .where(eq(repositoryBranchSyncRuns.id, first.syncId));
    await expect(check()).resolves.toMatchObject({ syncId: first.syncId });
    const all = await db.query.repositoryBranchSyncRuns.findMany({
      where: eq(repositoryBranchSyncRuns.monitorId, fixture.monitorId),
    });
    expect(all).toHaveLength(1);
    expect(starts()).toEqual({ timers: 1, analyses: 0, captures: 1 });
  });

  it("starts a waiting branch run when its timer fires", async () => {
    const waiting = await check();
    at(new Date(T0.getTime() + SYNC_QUIET_PERIOD_MS));
    await expect(
      startDeferredSyncIfDue(db, {
        kind: "sync_repository_branch",
        runId: waiting.syncId,
      }),
    ).resolves.toEqual({ syncId: waiting.syncId, started: true });
    expect(starts()).toEqual({ timers: 1, analyses: 0, captures: 1 });
  });
});
