import { useEffect } from "react";
import {
  hasActiveRepositoryWork,
  mergeRepositoryRunProgress,
} from "~/lib/repository-run-progress";
import { api, type RouterOutputs } from "~/trpc/react";

type Monitors = RouterOutputs["repoReviews"]["list"];

/** How often in-flight syncs and runs are re-read through the narrow query. */
export const REPOSITORY_PROGRESS_POLL_MS = 1_500;

type Sync = { id: string } | null | undefined;

/** Reports whether a cached sync has ended or been replaced by a newer one. */
function syncEnded(cachedSync: Sync, liveSync: Sync) {
  return Boolean(cachedSync) && (!liveSync || liveSync.id !== cachedSync?.id);
}

/**
 * Follows in-flight repository syncs and runs without re-reading the list.
 *
 * `list` aggregates the review progress of every monitored snapshot, so it is
 * read once when work starts or ends. Progress in between comes from the
 * narrow `runProgress` read and is folded into the cached list, and polling
 * stops as soon as the list no longer shows anything in flight.
 *
 * `listUpdatedAt` is when the list was last read: a progress read older than
 * that describes a state the list has already moved past and is ignored.
 */
export function useLiveRepositoryProgress(
  monitors: Monitors,
  listUpdatedAt: number,
) {
  const utils = api.useUtils();
  const active = hasActiveRepositoryWork(monitors);
  const { data: live, dataUpdatedAt } = api.repoReviews.runProgress.useQuery(
    undefined,
    {
      enabled: active,
      refetchInterval: active ? REPOSITORY_PROGRESS_POLL_MS : false,
    },
  );
  // Runs after every successful read, not only when its payload changes: a
  // sync can finish before any read observed it, leaving an unchanged payload.
  useEffect(() => {
    if (!live || !dataUpdatedAt || dataUpdatedAt < listUpdatedAt) return;
    const cached = utils.repoReviews.list.getData();
    if (!cached) return;
    const cachedSyncByMonitor = new Map(
      cached.map(({ id, activeSync }) => [id, activeSync]),
    );
    const liveSyncByMonitor = new Map(
      live.map(({ monitorId, activeSync }) => [monitorId, activeSync]),
    );
    const anySyncEnded = cached.some(({ id, activeSync }) =>
      syncEnded(activeSync, liveSyncByMonitor.get(id)),
    );
    // A sync that ended, or was replaced by a newer one, may have published a
    // snapshot or recorded a failure, and only the list carries either. Its
    // cached sync stays until the list is read again, which keeps the read
    // retried until it succeeds.
    const resolved = live.map((row) => {
      const cachedSync = cachedSyncByMonitor.get(row.monitorId);
      return cachedSync && syncEnded(cachedSync, row.activeSync)
        ? { ...row, activeSync: cachedSync }
        : row;
    });
    utils.repoReviews.list.setData(undefined, (current) =>
      current ? mergeRepositoryRunProgress(current, resolved) : current,
    );
    if (anySyncEnded) {
      void utils.repoReviews.list.invalidate(undefined, undefined, {
        cancelRefetch: false,
      });
    }
  }, [live, dataUpdatedAt, listUpdatedAt, utils]);
}
