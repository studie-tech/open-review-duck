import { describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ getRun: vi.fn() }));
vi.mock("workflow/api", () => ({ getRun: mocks.getRun }));

import {
  runIsAbandoned,
  SYNC_RUN_MAX_SILENCE_MS,
  workflowRunLiveness,
} from "./recovery";

const now = new Date("2026-12-13T12:00:00Z");
/** Returns the instant the given number of minutes before the fixed now. */
const minutesAgo = (minutes: number) =>
  new Date(now.getTime() - minutes * 60_000);
const options = { now, maxSilenceMs: SYNC_RUN_MAX_SILENCE_MS };

describe("runIsAbandoned", () => {
  it("waits for a starter that still holds the start lease", async () => {
    await expect(
      runIsAbandoned(
        {
          providerRunId: null,
          workflowStartLeaseExpiresAt: new Date(now.getTime() + 10_000),
          lastActivityAt: minutesAgo(5),
        },
        options,
      ),
    ).resolves.toBe(false);
  });

  it("abandons an unlinked run once its start lease has lapsed", async () => {
    await expect(
      runIsAbandoned(
        {
          providerRunId: null,
          workflowStartLeaseExpiresAt: minutesAgo(1),
          lastActivityAt: minutesAgo(5),
        },
        options,
      ),
    ).resolves.toBe(true);
  });

  it("trusts the durable world while the run is recent", async () => {
    const liveness = vi.fn(async () => "alive" as const);
    await expect(
      runIsAbandoned(
        {
          providerRunId: "wrun_1",
          workflowStartLeaseExpiresAt: null,
          lastActivityAt: minutesAgo(30),
        },
        { ...options, liveness },
      ),
    ).resolves.toBe(false);
    expect(liveness).toHaveBeenCalledWith("wrun_1");
  });

  it("abandons a recent run whose durable workflow already ended", async () => {
    await expect(
      runIsAbandoned(
        {
          providerRunId: "wrun_1",
          workflowStartLeaseExpiresAt: null,
          lastActivityAt: minutesAgo(10),
        },
        { ...options, liveness: async () => "ended" },
      ),
    ).resolves.toBe(true);
  });

  it("keeps a recent run when the world cannot be reached", async () => {
    await expect(
      runIsAbandoned(
        {
          providerRunId: "wrun_1",
          workflowStartLeaseExpiresAt: null,
          lastActivityAt: minutesAgo(10),
        },
        { ...options, liveness: async () => "unknown" },
      ),
    ).resolves.toBe(false);
  });

  it("abandons a run silent past the bound even if the world calls it live", async () => {
    const liveness = vi.fn(async () => "alive" as const);
    await expect(
      runIsAbandoned(
        {
          providerRunId: "wrun_1",
          workflowStartLeaseExpiresAt: null,
          lastActivityAt: minutesAgo(121),
        },
        { ...options, liveness },
      ),
    ).resolves.toBe(true);
    expect(liveness).not.toHaveBeenCalled();
  });
});

describe("workflowRunLiveness", () => {
  it("maps durable run states onto liveness", async () => {
    for (const [status, expected] of [
      ["pending", "alive"],
      ["running", "alive"],
      ["completed", "ended"],
      ["failed", "ended"],
      ["cancelled", "ended"],
    ] as const) {
      mocks.getRun.mockReturnValueOnce({ status: Promise.resolve(status) });
      await expect(workflowRunLiveness("wrun_1")).resolves.toBe(expected);
    }
  });

  it("treats a missing run as ended and an unreachable world as unknown", async () => {
    const { WorkflowRunNotFoundError } = await import(
      "workflow/internal/errors"
    );
    mocks.getRun.mockReturnValueOnce({
      status: Promise.reject(new WorkflowRunNotFoundError("wrun_1")),
    });
    await expect(workflowRunLiveness("wrun_1")).resolves.toBe("ended");
    mocks.getRun.mockReturnValueOnce({
      status: Promise.reject(new Error("connection refused")),
    });
    await expect(workflowRunLiveness("wrun_1")).resolves.toBe("unknown");
  });
});
