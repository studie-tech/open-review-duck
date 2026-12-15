import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  sleep: vi.fn(),
  startIfDue: vi.fn(),
}));
vi.mock("workflow", () => ({ sleep: mocks.sleep }));
vi.mock("~/server/db", () => ({ db: {} }));
vi.mock("./service", () => ({ startDeferredSyncIfDue: mocks.startIfDue }));

import { deferredSyncStartWorkflow } from "./deferred-sync-start";

beforeEach(() => {
  vi.clearAllMocks();
  mocks.sleep.mockResolvedValue(undefined);
});

describe("deferred synchronization timer", () => {
  it("sleeps until each pushed-back start time and starts the run once", async () => {
    const first = Date.UTC(2026, 11, 15, 12, 3);
    const pushedBack = Date.UTC(2026, 11, 15, 12, 5);
    mocks.startIfDue
      .mockResolvedValueOnce({ syncId: "run", started: false, wakeAt: first })
      .mockResolvedValueOnce({
        syncId: "run",
        started: false,
        wakeAt: pushedBack,
      })
      .mockResolvedValueOnce({ syncId: "run", started: true });

    await expect(
      deferredSyncStartWorkflow("sync_pull_request", "run"),
    ).resolves.toEqual({ syncId: "run", started: true });

    expect(mocks.sleep.mock.calls.map(([until]) => until)).toEqual([
      new Date(first),
      new Date(pushedBack),
    ]);
    expect(mocks.startIfDue).toHaveBeenCalledTimes(3);
    expect(mocks.startIfDue).toHaveBeenLastCalledWith(
      {},
      { kind: "sync_pull_request", runId: "run", regardless: false },
    );
  });

  it("ends without sleeping when a reviewer already started the run", async () => {
    mocks.startIfDue.mockResolvedValueOnce({ syncId: "run", started: false });
    await deferredSyncStartWorkflow("sync_repository_branch", "run");
    expect(mocks.sleep).not.toHaveBeenCalled();
    expect(mocks.startIfDue).toHaveBeenCalledOnce();
  });

  it("starts a run that keeps being pushed back after a bounded history", async () => {
    mocks.startIfDue.mockImplementation(
      async (_db: unknown, input: { regardless: boolean }) =>
        input.regardless
          ? { syncId: "run", started: true }
          : { syncId: "run", started: false, wakeAt: Date.now() },
    );
    await expect(
      deferredSyncStartWorkflow("sync_pull_request", "run"),
    ).resolves.toEqual({ syncId: "run", started: true });
    expect(mocks.startIfDue).toHaveBeenLastCalledWith(
      {},
      { kind: "sync_pull_request", runId: "run", regardless: true },
    );
  });
});
