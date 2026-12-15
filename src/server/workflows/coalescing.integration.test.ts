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
  reviewSnapshots,
  syncQueueRequests,
  syncRuns,
  users,
  workspaces,
} from "@/drizzle/schema";
import { db } from "~/server/db";
import { applyTerminalPullRequestState } from "~/server/providers/pull-request-state";
import { SYNC_QUIET_PERIOD_MS } from "~/server/sync/coalescing";
import type * as SyncService from "~/server/sync/service";
import { deferredSyncStartWorkflow } from "./deferred-sync-start";
import { recoverAbandonedPullRequestSyncs } from "./recovery";
import { repositoryBranchSyncWorkflow } from "./repository-branch-sync";
import {
  MAX_CONSECUTIVE_FOLLOW_UPS,
  reopenPendingFollowUps,
  settleQuietly,
  startDeferredSyncIfDue,
  startPullRequestSync,
  startPullRequestSyncFollowUp,
  startRepositoryBranchSync,
} from "./service";
import { syncPullRequestWorkflow } from "./sync-pull-request";
import {
  MAINTENANCE_IN_FLIGHT_MS,
  maintainDueRepositories,
  settleEndedPullRequestSync,
} from "./sync-settlement";

const mocks = vi.hoisted(() => ({
  start: vi.fn(),
  workflowRunId: "",
  sync: vi.fn(),
  cleanup: vi.fn(),
  intake: vi.fn(),
  remoteState: "open" as "open" | "merged" | "closed",
}));
vi.mock("workflow/api", () => ({ getRun: vi.fn(), start: mocks.start }));
vi.mock("workflow", () => ({
  /** Names the durable run the workflow under test executes as. */
  getWorkflowMetadata: () => ({ workflowRunId: mocks.workflowRunId }),
  sleep: vi.fn(),
}));
vi.mock("~/server/sync/service", async (importOriginal) => ({
  ...(await importOriginal<typeof SyncService>()),
  syncPullRequest: mocks.sync,
  cleanupPullRequestSources: mocks.cleanup,
}));
vi.mock("~/server/providers/intake", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  reconcileRepositoryIntake: mocks.intake,
}));
vi.mock("~/server/providers/credentials", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  /** Answers a provider that reports the pull request in a chosen state. */
  providerForConnection: async () => ({
    getPullRequest: async (_repository: string, number: number) => ({
      externalId: `pull-${number}`,
      number,
      title: "Coalescing pull request",
      description: "",
      authorLogin: "reviewduck",
      sourceBranch: "feature",
      targetBranch: "main",
      headSha: "e".repeat(40),
      baseSha: "b".repeat(40),
      state: mocks.remoteState,
      webUrl: `https://github.com/reviewduck/coalescing/pull/${number}`,
      labels: [],
    }),
  }),
}));

const actual = await vi.importActual<typeof SyncService>(
  "~/server/sync/service",
);

const fixture = {
  userId: `coalescing-${randomUUID()}`,
  workspaceId: randomUUID(),
  connectionId: randomUUID(),
  repositoryId: randomUUID(),
  monitorId: randomUUID(),
  pullRequestId: randomUUID(),
  snapshotId: randomUUID(),
};
/** A pull request already analyzed once, so automatic requests wait. */
const NUMBER = 7;
/** A pull request nobody has analyzed yet. */
const NEW_NUMBER = 8;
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
    reviewer: true,
  });
}

/** Requests a synchronization the way automatic intake does. */
function analyze() {
  return startPullRequestSync(db, {
    workspaceId: fixture.workspaceId,
    repositoryId: fixture.repositoryId,
    pullRequestNumber: NUMBER,
  });
}

/** Reads one synchronization run. */
async function run(id: string) {
  return db.query.syncRuns.findFirst({ where: eq(syncRuns.id, id) });
}

/** Marks a run as analyzing, the way its workflow's first step does. */
async function markRunning(id: string) {
  await db
    .update(syncRuns)
    .set({ status: "running", startedAt: new Date() })
    .where(eq(syncRuns.id, id));
}

/** Runs the analysis workflow the last start handed a run, in process. */
async function execute(syncId: string) {
  const call = (mocks.start.mock.calls as [unknown, string[]][]).findLast(
    ([workflow, args]) =>
      workflow === syncPullRequestWorkflow && args[0] === syncId,
  );
  if (!call) throw new Error("The run was never started");
  mocks.workflowRunId = `wrun_${syncId}`;
  return syncPullRequestWorkflow(syncId, call[1][1]);
}

/** Answers an analysis of the fixture's pull request at its snapshot. */
function analyzed() {
  return {
    pullRequest: { id: fixture.pullRequestId, headSha: "a".repeat(40) },
    snapshot: { id: fixture.snapshotId },
    snapshotCreated: true,
    unitCount: 1,
  };
}

/** Inserts a run of the fixture's pull request in a given state. */
async function insertRun(values: Partial<typeof syncRuns.$inferInsert>) {
  const [inserted] = await db
    .insert(syncRuns)
    .values({
      workspaceId: fixture.workspaceId,
      repositoryId: fixture.repositoryId,
      pullRequestNumber: NUMBER,
      ...values,
    })
    .returning();
  if (!inserted) throw new Error("Could not insert run");
  return inserted;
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
  await db.insert(pullRequests).values({
    id: fixture.pullRequestId,
    repositoryId: fixture.repositoryId,
    externalId: `pull-${randomUUID()}`,
    number: NUMBER,
    title: "Coalescing pull request",
    authorLogin: "reviewduck",
    sourceBranch: "feature",
    targetBranch: "main",
    headSha: "a".repeat(40),
    baseSha: "b".repeat(40),
    webUrl: "https://github.com/reviewduck/coalescing/pull/7",
  });
  await db.insert(reviewSnapshots).values({
    id: fixture.snapshotId,
    pullRequestId: fixture.pullRequestId,
    headSha: "a".repeat(40),
    baseSha: "b".repeat(40),
    version: 1,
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
  await db
    .update(pullRequests)
    .set({ state: "open" })
    .where(eq(pullRequests.id, fixture.pullRequestId));
  mocks.start.mockReset();
  mocks.sync.mockReset();
  mocks.sync.mockResolvedValue(analyzed());
  mocks.cleanup.mockReset();
  mocks.intake.mockReset();
  mocks.intake.mockResolvedValue({ skipped: true });
  mocks.remoteState = "open";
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
    const analysis = await analyze();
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

  it("starts a waiting run whose timer was lost instead of failing it", async () => {
    const pushed = await push();
    const due = (await run(pushed.syncId))?.deferredUntil?.getTime() ?? 0;

    // Shortly after its start time the timer may still be on its way.
    at(new Date(due + 30_000));
    await expect(
      recoverAbandonedPullRequestSyncs(db, {
        repositoryId: fixture.repositoryId,
      }),
    ).resolves.toBe(0);
    expect(await run(pushed.syncId)).toMatchObject({
      status: "queued",
      workflowRunId: null,
    });
    expect(starts().analyses).toBe(0);

    // Long past it, recovery starts the run rather than failing it.
    at(new Date(due + 5 * 60_000));
    await recoverAbandonedPullRequestSyncs(db, {
      repositoryId: fixture.repositoryId,
    });
    const recovered = await run(pushed.syncId);
    expect(recovered).toMatchObject({ status: "queued", deferredUntil: null });
    expect(recovered?.workflowRunId).not.toBeNull();
    expect(starts()).toEqual({ timers: 1, analyses: 1, captures: 0 });

    // A late timer finds it started.
    await expect(
      startDeferredSyncIfDue(db, {
        kind: "sync_pull_request",
        runId: pushed.syncId,
      }),
    ).resolves.toEqual({ syncId: pushed.syncId, started: false });
    expect(starts().analyses).toBe(1);
  });

  it("lets a late request start an overdue waiting run once", async () => {
    const pushed = await push();
    at(new Date(T0.getTime() + SYNC_QUIET_PERIOD_MS + 90_000));
    const late = await push();
    expect(late.syncId).toBe(pushed.syncId);
    expect((await run(pushed.syncId))?.workflowRunId).not.toBeNull();
    expect(await runs()).toHaveLength(1);
    expect(starts()).toEqual({ timers: 1, analyses: 1, captures: 0 });
  });

  it("reclaims a run whose starter died once its start lease lapsed", async () => {
    const stranded = await insertRun({
      workflowStartToken: randomUUID(),
      workflowStartLeaseExpiresAt: new Date(T0.getTime() - 1_000),
    });
    const reclaimed = await push();
    expect(reclaimed).toMatchObject({
      syncId: stranded.id,
      workflowRunId: `wrun_${stranded.id}`,
    });
    expect(starts()).toEqual({ timers: 0, analyses: 1, captures: 0 });
  });

  it("joins a run whose starter still holds its lease", async () => {
    const starting = await insertRun({
      workflowStartToken: randomUUID(),
      workflowStartLeaseExpiresAt: new Date(T0.getTime() + 20_000),
    });
    await expect(push()).resolves.toMatchObject({ syncId: starting.id });
    expect(starts()).toEqual({ timers: 0, analyses: 0, captures: 0 });
    expect(await runs()).toHaveLength(1);
  });

  it("does not start another run when its waiting run was cancelled meanwhile", async () => {
    const waiting = await push();
    const stale = await run(waiting.syncId);
    await db
      .update(syncRuns)
      .set({
        status: "cancelled",
        completedAt: new Date(),
        deferredUntil: null,
      })
      .where(eq(syncRuns.id, waiting.syncId));
    const replacement = await insertRun({ deferredUntil: seconds(600) });
    // The timer read the run before the cancel committed.
    const read = vi
      .spyOn(db.query.syncRuns, "findFirst")
      .mockResolvedValueOnce(stale);
    at(new Date(T0.getTime() + SYNC_QUIET_PERIOD_MS + 1_000));
    await expect(
      startDeferredSyncIfDue(db, {
        kind: "sync_pull_request",
        runId: waiting.syncId,
      }),
    ).resolves.toEqual({ syncId: waiting.syncId, started: false });
    expect(await run(replacement.id)).toMatchObject({
      status: "queued",
      deferredUntil: seconds(600),
      workflowRunId: null,
    });
    expect(await run(waiting.syncId)).toMatchObject({ status: "cancelled" });
    expect(starts().analyses).toBe(0);
    read.mockRestore();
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

describe("follow-ups requested during an analysis", () => {
  it("opens one waiting follow-up after an automatic analysis the pull request moved under", async () => {
    const analysis = await analyze();
    mocks.sync.mockImplementationOnce(async () => {
      at(seconds(20));
      await push();
      return analyzed();
    });
    at(seconds(5));
    await expect(execute(analysis.syncId)).resolves.toMatchObject({
      snapshotId: fixture.snapshotId,
    });
    expect(mocks.sync).toHaveBeenCalledOnce();
    const [ended, followUp, ...others] = await runs();
    expect(others).toEqual([]);
    expect(ended).toMatchObject({
      id: analysis.syncId,
      status: "completed",
      followUpRequestedAt: null,
    });
    expect(followUp).toMatchObject({
      status: "queued",
      deferredUntil: new Date(seconds(20).getTime() + SYNC_QUIET_PERIOD_MS),
    });
    expect(starts()).toEqual({ timers: 1, analyses: 1, captures: 0 });
  });

  it("opens the follow-up of a run that recovery fails", async () => {
    const lost = await insertRun({
      status: "running",
      createdAt: new Date(T0.getTime() - 10 * 60_000),
      startedAt: new Date(T0.getTime() - 10 * 60_000),
      followUpRequestedAt: new Date(T0.getTime() - 5 * 60_000),
    });
    await expect(
      recoverAbandonedPullRequestSyncs(db, {
        repositoryId: fixture.repositoryId,
      }),
    ).resolves.toBe(1);
    const [failed, followUp, ...others] = await runs();
    expect(others).toEqual([]);
    expect(failed).toMatchObject({
      id: lost.id,
      status: "failed",
      followUpRequestedAt: null,
    });
    expect(followUp).toMatchObject({ status: "queued" });
    expect(followUp?.deferredUntil).not.toBeNull();
  });

  it("opens no follow-up for a run a reviewer cancelled", async () => {
    const cancelled = await insertRun({
      status: "cancelled",
      completedAt: T0,
      followUpRequestedAt: seconds(-30),
    });
    await settleQuietly(db, cancelled.id, { cancelled: true });
    expect(await runs()).toHaveLength(1);
    expect((await run(cancelled.id))?.followUpRequestedAt).toBeNull();
    expect(starts()).toEqual({ timers: 0, analyses: 0, captures: 0 });
    expect(mocks.intake).not.toHaveBeenCalled();
  });

  it("lets intake open a follow-up that settling never opened", async () => {
    const ended = await insertRun({
      status: "completed",
      completedAt: T0,
      followUpRequestedAt: seconds(-30),
    });
    await expect(
      reopenPendingFollowUps(db, { repositoryId: fixture.repositoryId }),
    ).resolves.toBe(1);
    await expect(
      reopenPendingFollowUps(db, { repositoryId: fixture.repositoryId }),
    ).resolves.toBe(0);
    expect((await run(ended.id))?.followUpRequestedAt).toBeNull();
    expect(await runs()).toHaveLength(2);
    expect(starts().timers).toBe(1);
  });
});

describe("follow-up chains and failed analyses", () => {
  it("counts consecutive follow-ups and stops the chain at its cap", async () => {
    const parent = await insertRun({
      status: "completed",
      completedAt: T0,
      followUpRequestedAt: seconds(-30),
      followUpCount: MAX_CONSECUTIVE_FOLLOW_UPS - 1,
    });
    const followUp = await startPullRequestSyncFollowUp(db, parent.id);
    expect(await run(followUp?.syncId ?? "")).toMatchObject({
      followUpCount: MAX_CONSECUTIVE_FOLLOW_UPS,
    });

    await db.delete(syncRuns).where(eq(syncRuns.id, followUp?.syncId ?? ""));
    const capped = await insertRun({
      status: "completed",
      completedAt: T0,
      followUpRequestedAt: seconds(-30),
      followUpCount: MAX_CONSECUTIVE_FOLLOW_UPS,
    });
    await expect(
      startPullRequestSyncFollowUp(db, capped.id),
    ).resolves.toBeUndefined();
    expect((await run(capped.id))?.followUpRequestedAt).toBeNull();
    expect((await runs()).filter(({ status }) => status === "queued")).toEqual(
      [],
    );
  });

  it("starts a reviewer's follow-up even past the cap", async () => {
    const parent = await insertRun({
      status: "failed",
      completedAt: T0,
      reviewerRequestedAt: seconds(-60),
      followUpRequestedAt: seconds(-30),
      followUpCount: MAX_CONSECUTIVE_FOLLOW_UPS,
    });
    const followUp = await startPullRequestSyncFollowUp(db, parent.id);
    expect(followUp?.workflowRunId).toBe(`wrun_${followUp?.syncId}`);
  });

  it("hands a reviewer's newest head to a follow-up when the run runs out of passes", async () => {
    const opened = await open();
    let pushes = 0;
    mocks.sync.mockImplementation(async () => {
      pushes += 1;
      at(seconds(pushes * 10));
      await push();
      return analyzed();
    });
    await expect(execute(opened.syncId)).rejects.toThrow(
      "New updates arrived during synchronization",
    );
    expect(mocks.sync).toHaveBeenCalledTimes(4);
    const failed = await run(opened.syncId);
    expect(failed).toMatchObject({
      status: "failed",
      followUpRequestedAt: null,
    });
    const followUps = (await runs()).filter(({ id }) => id !== opened.syncId);
    expect(followUps).toEqual([
      expect.objectContaining({ status: "queued", deferredUntil: null }),
    ]);
    expect(starts()).toEqual({ timers: 0, analyses: 2, captures: 0 });
  });

  it("asks for a follow-up when a run fails after a request it never read", async () => {
    const analysis = await analyze();
    mocks.sync.mockImplementationOnce(async () => {
      at(seconds(10));
      await analyze();
      throw new Error("Download failed");
    });
    await expect(execute(analysis.syncId)).rejects.toThrow("Download failed");
    expect(await run(analysis.syncId)).toMatchObject({
      status: "failed",
      followUpRequestedAt: null,
    });
    const followUps = (await runs()).filter(({ id }) => id !== analysis.syncId);
    expect(followUps).toEqual([expect.objectContaining({ status: "queued" })]);
    expect(followUps[0]?.deferredUntil).not.toBeNull();
  });

  it("asks for nothing when a run fails having read every request", async () => {
    const analysis = await analyze();
    mocks.sync.mockRejectedValueOnce(new Error("Download failed"));
    await expect(execute(analysis.syncId)).rejects.toThrow("Download failed");
    expect(await runs()).toHaveLength(1);
  });
});

describe("runs a reviewer is waiting on", () => {
  it("reads every push during the analysis before it ends", async () => {
    const opened = await open();
    mocks.sync.mockImplementationOnce(async () => {
      at(seconds(20));
      await push();
      return analyzed();
    });
    await execute(opened.syncId);
    expect(mocks.sync).toHaveBeenCalledTimes(2);
    const [completed, ...others] = await runs();
    expect(others).toEqual([]);
    expect(completed).toMatchObject({
      status: "completed",
      followUpRequestedAt: null,
    });
    expect(starts()).toEqual({ timers: 0, analyses: 1, captures: 0 });
  });

  it("reads a head that moved after its last metadata check before it ends", async () => {
    const opened = await open();
    mocks.sync.mockImplementationOnce(
      async (
        _db: unknown,
        _repositoryId: string,
        _number: number,
        options: { onNewerRevision: () => Promise<void> },
      ) => {
        await options.onNewerRevision();
        return analyzed();
      },
    );
    await execute(opened.syncId);
    expect(mocks.sync).toHaveBeenCalledTimes(2);
    expect(await runs()).toHaveLength(1);
  });

  it("turns an automatic analysis a reviewer joins into one that drains", async () => {
    const analysis = await analyze();
    mocks.sync.mockImplementationOnce(async () => {
      at(seconds(10));
      await push();
      at(seconds(20));
      await open();
      return analyzed();
    });
    await execute(analysis.syncId);
    expect(mocks.sync).toHaveBeenCalledTimes(2);
    expect(await runs()).toHaveLength(1);
    expect(starts().timers).toBe(0);
  });

  it("starts the follow-up of a reviewer's run without waiting", async () => {
    const ended = await insertRun({
      status: "failed",
      completedAt: T0,
      reviewerRequestedAt: seconds(-60),
      followUpRequestedAt: seconds(-30),
    });
    const followUp = await startPullRequestSyncFollowUp(db, ended.id);
    expect(followUp?.workflowRunId).toBe(`wrun_${followUp?.syncId}`);
    expect(await run(followUp?.syncId ?? "")).toMatchObject({
      deferredUntil: null,
    });
    expect(starts()).toEqual({ timers: 0, analyses: 1, captures: 0 });
  });
});

describe("repository maintenance after synchronizations end", () => {
  /** Reads when the fixture repository's maintenance was last marked due. */
  async function maintenanceDueAt() {
    const repository = await db.query.repositories.findFirst({
      columns: { syncMaintenanceDueAt: true },
      where: eq(repositories.id, fixture.repositoryId),
    });
    return repository?.syncMaintenanceDueAt ?? null;
  }

  /** Expects retention and forced intake to have run once. */
  function expectMaintainedOnce() {
    expect(mocks.cleanup).toHaveBeenCalledOnce();
    expect(mocks.cleanup).toHaveBeenCalledWith(
      expect.anything(),
      fixture.repositoryId,
    );
    expect(mocks.intake).toHaveBeenCalledOnce();
    expect(mocks.intake).toHaveBeenCalledWith(expect.anything(), {
      workspaceId: fixture.workspaceId,
      repositoryId: fixture.repositoryId,
      force: true,
      retryFailed: false,
    });
  }

  beforeEach(async () => {
    await db
      .update(repositories)
      .set({ syncMaintenanceDueAt: null })
      .where(eq(repositories.id, fixture.repositoryId));
  });

  it("is left to the last run in flight when its workflow ends it", async () => {
    const first = await insertRun({ status: "completed", completedAt: T0 });
    const second = await insertRun({ status: "running", startedAt: T0 });
    await settleEndedPullRequestSync(db, first.id, { maintain: "now" });
    expect(mocks.cleanup).not.toHaveBeenCalled();
    expect(mocks.intake).not.toHaveBeenCalled();

    await db
      .update(syncRuns)
      .set({ status: "completed", completedAt: new Date() })
      .where(eq(syncRuns.id, second.id));
    await settleEndedPullRequestSync(db, second.id, { maintain: "now" });
    expectMaintainedOnce();
  });

  it("is marked due, not run, when a cancel ends the last run", async () => {
    const first = await insertRun({ status: "completed", completedAt: T0 });
    const second = await insertRun({ status: "running", startedAt: T0 });
    await settleEndedPullRequestSync(db, first.id, { maintain: "now" });
    await db
      .update(syncRuns)
      .set({ status: "cancelled", completedAt: new Date() })
      .where(eq(syncRuns.id, second.id));
    await settleQuietly(db, second.id, { cancelled: true });
    expect(mocks.cleanup).not.toHaveBeenCalled();
    expect(mocks.intake).not.toHaveBeenCalled();
    expect(await maintenanceDueAt()).toEqual(T0);

    // The maintenance job catches up within its deadline and clears the mark.
    await expect(
      maintainDueRepositories(db, { deadline: Date.now() + 60_000 }),
    ).resolves.toBeGreaterThanOrEqual(1);
    expectMaintainedOnce();
    expect(await maintenanceDueAt()).toBeNull();
  });

  it("is caught up by the next run to end through its workflow", async () => {
    await db
      .update(repositories)
      .set({ syncMaintenanceDueAt: seconds(-60) })
      .where(eq(repositories.id, fixture.repositoryId));
    const ended = await insertRun({ status: "completed", completedAt: T0 });
    await settleEndedPullRequestSync(db, ended.id, { maintain: "now" });
    expectMaintainedOnce();
    expect(await maintenanceDueAt()).toBeNull();
  });

  it("keeps a mark made while it ran", async () => {
    mocks.intake.mockImplementationOnce(async () => {
      at(seconds(5));
      await db
        .update(repositories)
        .set({ syncMaintenanceDueAt: seconds(5) })
        .where(eq(repositories.id, fixture.repositoryId));
      return { skipped: true };
    });
    const ended = await insertRun({ status: "completed", completedAt: T0 });
    await settleEndedPullRequestSync(db, ended.id, { maintain: "now" });
    expect(await maintenanceDueAt()).toEqual(seconds(5));
  });

  it("is not held back by a waiting run or one stuck past an invocation", async () => {
    const ended = await insertRun({ status: "completed", completedAt: T0 });
    await insertRun({ deferredUntil: seconds(60) });
    const stuckSince = new Date(
      T0.getTime() - MAINTENANCE_IN_FLIGHT_MS - 1_000,
    );
    await insertRun({
      status: "running",
      createdAt: stuckSince,
      startedAt: stuckSince,
    });
    await settleEndedPullRequestSync(db, ended.id, { maintain: "now" });
    expectMaintainedOnce();
  });

  it("is marked due after a run whose workflow could not be started", async () => {
    mocks.start.mockRejectedValue(new Error("Workflow world unavailable"));
    await expect(analyze()).rejects.toThrow("Workflow world unavailable");
    const [failed] = await runs();
    expect(failed?.status).toBe("failed");
    expect(mocks.cleanup).not.toHaveBeenCalled();
    expect(mocks.intake).not.toHaveBeenCalled();
    expect(await maintenanceDueAt()).toEqual(T0);
  });

  it("is marked due after recovery fails a run, whose follow-up opens at once", async () => {
    await insertRun({
      status: "running",
      createdAt: new Date(T0.getTime() - 10 * 60_000),
      startedAt: new Date(T0.getTime() - 10 * 60_000),
      followUpRequestedAt: new Date(T0.getTime() - 5 * 60_000),
    });
    await recoverAbandonedPullRequestSyncs(db, {
      repositoryId: fixture.repositoryId,
    });
    expect(mocks.cleanup).not.toHaveBeenCalled();
    expect(mocks.intake).not.toHaveBeenCalled();
    expect(await maintenanceDueAt()).toEqual(T0);
    expect(await runs()).toHaveLength(2);
    expect(starts().timers).toBe(1);
  });

  it("lets the maintenance job reopen follow-ups in every repository", async () => {
    await insertRun({
      status: "failed",
      completedAt: T0,
      followUpRequestedAt: seconds(-30),
    });
    await expect(
      reopenPendingFollowUps(db, { deadline: Date.now() + 60_000 }),
    ).resolves.toBeGreaterThanOrEqual(1);
    expect(await runs()).toHaveLength(2);
  });
});

describe("pull requests that are new or have ended", () => {
  it("analyzes a pull request nobody has analyzed yet at once", async () => {
    const first = await startPullRequestSync(db, {
      workspaceId: fixture.workspaceId,
      repositoryId: fixture.repositoryId,
      pullRequestNumber: NEW_NUMBER,
      defer: true,
    });
    expect(first.workflowRunId).toBe(`wrun_${first.syncId}`);
    expect(starts()).toEqual({ timers: 0, analyses: 1, captures: 0 });
  });

  it("cancels a waiting run when the pull request is merged", async () => {
    const waiting = await push();
    await applyTerminalPullRequestState(db, {
      repositoryIds: [fixture.repositoryId],
      pullRequestNumber: NUMBER,
      state: "merged",
    });
    expect(await run(waiting.syncId)).toMatchObject({
      status: "cancelled",
      deferredUntil: null,
    });
    at(new Date(T0.getTime() + SYNC_QUIET_PERIOD_MS + 1_000));
    await expect(
      startDeferredSyncIfDue(db, {
        kind: "sync_pull_request",
        runId: waiting.syncId,
      }),
    ).resolves.toEqual({ syncId: waiting.syncId, started: false });
    expect(starts().analyses).toBe(0);
  });

  it("does not analyze a pull request that ended before its run began", async () => {
    mocks.remoteState = "closed";
    await expect(
      actual.syncPullRequest(db, fixture.repositoryId, NUMBER),
    ).rejects.toBeInstanceOf(actual.PullRequestEndedError);
    await expect(
      db.query.pullRequests.findFirst({
        where: eq(pullRequests.id, fixture.pullRequestId),
      }),
    ).resolves.toMatchObject({ state: "closed" });
    await expect(
      db.query.reviewSnapshots.findMany({
        where: eq(reviewSnapshots.pullRequestId, fixture.pullRequestId),
      }),
    ).resolves.toHaveLength(1);
  });

  it("analyzes an ended pull request when a reviewer asks for it", async () => {
    const opened = await open();
    await execute(opened.syncId);
    expect(mocks.sync).toHaveBeenCalledWith(
      expect.anything(),
      fixture.repositoryId,
      NUMBER,
      expect.objectContaining({ analyzeEnded: true }),
    );
    const analysis = await analyze();
    await execute(analysis.syncId);
    expect(mocks.sync).toHaveBeenLastCalledWith(
      expect.anything(),
      fixture.repositoryId,
      NUMBER,
      expect.objectContaining({ analyzeEnded: false }),
    );
  });

  it("reads an ended pull request past the guard for a reviewer", async () => {
    mocks.remoteState = "merged";
    const outcome = await actual
      .syncPullRequest(db, fixture.repositoryId, NUMBER, { analyzeEnded: true })
      .catch((cause: unknown) => cause);
    expect(outcome).not.toBeInstanceOf(actual.PullRequestEndedError);
  });

  it("completes the run of an ended pull request without a snapshot", async () => {
    const analysis = await analyze();
    mocks.sync.mockRejectedValueOnce(
      new actual.PullRequestEndedError("merged"),
    );
    await expect(execute(analysis.syncId)).resolves.toMatchObject({
      snapshotCreated: false,
      snapshotId: null,
    });
    expect(await run(analysis.syncId)).toMatchObject({
      status: "completed",
      snapshotCreated: false,
      resultSnapshotId: null,
    });
    expect(mocks.cleanup).toHaveBeenCalledOnce();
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
