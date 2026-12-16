import { eq, inArray, sql } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { rateLimits } from "@/drizzle/schema";
import { db } from "~/server/db";

const mocks = vi.hoisted(() => ({ start: vi.fn() }));
vi.mock("workflow", () => ({ sleep: vi.fn() }));
vi.mock("workflow/api", () => ({ start: mocks.start }));

import { startUnitStorageBackfill } from "./unit-storage-backfill-start";

const START_KEY = "unit-storage-backfill:start";
const LEASE_KEY = "unit-storage-backfill";

/** Whether any snapshot in the test database still waits for the backfill. */
async function snapshotsWait() {
  const { rows } = await db.execute<{ waiting: boolean }>(
    sql`select exists (select 1 from open_review_duck_review_snapshot where "unitStorage" = 1) as waiting`,
  );
  return rows[0]?.waiting ?? false;
}

/** Removes the start turn and the backfill lease. */
async function reset() {
  await db
    .delete(rateLimits)
    .where(inArray(rateLimits.key, [START_KEY, LEASE_KEY]));
}

beforeEach(async () => {
  vi.clearAllMocks();
  mocks.start.mockResolvedValue({ runId: "backfill" });
  await reset();
});

afterEach(reset);

describe("starting the unit storage backfill after a sync", () => {
  it("starts at most one backfill however many syncs ask at once", async () => {
    const started = await Promise.all(
      Array.from({ length: 8 }, () => startUnitStorageBackfill(db)),
    );

    const expected = (await snapshotsWait()) ? 1 : 0;
    expect(started.filter(Boolean)).toHaveLength(expected);
    expect(mocks.start).toHaveBeenCalledTimes(expected);
  });

  it("does not look again until its interval has passed", async () => {
    await startUnitStorageBackfill(db);
    await db.delete(rateLimits).where(eq(rateLimits.key, LEASE_KEY));
    mocks.start.mockClear();

    expect(await startUnitStorageBackfill(db)).toBe(false);
    expect(mocks.start).not.toHaveBeenCalled();

    await db
      .update(rateLimits)
      .set({ expiresAt: sql`now() - interval '1 second'` })
      .where(eq(rateLimits.key, START_KEY));
    expect(await startUnitStorageBackfill(db)).toBe(await snapshotsWait());
  });

  it("leaves a running backfill alone", async () => {
    await db.insert(rateLimits).values({
      key: LEASE_KEY,
      count: 1_000_000_000,
      expiresAt: sql`now() + interval '5 minutes'`,
    });

    expect(await startUnitStorageBackfill(db)).toBe(false);
    expect(mocks.start).not.toHaveBeenCalled();
  });

  it("gives the lease back when the workflow cannot start", async () => {
    if (!(await snapshotsWait())) return;
    mocks.start.mockRejectedValueOnce(new Error("unavailable"));

    await expect(startUnitStorageBackfill(db)).rejects.toThrow("unavailable");
    const { rows } = await db.execute<{ live: boolean }>(
      sql`select "expiresAt" > now() as live from open_review_duck_rate_limit where key = ${LEASE_KEY}`,
    );
    expect(rows[0]?.live ?? false).toBe(false);
  });
});
