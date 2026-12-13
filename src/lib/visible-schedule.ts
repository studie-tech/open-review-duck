export interface VisibleScheduleOptions {
  /** Delay between runs while the page stays visible. */
  intervalMs: number;
  /** Shortest gap between a previous run and one triggered by returning to the page. */
  minReturnGapMs: number;
  /** Clock used to measure gaps between runs. */
  now?: () => number;
}

/**
 * Runs a task while the page is visible: right away, on a fixed interval, and
 * when the reader returns to the page after the previous run has gone stale.
 *
 * Ticks that fall while the document is hidden are skipped, so background tabs
 * stay quiet until somebody looks at them again. Returns a cleanup function.
 */
export function scheduleWhileVisible(
  task: () => void,
  { intervalMs, minReturnGapMs, now = Date.now }: VisibleScheduleOptions,
) {
  let lastRunAt: number | undefined;
  /** Checks whether somebody can currently see the page. */
  const visible = () => document.visibilityState !== "hidden";

  /** Runs the task and remembers when it ran. */
  const run = () => {
    lastRunAt = now();
    task();
  };

  /** Runs on return to the page unless a recent run still covers it. */
  const runOnReturn = () => {
    if (!visible()) return;
    if (lastRunAt !== undefined && now() - lastRunAt < minReturnGapMs) return;
    run();
  };

  /** Runs a scheduled tick only when somebody can see the page. */
  const runOnTick = () => {
    if (visible()) run();
  };

  if (visible()) run();
  document.addEventListener("visibilitychange", runOnReturn);
  window.addEventListener("focus", runOnReturn);
  const interval = window.setInterval(runOnTick, intervalMs);

  return () => {
    document.removeEventListener("visibilitychange", runOnReturn);
    window.removeEventListener("focus", runOnReturn);
    window.clearInterval(interval);
  };
}
