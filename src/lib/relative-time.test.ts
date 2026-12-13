// @vitest-environment jsdom

import { act, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  formatRelativeTime,
  RELATIVE_CLOCK_TICK_MS,
  useRelativeClock,
} from "~/lib/relative-time";

describe("formatRelativeTime", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("ages a timestamp against the provided clock, not the process clock", () => {
    vi.useFakeTimers();
    vi.setSystemTime(Date.parse("2026-08-31T18:00:00Z"));
    const fetchedAt = Date.parse("2026-08-21T12:20:00Z");
    const value = new Date("2026-08-14T12:20:00Z");

    expect(formatRelativeTime(value, fetchedAt)).toBe("7 days ago");
  });

  it("uses hours and minutes for nearer timestamps", () => {
    const now = Date.parse("2026-08-21T12:20:00Z");

    expect(formatRelativeTime(new Date("2026-08-21T10:20:00Z"), now)).toBe(
      "2 hours ago",
    );
    expect(formatRelativeTime(new Date("2026-08-21T12:05:00Z"), now)).toBe(
      "15 minutes ago",
    );
  });

  it("keeps fetchedAt until mount, then uses the client clock", () => {
    vi.useFakeTimers();
    vi.setSystemTime(Date.parse("2026-08-31T18:00:00Z"));
    const fetchedAt = Date.parse("2026-08-21T12:20:00Z");

    const { result } = renderHook(() => useRelativeClock(fetchedAt));

    expect(result.current).toBe(Date.parse("2026-08-31T18:00:00Z"));
  });

  it("keeps ageing while the page stays idle", () => {
    vi.useFakeTimers();
    const start = Date.parse("2026-08-31T18:00:00Z");
    vi.setSystemTime(start);
    const checkedAt = new Date(start - 1_000);

    const { result, unmount } = renderHook(() =>
      formatRelativeTime(checkedAt, useRelativeClock(start)),
    );
    expect(result.current).toBe("1 second ago");

    act(() => {
      vi.advanceTimersByTime(RELATIVE_CLOCK_TICK_MS * 6);
    });
    expect(result.current).toBe("1 minute ago");

    unmount();
    expect(vi.getTimerCount()).toBe(0);
  });
});
