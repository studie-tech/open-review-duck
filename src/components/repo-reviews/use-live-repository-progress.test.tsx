// @vitest-environment jsdom

import { renderHook } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useLiveRepositoryProgress } from "./use-live-repository-progress";

const mocks = vi.hoisted(() => ({
  live: undefined as unknown,
  dataUpdatedAt: 0,
  cached: undefined as unknown,
  useQuery: vi.fn(),
  invalidate: vi.fn(),
  setData: vi.fn(),
}));

vi.mock("~/trpc/react", () => ({
  api: {
    useUtils: () => ({
      repoReviews: {
        list: {
          getData: () => mocks.cached,
          setData: mocks.setData,
          invalidate: mocks.invalidate,
        },
      },
    }),
    repoReviews: {
      runProgress: {
        useQuery: (input: undefined, options: unknown) => {
          mocks.useQuery(input, options);
          return { data: mocks.live, dataUpdatedAt: mocks.dataUpdatedAt };
        },
      },
    },
  },
}));

/** Builds one cached monitor row with only the fields progress reads. */
function monitor(activeSync: { id?: string; progress: number } | null) {
  return {
    id: "monitor-1",
    snapshot: { id: "snapshot-1" },
    activeSync,
    latestCodeRun: null,
    latestComplianceRun: null,
  };
}

type Monitors = Parameters<typeof useLiveRepositoryProgress>[0];

beforeEach(() => {
  mocks.useQuery.mockReset();
  mocks.invalidate.mockReset();
  mocks.setData.mockReset();
  mocks.live = undefined;
  mocks.dataUpdatedAt = 0;
  mocks.cached = undefined;
});

/** Applies the last cache update the hook made to the given cached list. */
function lastUpdate(cached: unknown) {
  const updater = mocks.setData.mock.lastCall?.[1] as
    | ((current: unknown) => unknown)
    | undefined;
  if (!updater) throw new Error("The cached list was not updated");
  return updater(cached) as ReturnType<typeof monitor>[];
}

/** Builds one progress row for the cached monitor. */
function progress(activeSync: { id?: string; progress: number } | null) {
  return {
    monitorId: "monitor-1",
    snapshotId: "snapshot-1",
    activeSync,
    latestCodeRun: null,
    latestComplianceRun: null,
  };
}

describe("useLiveRepositoryProgress", () => {
  it("does not poll when no monitor is syncing or running a review", () => {
    renderHook(() =>
      useLiveRepositoryProgress([monitor(null)] as unknown as Monitors, 0),
    );
    expect(mocks.useQuery).toHaveBeenLastCalledWith(undefined, {
      enabled: false,
      refetchInterval: false,
    });
  });

  it("polls the narrow read while a sync runs and reloads the list once it ends", () => {
    const syncing = [monitor({ progress: 88 })];
    mocks.cached = syncing;
    mocks.live = [progress(null)];
    mocks.dataUpdatedAt = 1;
    renderHook(() =>
      useLiveRepositoryProgress(syncing as unknown as Monitors, 0),
    );
    expect(mocks.useQuery).toHaveBeenLastCalledWith(undefined, {
      enabled: true,
      refetchInterval: 1_500,
    });
    // The finished sync stays shown until the reloaded list replaces it.
    expect(lastUpdate(syncing)[0]?.activeSync).toEqual({ progress: 88 });
    expect(mocks.invalidate).toHaveBeenCalledTimes(1);
    expect(mocks.invalidate).toHaveBeenCalledWith(undefined, undefined, {
      cancelRefetch: false,
    });
  });

  it("retries the list reload on every read until the list shows the sync ended", () => {
    const syncing = [monitor({ progress: 88 })];
    mocks.cached = syncing;
    mocks.live = [progress(null)];
    mocks.dataUpdatedAt = 1;
    const { rerender } = renderHook(() =>
      useLiveRepositoryProgress(syncing as unknown as Monitors, 0),
    );
    // The same payload read again keeps its identity but is a new read.
    mocks.dataUpdatedAt = 2;
    rerender();
    expect(mocks.invalidate).toHaveBeenCalledTimes(2);

    mocks.cached = [monitor(null)];
    mocks.dataUpdatedAt = 3;
    rerender();
    expect(mocks.invalidate).toHaveBeenCalledTimes(2);
  });

  it("keeps the list cached while a sync is still running", () => {
    const syncing = [monitor({ progress: 40 })];
    mocks.cached = syncing;
    mocks.live = [progress({ progress: 55 })];
    mocks.dataUpdatedAt = 1;
    renderHook(() =>
      useLiveRepositoryProgress(syncing as unknown as Monitors, 0),
    );
    expect(lastUpdate(syncing)[0]?.activeSync).toEqual({ progress: 55 });
    expect(mocks.invalidate).not.toHaveBeenCalled();
  });

  it("reloads the list when a newer sync replaces the cached one", () => {
    const syncing = [monitor({ id: "sync-a", progress: 88 })];
    mocks.cached = syncing;
    mocks.live = [progress({ id: "sync-b", progress: 5 })];
    mocks.dataUpdatedAt = 1;
    renderHook(() =>
      useLiveRepositoryProgress(syncing as unknown as Monitors, 0),
    );
    expect(lastUpdate(syncing)[0]?.activeSync).toEqual({
      id: "sync-a",
      progress: 88,
    });
    expect(mocks.invalidate).toHaveBeenCalledTimes(1);
  });

  it("ignores a progress read older than the list", () => {
    const finished = [monitor(null)];
    mocks.cached = finished;
    mocks.live = [progress({ id: "sync-a", progress: 88 })];
    mocks.dataUpdatedAt = 1;
    renderHook(() =>
      useLiveRepositoryProgress(finished as unknown as Monitors, 2),
    );
    expect(mocks.setData).not.toHaveBeenCalled();
    expect(mocks.invalidate).not.toHaveBeenCalled();
  });
});
