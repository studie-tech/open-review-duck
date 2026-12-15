import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  sleep: vi.fn(),
  sweep: vi.fn(),
}));
vi.mock("workflow", () => ({ sleep: mocks.sleep }));
vi.mock("~/server/db", () => ({ db: {} }));
vi.mock("~/server/sync/retention-drain", () => ({
  sweepForRetentionDrain: mocks.sweep,
}));

import {
  RETENTION_DRAIN_MAX_SWEEPS,
  retentionDrainWorkflow,
} from "./retention-drain";

beforeEach(() => {
  vi.clearAllMocks();
  mocks.sleep.mockResolvedValue(undefined);
});

describe("retention drain", () => {
  it("sweeps with a pause in between until a sweep leaves nothing behind", async () => {
    mocks.sweep
      .mockResolvedValueOnce({ deleted: 4, more: true })
      .mockResolvedValueOnce({ deleted: 3, more: true })
      .mockResolvedValueOnce({ deleted: 1, more: false });

    await expect(retentionDrainWorkflow(7)).resolves.toEqual({
      sweeps: 3,
      deleted: 8,
    });

    expect(mocks.sleep.mock.calls).toEqual([["2m"], ["2m"]]);
    expect(mocks.sweep.mock.calls).toEqual([
      [{}, 7, { last: false }],
      [{}, 7, { last: false }],
      [{}, 7, { last: false }],
    ]);
  });

  it("stops at once when the first sweep finds no work or the lease is gone", async () => {
    mocks.sweep.mockResolvedValueOnce({ deleted: 0, more: false });
    await expect(retentionDrainWorkflow(7)).resolves.toEqual({
      sweeps: 1,
      deleted: 0,
    });
    expect(mocks.sleep).not.toHaveBeenCalled();
  });

  it("stops after its last sweep while work remains", async () => {
    mocks.sweep.mockImplementation(
      async (_db: unknown, _generation: number, { last }: { last: boolean }) =>
        // The last sweep gives the lease up and reports nothing left.
        ({ deleted: 1, more: !last }),
    );

    await expect(retentionDrainWorkflow(7)).resolves.toEqual({
      sweeps: RETENTION_DRAIN_MAX_SWEEPS,
      deleted: RETENTION_DRAIN_MAX_SWEEPS,
    });

    expect(mocks.sweep).toHaveBeenCalledTimes(RETENTION_DRAIN_MAX_SWEEPS);
    expect(mocks.sweep).toHaveBeenLastCalledWith({}, 7, { last: true });
    expect(
      mocks.sweep.mock.calls.filter(([, , { last }]) => last),
    ).toHaveLength(1);
    expect(mocks.sleep).toHaveBeenCalledTimes(RETENTION_DRAIN_MAX_SWEEPS - 1);
  });
});
