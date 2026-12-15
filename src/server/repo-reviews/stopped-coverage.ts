/**
 * The failure classes the run gate gives a file it stops because the run as a
 * whole ran out of time, tool calls or budget, rather than because of the file.
 */
const RUN_STOP_FAILURE_CLASSES: ReadonlySet<string> = new Set([
  "cancelled",
  "timeout",
  "tool_limit",
  "budget",
]);

/**
 * Separates files a stopped run never reached from files that failed.
 *
 * Cancelling a run, or a run reaching its time or budget limit, closes every
 * file still waiting as `failed`, so a run stopped early would otherwise read
 * as hundreds of errors. A failed file counts as not reviewed when it was
 * cancelled, or when its agent never took a single turn because the run was
 * stopped: the run was cancelled, or the gate closed the file for a run-wide
 * limit. A file that failed for a reason of its own stays a failure, whether
 * or not its agent got to a first turn.
 */
export function splitStoppedCoverage<
  Payload extends {
    status: string;
    coverage: { failed: number };
    items: ReadonlyArray<{
      id: string;
      state: string;
      failureClass: string | null;
    }>;
  },
>(
  payload: Payload,
  startedItemIds: ReadonlySet<string>,
): Omit<Payload, "items" | "coverage"> & {
  items: Array<Payload["items"][number] & { notReviewed: boolean }>;
  coverage: Payload["coverage"] & { notReviewed: number };
} {
  const runCancelled = payload.status === "cancelled";
  const items = payload.items.map((item) => {
    const neverStarted = !startedItemIds.has(item.id);
    const stoppedByRun =
      runCancelled || RUN_STOP_FAILURE_CLASSES.has(item.failureClass ?? "");
    return {
      ...item,
      notReviewed:
        item.state === "failed" &&
        (item.failureClass === "cancelled" || (neverStarted && stoppedByRun)),
    };
  });
  const notReviewed = items.filter((item) => item.notReviewed).length;
  return {
    ...payload,
    items,
    coverage: {
      ...payload.coverage,
      failed: payload.coverage.failed - notReviewed,
      notReviewed,
    },
  };
}
