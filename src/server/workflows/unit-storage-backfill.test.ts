import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  sleep: vi.fn(),
  start: vi.fn(),
  sweep: vi.fn(),
  backfill: vi.fn(),
  claim: vi.fn(),
  renew: vi.fn(),
  release: vi.fn(),
}));
vi.mock("workflow", () => ({ sleep: mocks.sleep }));
vi.mock("workflow/api", () => ({ start: mocks.start }));
vi.mock("~/server/db", () => ({ db: {} }));
vi.mock("~/server/sync/unit-storage-backfill", () => ({
  UNIT_STORAGE_BACKFILL_PHASES: ["concepts", "units", "graphs", "reviewKeys"],
  sweepForUnitStorageBackfill: mocks.sweep,
  backfillUnitStorage: mocks.backfill,
  unitStorageBackfillLease: {
    claim: mocks.claim,
    renew: mocks.renew,
    release: mocks.release,
  },
}));

import {
  UNIT_STORAGE_BACKFILL_MAX_SWEEPS,
  unitStorageBackfillWorkflow,
} from "./unit-storage-backfill";
import { backfillUnitStorageAndContinue } from "./unit-storage-backfill-start";

/** A sweep's outcome with nothing done. */
const idle = {
  snapshots: 0,
  versions: 0,
  graphs: 0,
  reviewKeys: 0,
  setAside: 0,
  more: false,
};

beforeEach(() => {
  vi.clearAllMocks();
  mocks.sleep.mockResolvedValue(undefined);
  mocks.start.mockResolvedValue({ runId: "backfill" });
  mocks.renew.mockResolvedValue(true);
  mocks.release.mockResolvedValue(undefined);
});

describe("unit storage backfill workflow", () => {
  it("sweeps with a pause in between until a sweep leaves nothing behind", async () => {
    mocks.sweep
      .mockResolvedValueOnce({ ...idle, snapshots: 3, graphs: 1, more: true })
      .mockResolvedValueOnce({ ...idle, snapshots: 2, more: true })
      .mockResolvedValueOnce({ ...idle, graphs: 2 });

    await expect(unitStorageBackfillWorkflow(7)).resolves.toEqual({
      sweeps: 3,
      snapshots: 5,
      graphs: 3,
    });
    expect(mocks.sleep.mock.calls).toEqual([["30s"], ["30s"]]);
    expect(mocks.sweep.mock.calls).toEqual([
      [{}, 7, { last: false }],
      [{}, 7, { last: false }],
      [{}, 7, { last: false }],
    ]);
  });

  it("stops after its last sweep while work remains", async () => {
    mocks.sweep.mockImplementation(
      async (
        _db: unknown,
        _generation: number,
        { last }: { last: boolean },
      ) => ({ ...idle, snapshots: 1, more: !last }),
    );

    await expect(unitStorageBackfillWorkflow(7)).resolves.toEqual({
      sweeps: UNIT_STORAGE_BACKFILL_MAX_SWEEPS,
      snapshots: UNIT_STORAGE_BACKFILL_MAX_SWEEPS,
      graphs: 0,
    });
    expect(mocks.sweep).toHaveBeenLastCalledWith({}, 7, { last: true });
  });
});

describe("starting the unit storage backfill", () => {
  it("leaves a running backfill alone", async () => {
    mocks.claim.mockResolvedValue(undefined);

    await expect(
      backfillUnitStorageAndContinue({} as never, 1),
    ).resolves.toEqual({ running: true });
    expect(mocks.backfill).not.toHaveBeenCalled();
    expect(mocks.release).not.toHaveBeenCalled();
  });

  it("gives the lease up when one sweep finishes the work", async () => {
    mocks.claim.mockResolvedValue(4);
    mocks.backfill.mockResolvedValue({ ...idle, snapshots: 2 });

    await expect(
      backfillUnitStorageAndContinue({} as never, 1),
    ).resolves.toEqual({ ...idle, snapshots: 2, continuing: false });
    expect(mocks.backfill).toHaveBeenCalledWith({}, 1, {
      phases: ["concepts", "units", "graphs", "reviewKeys"],
      leaseGeneration: 4,
    });
    expect(mocks.start).not.toHaveBeenCalled();
    expect(mocks.release).toHaveBeenCalledWith({}, 4);
  });

  it("hands work left behind and the lease to the workflow", async () => {
    mocks.claim.mockResolvedValue(4);
    mocks.backfill.mockResolvedValue({ ...idle, snapshots: 1, more: true });

    await expect(
      backfillUnitStorageAndContinue({} as never, 1),
    ).resolves.toEqual({ ...idle, snapshots: 1, more: true, continuing: true });
    expect(mocks.start).toHaveBeenCalledWith(unitStorageBackfillWorkflow, [4]);
    expect(mocks.release).not.toHaveBeenCalled();
  });

  it("gives the lease up when the workflow cannot start", async () => {
    mocks.claim.mockResolvedValue(4);
    mocks.backfill.mockResolvedValue({ ...idle, more: true });
    mocks.start.mockRejectedValue(new Error("offline"));
    const error = vi.spyOn(console, "error").mockImplementation(() => {});

    await expect(
      backfillUnitStorageAndContinue({} as never, 1),
    ).resolves.toEqual({ ...idle, more: true, continuing: false });
    expect(mocks.release).toHaveBeenCalledWith({}, 4);
    error.mockRestore();
  });

  it("gives the lease up when the sweep fails", async () => {
    mocks.claim.mockResolvedValue(4);
    mocks.backfill.mockRejectedValue(new Error("database gone"));

    await expect(
      backfillUnitStorageAndContinue({} as never, 1),
    ).rejects.toThrow("database gone");
    expect(mocks.release).toHaveBeenCalledWith({}, 4);
  });
});
