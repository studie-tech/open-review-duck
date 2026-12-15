/**
 * Separates files a stopped run never reached from files that failed.
 *
 * Cancelling a run, or a run reaching its time or budget limit, closes every
 * file still waiting as `failed`, so a run stopped early would otherwise read
 * as hundreds of errors. A failed file counts as not reviewed when it was
 * cancelled, or when its agent never took a single turn; everything else that
 * failed is a genuine failure and stays one.
 */
export function splitStoppedCoverage<
  Payload extends {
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
  const items = payload.items.map((item) => ({
    ...item,
    notReviewed:
      item.state === "failed" &&
      (item.failureClass === "cancelled" || !startedItemIds.has(item.id)),
  }));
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
