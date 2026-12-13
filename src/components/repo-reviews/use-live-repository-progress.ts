import { useEffect } from "react";
import {
  hasActiveRepositoryWork,
  mergeRepositoryRunProgress,
} from "~/lib/repository-run-progress";
import { api, type RouterOutputs } from "~/trpc/react";

type Monitors = RouterOutputs["repoReviews"]["list"];

/** How often in-flight syncs and runs are re-read through the narrow query. */
export const REPOSITORY_PROGRESS_POLL_MS = 1_500;

/**
 * Follows in-flight repository syncs and runs without re-reading the list.
 *
 * `list` aggregates the review progress of every monitored snapshot, so it is
 * read once when work starts or ends. Progress in between comes from the
 * narrow `runProgress` read and is folded into the cached list, and polling
 * stops as soon as that read reports nothing in flight.
 */
export function useLiveRepositoryProgress(monitors: Monitors) {
  const utils = api.useUtils();
  const active = hasActiveRepositoryWork(monitors);
  const { data: live } = api.repoReviews.runProgress.useQuery(undefined, {
    enabled: active,
    refetchInterval: active ? REPOSITORY_PROGRESS_POLL_MS : false,
  });
  useEffect(() => {
    if (!live) return;
    const cached = utils.repoReviews.list.getData();
    if (!cached) return;
    const liveSyncByMonitor = new Map(
      live.map(({ monitorId, activeSync }) => [monitorId, activeSync]),
    );
    // A sync that ended may have published a snapshot or recorded a failure,
    // and only the list carries either.
    const syncEnded = cached.some(
      ({ id, activeSync }) => activeSync && !liveSyncByMonitor.get(id),
    );
    utils.repoReviews.list.setData(undefined, (current) =>
      current ? mergeRepositoryRunProgress(current, live) : current,
    );
    if (syncEnded) void utils.repoReviews.list.invalidate();
  }, [live, utils]);
}
