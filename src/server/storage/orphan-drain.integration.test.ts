import { eq, sql } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { rateLimits } from "@/drizzle/schema";
import { db } from "~/server/db";

const mocks = vi.hoisted(() => ({
  start: vi.fn(),
  prune: vi.fn(),
}));
vi.mock("workflow", () => ({ sleep: vi.fn() }));
vi.mock("workflow/api", () => ({ start: mocks.start }));
vi.mock("./source-blobs", () => ({ pruneAllOrphanSourceBlobs: mocks.prune }));

import {
  pruneOrphanSourceBlobsAndDrain,
  startOrphanDrain,
} from "~/server/workflows/orphan-drain-start";
import {
  claimOrphanDrain,
  ORPHAN_DRAIN_LEASE_KEY,
  sweepForOrphanDrain,
} from "./orphan-drain";

/** Reads the drain lease: the generation owning it and whether it is live. */
async function lease() {
  const { rows } = await db.execute<{ generation: number; live: boolean }>(
    sql`select count as generation, "expiresAt" > now() as live from open_review_duck_rate_limit where key = ${ORPHAN_DRAIN_LEASE_KEY}`,
  );
  return rows[0];
}

/** Lets the current lease run out, as it does when its drain died. */
async function expireLease() {
  await db
    .update(rateLimits)
    .set({ expiresAt: sql`now() - interval '1 second'` })
    .where(eq(rateLimits.key, ORPHAN_DRAIN_LEASE_KEY));
}

beforeEach(async () => {
  vi.clearAllMocks();
  mocks.start.mockResolvedValue({ runId: "drain" });
  await db.delete(rateLimits).where(eq(rateLimits.key, ORPHAN_DRAIN_LEASE_KEY));
});

afterEach(async () => {
  await db.delete(rateLimits).where(eq(rateLimits.key, ORPHAN_DRAIN_LEASE_KEY));
});

describe("starting the orphan source drain", () => {
  it("starts one drain however many sweeps ask at once", async () => {
    const started = await Promise.all(
      Array.from({ length: 8 }, () => startOrphanDrain(db)),
    );

    expect(started.filter(Boolean)).toHaveLength(1);
    expect(mocks.start).toHaveBeenCalledOnce();
    const [[, [generation]]] = mocks.start.mock.calls as [[unknown, [number]]];
    expect(await lease()).toEqual({ generation, live: true });
    expect(await startOrphanDrain(db)).toBe(false);
    expect(mocks.start).toHaveBeenCalledOnce();
  });

  it("starts a new drain once the running one stopped or died", async () => {
    expect(await startOrphanDrain(db)).toBe(true);
    await expireLease();
    expect(await startOrphanDrain(db)).toBe(true);
    expect(mocks.start).toHaveBeenCalledTimes(2);
    const [[, [first]], [, [second]]] = mocks.start.mock.calls as [
      [unknown, [number]],
      [unknown, [number]],
    ];
    expect(second).not.toBe(first);
    // The drain that lost its lease stops without sweeping.
    expect(await sweepForOrphanDrain(db, first, { last: false })).toEqual({
      deleted: 0,
      more: false,
    });
    expect(mocks.prune).not.toHaveBeenCalled();
    expect(await lease()).toEqual({ generation: second, live: true });
  });

  it("gives the lease back when the drain cannot start", async () => {
    mocks.start.mockRejectedValueOnce(new Error("no workflow runtime"));
    await expect(startOrphanDrain(db)).rejects.toThrow("no workflow runtime");
    expect(await lease()).toBeUndefined();
    expect(await startOrphanDrain(db)).toBe(true);
  });

  it("starts a drain only after a sweep that left work behind", async () => {
    mocks.prune.mockResolvedValueOnce({ deleted: 2, more: false });
    expect(await pruneOrphanSourceBlobsAndDrain(db)).toEqual({
      deleted: 2,
      more: false,
    });
    expect(mocks.start).not.toHaveBeenCalled();

    mocks.prune.mockResolvedValueOnce({ deleted: 5, more: true });
    expect(await pruneOrphanSourceBlobsAndDrain(db)).toEqual({
      deleted: 5,
      more: true,
    });
    expect(mocks.start).toHaveBeenCalledOnce();
  });
});

describe("an orphan source drain sweep", () => {
  it("keeps the lease while work remains and gives it up once none does", async () => {
    const generation = await claimOrphanDrain(db);
    if (generation === undefined) throw new Error("The lease was taken");
    mocks.prune.mockResolvedValueOnce({ deleted: 3, more: true });
    expect(await sweepForOrphanDrain(db, generation, { last: false })).toEqual({
      deleted: 3,
      more: true,
    });
    expect(await lease()).toEqual({ generation, live: true });
    // A sweep in the meantime finds the drain running.
    expect(await claimOrphanDrain(db)).toBeUndefined();

    mocks.prune.mockResolvedValueOnce({ deleted: 1, more: false });
    expect(await sweepForOrphanDrain(db, generation, { last: false })).toEqual({
      deleted: 1,
      more: false,
    });
    expect(await lease()).toBeUndefined();
  });

  it("gives the lease up after the last sweep even with work left", async () => {
    const generation = await claimOrphanDrain(db);
    if (generation === undefined) throw new Error("The lease was taken");
    mocks.prune.mockResolvedValueOnce({ deleted: 3, more: true });
    expect(await sweepForOrphanDrain(db, generation, { last: true })).toEqual({
      deleted: 3,
      more: false,
    });
    expect(await lease()).toBeUndefined();
    expect(await claimOrphanDrain(db)).toEqual(expect.any(Number));
  });
});
