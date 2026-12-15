import { randomUUID } from "node:crypto";
import { eq, inArray, sql } from "drizzle-orm";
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
  workflowRuns,
  workspaceMembers,
  workspaces,
} from "@/drizzle/schema";
import { reviewRouter } from "~/server/api/routers/review";
import { createCallerFactory } from "~/server/api/trpc";
import { db } from "~/server/db";
import { applyTerminalPullRequestState } from "~/server/providers/pull-request-state";
import {
  FOLLOW_UPS_AT_QUIET_PERIOD,
  SYNC_MAX_DEFERRAL_MS,
  SYNC_QUIET_PERIOD_MS,
} from "~/server/sync/coalescing";
import type * as SyncService from "~/server/sync/service";
import { deferredSyncStartWorkflow } from "./deferred-sync-start";
import { recoverAbandonedPullRequestSyncs } from "./recovery";
import { repositoryBranchSyncWorkflow } from "./repository-branch-sync";
import {
  FollowUpAlreadyOpenedError,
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
  maintainRepositoryAfterSync,
  settleEndedPullRequestSync,
} from "./sync-settlement";

const createCaller = createCallerFactory(reviewRouter);

/** Calls the review router as the fixture's reviewer. */
function reviewer() {
  return createCaller({
    db,
    auth: { userId: fixture.userId, has: () => true },
    headers: new Headers(),
  } as Parameters<typeof createCaller>[0]);
}

const mocks = vi.hoisted(() => ({
  start: vi.fn(),
  workflowRunId: "",
  sync: vi.fn(),
  cleanup: vi.fn(),
  intake: vi.fn(),
  cancel: vi.fn(),
  remoteState: "open" as "open" | "merged" | "closed",
}));
vi.mock("workflow/api", () => ({
  /** Answers a durable run whose cancellation the test controls. */
  getRun: () => ({ cancel: mocks.cancel }),
  start: mocks.start,
}));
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
    /** Fails the first read an analysis makes past the ended-PR guard. */
    getChangedFiles: async () => {
      throw new Error("Read past the ended pull request guard");
    },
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

type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0];

/** Creates a promise that one side resolves to let the other go on. */
function signal() {
  const settlers: (() => void)[] = [];
  const promise = new Promise<void>((settle) => {
    settlers.push(settle);
  });
  return { promise, resolve: () => settlers[0]?.() };
}

/**
 * Runs `waiter` after it has read the database but while it waits for an
 * advisory lock that a concurrent request holds as it makes `change`.
 */
async function raceForLock<T>(
  lockKey: string,
  change: (tx: Transaction) => Promise<unknown>,
  waiter: () => Promise<T>,
) {
  const released = signal();
  const holding = signal();
  const holder = db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${lockKey}))`);
    await change(tx);
    holding.resolve();
    await released.promise;
  });
  await holding.promise;
  const outcome = waiter();
  for (let poll = 0; poll < 200; poll++) {
    const { rows } = await db.execute<{ waiting: number }>(
      sql`select count(*)::int as waiting from pg_locks where locktype = 'advisory' and not granted and objid::bigint = (hashtext(${lockKey})::bigint & 4294967295)`,
    );
    if ((rows[0]?.waiting ?? 0) > 0) break;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  released.resolve();
  await holder;
  return outcome;
}

/** Creates a workspace that does not hold the fixture's repository. */
async function otherWorkspace() {
  const id = randomUUID();
  await db.insert(workspaces).values({
    id,
    ownerId: fixture.userId,
    name: "Other workspace",
    slug: `coalescing-other-${randomUUID()}`,
  });
  return id;
}

beforeAll(async () => {
  await db.insert(users).values({ id: fixture.userId });
  await db.insert(workspaces).values({
    id: fixture.workspaceId,
    ownerId: fixture.userId,
    name: "Coalescing workspace",
    slug: `coalescing-${randomUUID()}`,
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
  mocks.cancel.mockReset();
  mocks.cancel.mockResolvedValue(undefined);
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
  it("runs with the pinned waits whatever the shell exports", () => {
    expect(SYNC_QUIET_PERIOD_MS).toBe(180_000);
    expect(SYNC_MAX_DEFERRAL_MS).toBe(900_000);
  });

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

describe("timers racing later requests", () => {
  /** Names the advisory lock that guards the fixture pull request's runs. */
  function scopeLock() {
    return `sync-workflow:${fixture.repositoryId}:${NUMBER}`;
  }

  it("sleeps again when a request pushed the start back as the timer woke", async () => {
    const waiting = await push();
    at(new Date(T0.getTime() + SYNC_QUIET_PERIOD_MS));
    const later = new Date(T0.getTime() + SYNC_QUIET_PERIOD_MS + 60_000);
    const outcome = await raceForLock(
      scopeLock(),
      (tx) =>
        tx
          .update(syncRuns)
          .set({ deferredUntil: later })
          .where(eq(syncRuns.id, waiting.syncId)),
      () =>
        startDeferredSyncIfDue(db, {
          kind: "sync_pull_request",
          runId: waiting.syncId,
        }),
    );
    expect(outcome).toEqual({
      syncId: waiting.syncId,
      started: false,
      wakeAt: later.getTime(),
    });
    expect(await run(waiting.syncId)).toMatchObject({
      status: "queued",
      deferredUntil: later,
    });
    expect(starts().analyses).toBe(0);
  });

  it("leaves a run a reviewer started as the timer woke alone", async () => {
    const waiting = await push();
    at(new Date(T0.getTime() + SYNC_QUIET_PERIOD_MS));
    const before = await run(waiting.syncId);
    const outcome = await raceForLock(
      scopeLock(),
      (tx) =>
        tx
          .update(syncRuns)
          .set({
            deferredUntil: null,
            workflowStartLeaseExpiresAt: new Date(Date.now() + 60_000),
          })
          .where(eq(syncRuns.id, waiting.syncId)),
      () =>
        startDeferredSyncIfDue(db, {
          kind: "sync_pull_request",
          runId: waiting.syncId,
        }),
    );
    expect(outcome).toEqual({ syncId: waiting.syncId, started: false });
    expect((await run(waiting.syncId))?.requestVersion).toBe(
      before?.requestVersion,
    );
    expect(starts().analyses).toBe(0);
  });

  it("sleeps again when a branch check pushed the start back as the timer woke", async () => {
    const waiting = await startRepositoryBranchSync(db, {
      workspaceId: fixture.workspaceId,
      monitorId: fixture.monitorId,
      defer: true,
    });
    at(new Date(T0.getTime() + SYNC_QUIET_PERIOD_MS));
    const later = new Date(T0.getTime() + SYNC_QUIET_PERIOD_MS + 60_000);
    const outcome = await raceForLock(
      `repository-sync-workflow:${fixture.monitorId}`,
      (tx) =>
        tx
          .update(repositoryBranchSyncRuns)
          .set({ deferredUntil: later })
          .where(eq(repositoryBranchSyncRuns.id, waiting.syncId)),
      () =>
        startDeferredSyncIfDue(db, {
          kind: "sync_repository_branch",
          runId: waiting.syncId,
        }),
    );
    expect(outcome).toEqual({
      syncId: waiting.syncId,
      started: false,
      wakeAt: later.getTime(),
    });
    expect(starts().captures).toBe(0);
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

  it("follows up a cancelled reviewer run's pushes only after the quiet period", async () => {
    const cancelled = await insertRun({
      status: "cancelled",
      completedAt: T0,
      reviewerRequestedAt: seconds(-60),
      followUpRequestedAt: seconds(-30),
    });
    await settleQuietly(db, cancelled.id);
    const followUps = (await runs()).filter(({ id }) => id !== cancelled.id);
    expect(followUps).toEqual([
      expect.objectContaining({
        status: "queued",
        deferredUntil: new Date(seconds(-30).getTime() + SYNC_QUIET_PERIOD_MS),
      }),
    ]);
    expect((await run(cancelled.id))?.followUpRequestedAt).toBeNull();
    expect(starts()).toEqual({ timers: 1, analyses: 0, captures: 0 });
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
  it("never drops a follow-up and backs off once the chain is long", async () => {
    /** Opens the follow-up of an ended run at a given place in its chain. */
    async function followUpAfter(
      followUpCount: number,
      pushedAt = seconds(-30),
    ) {
      await db
        .delete(syncRuns)
        .where(eq(syncRuns.repositoryId, fixture.repositoryId));
      const parent = await insertRun({
        status: "completed",
        completedAt: T0,
        followUpRequestedAt: pushedAt,
        followUpCount,
      });
      const followUp = await startPullRequestSyncFollowUp(db, parent.id);
      return run(followUp?.syncId ?? "");
    }
    const from = seconds(-30).getTime();

    await expect(
      followUpAfter(FOLLOW_UPS_AT_QUIET_PERIOD - 1),
    ).resolves.toMatchObject({
      followUpCount: FOLLOW_UPS_AT_QUIET_PERIOD,
      deferredUntil: new Date(from + SYNC_QUIET_PERIOD_MS),
    });
    await expect(
      followUpAfter(FOLLOW_UPS_AT_QUIET_PERIOD),
    ).resolves.toMatchObject({
      followUpCount: FOLLOW_UPS_AT_QUIET_PERIOD + 1,
      deferredUntil: new Date(T0.getTime() + 2 * SYNC_QUIET_PERIOD_MS),
    });
    // The backed-off wait counts from when the run before it ended, however
    // early in that run's long analysis the push came.
    await expect(
      followUpAfter(FOLLOW_UPS_AT_QUIET_PERIOD, seconds(-20 * 60)),
    ).resolves.toMatchObject({
      deferredUntil: new Date(T0.getTime() + 2 * SYNC_QUIET_PERIOD_MS),
    });
    await expect(followUpAfter(20)).resolves.toMatchObject({
      followUpCount: 21,
      deferredUntil: new Date(T0.getTime() + SYNC_MAX_DEFERRAL_MS),
    });
    expect(starts().analyses).toBe(0);
  });

  it("opens a follow-up at once when someone checks by hand", async () => {
    const parent = await insertRun({
      status: "completed",
      completedAt: T0,
      followUpRequestedAt: seconds(-30),
      followUpCount: FOLLOW_UPS_AT_QUIET_PERIOD + 2,
    });
    const followUp = await startPullRequestSyncFollowUp(db, parent.id, {
      immediate: true,
    });
    expect(followUp?.workflowRunId).toBe(`wrun_${followUp?.syncId}`);
    expect(await run(followUp?.syncId ?? "")).toMatchObject({
      deferredUntil: null,
      reviewerRequestedAt: null,
    });
    expect((await run(parent.id))?.followUpRequestedAt).toBeNull();
    expect(starts()).toEqual({ timers: 0, analyses: 1, captures: 0 });
  });

  it("lets a reviewer's follow-up wait once the chain is long", async () => {
    const parent = await insertRun({
      status: "completed",
      completedAt: T0,
      reviewerRequestedAt: seconds(-60),
      followUpRequestedAt: seconds(-30),
      followUpCount: FOLLOW_UPS_AT_QUIET_PERIOD,
    });
    const followUp = await startPullRequestSyncFollowUp(db, parent.id);
    expect(followUp?.workflowRunId).toBeNull();
    expect((await run(followUp?.syncId ?? ""))?.deferredUntil).not.toBeNull();
    expect(starts().analyses).toBe(0);
  });

  it("carries the chain into a run the follow-up joins", async () => {
    const analyzing = await insertRun({ status: "running", startedAt: T0 });
    const parent = await insertRun({
      status: "completed",
      completedAt: T0,
      followUpRequestedAt: seconds(-30),
      followUpCount: 2,
    });
    const followUp = await startPullRequestSyncFollowUp(db, parent.id);
    expect(followUp?.syncId).toBe(analyzing.id);
    expect(await run(analyzing.id)).toMatchObject({
      followUpCount: 3,
      followUpRequestedAt: seconds(-30),
    });
  });

  it("completes a reviewer's run that runs out of passes and follows up at once", async () => {
    const opened = await open();
    let pushes = 0;
    mocks.sync.mockImplementation(async () => {
      pushes += 1;
      at(seconds(pushes * 10));
      await push();
      return analyzed();
    });
    await expect(execute(opened.syncId)).resolves.toMatchObject({
      snapshotId: fixture.snapshotId,
    });
    expect(mocks.sync).toHaveBeenCalledTimes(4);
    expect(await run(opened.syncId)).toMatchObject({
      status: "completed",
      followUpRequestedAt: null,
    });
    const followUps = (await runs()).filter(({ id }) => id !== opened.syncId);
    expect(followUps).toEqual([
      expect.objectContaining({
        status: "queued",
        deferredUntil: null,
        followUpCount: 1,
      }),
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

  it("opens a follow-up once when callers race over the ended run", async () => {
    const ended = await insertRun({
      status: "completed",
      completedAt: T0,
      followUpRequestedAt: seconds(-30),
    });
    const first = await startPullRequestSyncFollowUp(db, ended.id);
    // The follow-up ends before a second caller, holding the same request,
    // gets to open one.
    await db
      .update(syncRuns)
      .set({
        status: "completed",
        completedAt: seconds(1),
        deferredUntil: null,
      })
      .where(eq(syncRuns.id, first?.syncId ?? ""));
    await expect(
      startPullRequestSync(db, {
        workspaceId: fixture.workspaceId,
        repositoryId: fixture.repositoryId,
        pullRequestNumber: NUMBER,
        defer: true,
        followUpCount: 1,
        requestedAt: seconds(-30),
        followUpOf: { syncId: ended.id, requestedAt: seconds(-30) },
      }),
    ).rejects.toBeInstanceOf(FollowUpAlreadyOpenedError);
    expect(await runs()).toHaveLength(2);
  });

  it("keeps the follow-up asked for when its run cannot be started", async () => {
    const ended = await insertRun({
      status: "failed",
      completedAt: T0,
      reviewerRequestedAt: seconds(-60),
      followUpRequestedAt: seconds(-30),
    });
    mocks.start.mockRejectedValueOnce(new Error("Workflows unavailable"));
    await expect(startPullRequestSyncFollowUp(db, ended.id)).rejects.toThrow(
      "Workflows unavailable",
    );
    expect((await run(ended.id))?.followUpRequestedAt).toEqual(seconds(-30));
  });

  it("opens no follow-up for a pull request that was merged", async () => {
    await db
      .update(pullRequests)
      .set({ state: "merged" })
      .where(eq(pullRequests.id, fixture.pullRequestId));
    const ended = await insertRun({
      status: "completed",
      completedAt: T0,
      followUpRequestedAt: seconds(-30),
    });
    await expect(
      startPullRequestSyncFollowUp(db, ended.id),
    ).resolves.toBeUndefined();
    expect(await runs()).toHaveLength(1);
    expect((await run(ended.id))?.followUpRequestedAt).toBeNull();
  });

  it("keeps a reviewer's explicit request explicit when a follow-up joins it", async () => {
    const ended = await insertRun({
      status: "completed",
      completedAt: T0,
      followUpRequestedAt: seconds(-30),
    });
    await db.insert(syncQueueRequests).values({
      syncRunId: ended.id,
      userId: fixture.userId,
      source: "all",
      explicit: false,
    });
    const opened = await startPullRequestSync(db, {
      workspaceId: fixture.workspaceId,
      repositoryId: fixture.repositoryId,
      pullRequestNumber: NUMBER,
      reviewer: true,
      queue: { userId: fixture.userId, source: "manual", explicit: true },
    });
    const followUp = await startPullRequestSyncFollowUp(db, ended.id, {
      immediate: true,
    });
    expect(followUp?.syncId).toBe(opened.syncId);
    await expect(
      db.query.syncQueueRequests.findFirst({
        where: eq(syncQueueRequests.syncRunId, opened.syncId),
      }),
    ).resolves.toMatchObject({ explicit: true });
  });

  it("asks for nothing when a run fails having read every request", async () => {
    const analysis = await analyze();
    mocks.sync.mockRejectedValueOnce(new Error("Download failed"));
    await expect(execute(analysis.syncId)).rejects.toThrow("Download failed");
    expect(await runs()).toHaveLength(1);
  });
});

describe("cancelling a synchronization", () => {
  it("cancels an analysis and keeps the follow-up its pushes asked for", async () => {
    const analysis = await analyze();
    await markRunning(analysis.syncId);
    at(seconds(20));
    await push();
    at(seconds(30));
    await expect(
      reviewer().cancelSync({ syncId: analysis.syncId }),
    ).resolves.toEqual({ status: "cancelled" });
    expect((await run(analysis.syncId))?.status).toBe("cancelled");
    const followUps = (await runs()).filter(({ id }) => id !== analysis.syncId);
    expect(followUps).toEqual([
      expect.objectContaining({
        status: "queued",
        deferredUntil: new Date(seconds(20).getTime() + SYNC_QUIET_PERIOD_MS),
      }),
    ]);
  });

  it("settles a cancelled analysis even when its workflow cannot be cancelled", async () => {
    const analysis = await analyze();
    await markRunning(analysis.syncId);
    at(seconds(20));
    await push();
    at(seconds(30));
    mocks.cancel.mockRejectedValueOnce(new Error("Workflow world unreachable"));
    await expect(
      reviewer().cancelSync({ syncId: analysis.syncId }),
    ).rejects.toThrow("Workflow world unreachable");
    expect(mocks.cancel).toHaveBeenCalledOnce();
    expect((await run(analysis.syncId))?.status).toBe("cancelled");
    const followUps = (await runs()).filter(({ id }) => id !== analysis.syncId);
    expect(followUps).toEqual([expect.objectContaining({ status: "queued" })]);
  });

  it("cancels a waiting run that has no workflow yet", async () => {
    const waiting = await push();
    await expect(
      reviewer().cancelSync({ syncId: waiting.syncId }),
    ).resolves.toEqual({ status: "cancelled" });
    expect(await run(waiting.syncId)).toMatchObject({
      status: "cancelled",
      deferredUntil: null,
    });
  });

  it("leaves a run that already ended as it ended", async () => {
    const ended = await insertRun({
      status: "completed",
      completedAt: T0,
      followUpRequestedAt: seconds(-30),
    });
    await expect(reviewer().cancelSync({ syncId: ended.id })).resolves.toEqual({
      status: "completed",
    });
    expect(await run(ended.id)).toMatchObject({
      status: "completed",
      followUpRequestedAt: seconds(-30),
    });
    expect(await runs()).toHaveLength(1);
  });
});

describe("catching up within a deadline", () => {
  it("stops recovery once its deadline has passed", async () => {
    await insertRun({
      status: "running",
      createdAt: new Date(T0.getTime() - 10 * 60_000),
      startedAt: new Date(T0.getTime() - 10 * 60_000),
    });
    await expect(
      recoverAbandonedPullRequestSyncs(
        db,
        { repositoryId: fixture.repositoryId },
        { deadline: Date.now() - 1 },
      ),
    ).resolves.toBe(0);
    expect((await runs())[0]?.status).toBe("running");
  });

  it("keeps maintenance due when its deadline passes before intake", async () => {
    await db
      .update(repositories)
      .set({ syncMaintenanceDueAt: seconds(-60) })
      .where(eq(repositories.id, fixture.repositoryId));
    await expect(
      maintainRepositoryAfterSync(
        db,
        {
          repositoryId: fixture.repositoryId,
          workspaceId: fixture.workspaceId,
        },
        { deadline: Date.now() - 1 },
      ),
    ).resolves.toEqual({ maintained: false });
    expect(mocks.cleanup).toHaveBeenCalledWith(
      expect.anything(),
      fixture.repositoryId,
      expect.any(Number),
    );
    expect(mocks.intake).not.toHaveBeenCalled();
    const repository = await db.query.repositories.findFirst({
      where: eq(repositories.id, fixture.repositoryId),
    });
    expect(repository?.syncMaintenanceDueAt).toEqual(seconds(-60));
    await db
      .update(repositories)
      .set({ syncMaintenanceDueAt: null })
      .where(eq(repositories.id, fixture.repositoryId));
  });

  it("reopens follow-ups oldest first past more than a page that keep failing", async () => {
    const otherWorkspaceId = await otherWorkspace();
    // Their workspace does not hold the repository, so opening them fails.
    const broken = [];
    for (let index = 0; index < 11; index++) {
      broken.push(
        await insertRun({
          workspaceId: otherWorkspaceId,
          status: "completed",
          completedAt: T0,
          followUpRequestedAt: seconds(-90 + index),
        }),
      );
    }
    const owed = await insertRun({
      status: "completed",
      completedAt: T0,
      followUpRequestedAt: seconds(-30),
    });
    await expect(
      reopenPendingFollowUps(db, { repositoryId: fixture.repositoryId }),
    ).resolves.toBe(1);
    expect((await run(owed.id))?.followUpRequestedAt).toBeNull();
    for (const [index, failing] of broken.entries()) {
      expect((await run(failing.id))?.followUpRequestedAt).toEqual(
        seconds(-90 + index),
      );
    }
    await db.delete(workspaces).where(eq(workspaces.id, otherWorkspaceId));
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
    expect(mocks.cleanup.mock.calls[0]?.[1]).toBe(fixture.repositoryId);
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
    await settleQuietly(db, second.id);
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

  it("is marked due even when the follow-up cannot be opened", async () => {
    const otherWorkspaceId = await otherWorkspace();
    // Its workspace does not hold the repository, so opening it fails.
    const ended = await insertRun({
      workspaceId: otherWorkspaceId,
      status: "cancelled",
      completedAt: T0,
      followUpRequestedAt: seconds(-30),
    });
    await settleQuietly(db, ended.id);
    expect(await maintenanceDueAt()).toEqual(T0);
    expect((await run(ended.id))?.followUpRequestedAt).toEqual(seconds(-30));
    await db.delete(workspaces).where(eq(workspaces.id, otherWorkspaceId));
  });

  it("waits for a retried run whose latest attempt is in flight", async () => {
    const firstAttempt = new Date(T0.getTime() - 2 * MAINTENANCE_IN_FLIGHT_MS);
    const [workflow] = await db
      .insert(workflowRuns)
      .values({
        workspaceId: fixture.workspaceId,
        providerRunId: `wrun_retry_${randomUUID()}`,
        kind: "sync_pull_request",
        status: "running",
        startedAt: seconds(-60),
      })
      .returning();
    await insertRun({
      status: "running",
      createdAt: firstAttempt,
      startedAt: firstAttempt,
      workflowRunId: workflow?.id,
    });
    const ended = await insertRun({ status: "completed", completedAt: T0 });
    await settleEndedPullRequestSync(db, ended.id, { maintain: "now" });
    expect(mocks.cleanup).not.toHaveBeenCalled();
    expect(mocks.intake).not.toHaveBeenCalled();
    await db
      .delete(syncRuns)
      .where(eq(syncRuns.repositoryId, fixture.repositoryId));
    await db
      .delete(workflowRuns)
      .where(eq(workflowRuns.id, workflow?.id ?? ""));
  });

  it("passes over repositories a run in flight still holds", async () => {
    const busy = Array.from({ length: 25 }, () => randomUUID());
    await db.insert(repositories).values(
      busy.map((id, index) => ({
        id,
        workspaceId: fixture.workspaceId,
        connectionId: fixture.connectionId,
        externalId: `coalescing-busy-${id}`,
        owner: "reviewduck",
        name: `coalescing-busy-${index}`,
        defaultBranch: "main",
        webUrl: `https://github.com/reviewduck/coalescing-busy-${index}`,
        syncMaintenanceDueAt: seconds(-3_600 + index),
      })),
    );
    await db.insert(syncRuns).values(
      busy.map((repositoryId) => ({
        workspaceId: fixture.workspaceId,
        repositoryId,
        pullRequestNumber: 1,
        status: "running" as const,
        startedAt: T0,
      })),
    );
    await db
      .update(repositories)
      .set({ syncMaintenanceDueAt: seconds(-60) })
      .where(eq(repositories.id, fixture.repositoryId));
    await maintainDueRepositories(db, { deadline: Date.now() + 60_000 });
    expect(await maintenanceDueAt()).toBeNull();
    expect(mocks.cleanup).toHaveBeenCalledWith(
      expect.anything(),
      fixture.repositoryId,
      expect.any(Number),
    );
    await db.delete(syncRuns).where(inArray(syncRuns.repositoryId, busy));
    await db.delete(repositories).where(inArray(repositories.id, busy));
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
    await expect(
      actual.syncPullRequest(db, fixture.repositoryId, NUMBER, {
        analyzeEnded: true,
      }),
    ).rejects.toThrow("Read past the ended pull request guard");
    await expect(
      actual.syncPullRequest(db, fixture.repositoryId, NUMBER),
    ).rejects.toBeInstanceOf(actual.PullRequestEndedError);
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

  it("recaptures the branch when a forced check starts a waiting run", async () => {
    const waiting = await check();
    await startRepositoryBranchSync(db, {
      workspaceId: fixture.workspaceId,
      monitorId: fixture.monitorId,
      force: true,
    });
    await expect(
      db.query.repositoryBranchSyncRuns.findFirst({
        where: eq(repositoryBranchSyncRuns.id, waiting.syncId),
      }),
    ).resolves.toMatchObject({ force: true, deferredUntil: null });
    expect(starts().captures).toBe(1);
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
