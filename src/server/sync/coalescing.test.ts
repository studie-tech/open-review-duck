import { describe, expect, it } from "vitest";
import {
  deferredStart,
  FOLLOW_UPS_AT_QUIET_PERIOD,
  followUpQuietMs,
  SYNC_MAX_DEFERRAL_MS,
  SYNC_QUIET_PERIOD_MS,
} from "./coalescing";

describe("follow-up waits", () => {
  it("waits the quiet period for the first follow-ups in a row", () => {
    expect(followUpQuietMs(1)).toBe(SYNC_QUIET_PERIOD_MS);
    expect(followUpQuietMs(FOLLOW_UPS_AT_QUIET_PERIOD)).toBe(
      SYNC_QUIET_PERIOD_MS,
    );
  });

  it("doubles the wait with each further follow-up up to the longest wait", () => {
    expect(followUpQuietMs(FOLLOW_UPS_AT_QUIET_PERIOD + 1)).toBe(
      2 * SYNC_QUIET_PERIOD_MS,
    );
    expect(followUpQuietMs(FOLLOW_UPS_AT_QUIET_PERIOD + 2)).toBe(
      Math.min(4 * SYNC_QUIET_PERIOD_MS, SYNC_MAX_DEFERRAL_MS),
    );
    expect(followUpQuietMs(100)).toBe(SYNC_MAX_DEFERRAL_MS);
  });

  it("waits the given period after the request, bounded by the longest wait", () => {
    const openedAt = new Date("2026-12-01T00:00:00Z");
    expect(
      deferredStart({ openedAt, requestedAt: openedAt, quietMs: 60_000 }),
    ).toEqual(new Date(openedAt.getTime() + 60_000));
    expect(
      deferredStart({
        openedAt,
        requestedAt: openedAt,
        quietMs: SYNC_MAX_DEFERRAL_MS * 2,
      }),
    ).toEqual(new Date(openedAt.getTime() + SYNC_MAX_DEFERRAL_MS));
  });
});
