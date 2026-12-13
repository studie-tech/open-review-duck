// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { scheduleWhileVisible } from "./visible-schedule";

let visibility: DocumentVisibilityState = "visible";

/** Changes the document visibility and notifies listeners like a tab switch. */
function setVisibility(next: DocumentVisibilityState) {
  visibility = next;
  document.dispatchEvent(new Event("visibilitychange"));
}

beforeEach(() => {
  vi.useFakeTimers();
  visibility = "visible";
  vi.spyOn(document, "visibilityState", "get").mockImplementation(
    () => visibility,
  );
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const options = { intervalMs: 5 * 60_000, minReturnGapMs: 60_000 };

describe("scheduleWhileVisible", () => {
  it("runs immediately and on every interval while the page is visible", () => {
    const task = vi.fn();
    const stop = scheduleWhileVisible(task, options);

    expect(task).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(10 * 60_000);
    expect(task).toHaveBeenCalledTimes(3);

    stop();
    vi.advanceTimersByTime(10 * 60_000);
    expect(task).toHaveBeenCalledTimes(3);
  });

  it("skips interval ticks while the page is hidden", () => {
    const task = vi.fn();
    const stop = scheduleWhileVisible(task, options);

    setVisibility("hidden");
    vi.advanceTimersByTime(60 * 60_000);
    expect(task).toHaveBeenCalledTimes(1);

    stop();
  });

  it("catches up when a hidden page becomes visible after the gap", () => {
    const task = vi.fn();
    const stop = scheduleWhileVisible(task, options);

    setVisibility("hidden");
    vi.advanceTimersByTime(30_000);
    setVisibility("visible");
    expect(task).toHaveBeenCalledTimes(1);

    setVisibility("hidden");
    vi.advanceTimersByTime(60_000);
    setVisibility("visible");
    expect(task).toHaveBeenCalledTimes(2);

    stop();
  });

  it("waits for the page to become visible before the first run", () => {
    visibility = "hidden";
    const task = vi.fn();
    const stop = scheduleWhileVisible(task, options);

    expect(task).not.toHaveBeenCalled();
    setVisibility("visible");
    expect(task).toHaveBeenCalledTimes(1);

    stop();
  });

  it("does not repeat a recent run when the window regains focus", () => {
    const task = vi.fn();
    const stop = scheduleWhileVisible(task, options);

    window.dispatchEvent(new Event("focus"));
    expect(task).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(60_000);
    window.dispatchEvent(new Event("focus"));
    expect(task).toHaveBeenCalledTimes(2);

    stop();
  });
});
