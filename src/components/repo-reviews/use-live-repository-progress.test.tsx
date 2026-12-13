// @vitest-environment jsdom

import { renderHook } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useLiveRepositoryProgress } from "./use-live-repository-progress";

const mocks = vi.hoisted(() => ({
  live: undefined as unknown,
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
          return { data: mocks.live };
        },
      },
    },
  },
}));

/** Builds one cached monitor row with only the fields progress reads. */
function monitor(activeSync: { progress: number } | null) {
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
  mocks.cached = undefined;
});

describe("useLiveRepositoryProgress", () => {
  it("does not poll when no monitor is syncing or running a review", () => {
    renderHook(() =>
      useLiveRepositoryProgress([monitor(null)] as unknown as Monitors),
    );
    expect(mocks.useQuery).toHaveBeenLastCalledWith(undefined, {
      enabled: false,
      refetchInterval: false,
    });
  });

  it("polls the narrow read while a sync runs and reloads the list once it ends", () => {
    const syncing = [monitor({ progress: 88 })];
    mocks.cached = syncing;
    mocks.live = [
      {
        monitorId: "monitor-1",
        snapshotId: "snapshot-1",
        activeSync: null,
        latestCodeRun: null,
        latestComplianceRun: null,
      },
    ];
    renderHook(() => useLiveRepositoryProgress(syncing as unknown as Monitors));
    expect(mocks.useQuery).toHaveBeenLastCalledWith(undefined, {
      enabled: true,
      refetchInterval: 1_500,
    });
    expect(mocks.setData).toHaveBeenCalled();
    expect(mocks.invalidate).toHaveBeenCalledTimes(1);
  });

  it("keeps the list cached while a sync is still running", () => {
    const syncing = [monitor({ progress: 40 })];
    mocks.cached = syncing;
    mocks.live = [
      {
        monitorId: "monitor-1",
        snapshotId: "snapshot-1",
        activeSync: { progress: 55 },
        latestCodeRun: null,
        latestComplianceRun: null,
      },
    ];
    renderHook(() => useLiveRepositoryProgress(syncing as unknown as Monitors));
    expect(mocks.setData).toHaveBeenCalled();
    expect(mocks.invalidate).not.toHaveBeenCalled();
  });
});
