// @vitest-environment jsdom

import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  BRANCH_UPDATE_WAIT_MS,
  useUpdatePullRequestBranch,
} from "./use-update-pull-request-branch";

const toast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }));
const remote = vi.hoisted(() => ({
  outcome: { kind: "success" } as
    | { kind: "success" }
    | { kind: "error"; message: string },
  mutate: vi.fn(),
  invalidateLifecycle: vi.fn(),
  invalidateProbe: vi.fn(),
}));

vi.mock("sonner", () => ({ toast }));
vi.mock("~/trpc/react", () => ({
  api: {
    useUtils: () => ({
      review: {
        providerLifecycle: { invalidate: remote.invalidateLifecycle },
        revisionProbe: { invalidate: remote.invalidateProbe },
      },
    }),
    review: {
      updatePullRequestBranch: {
        useMutation: (options: {
          onSuccess: (result: { requestedHeadSha: string }) => void;
          onError: (error: { message: string }) => void;
        }) => ({
          isPending: false,
          error: null,
          reset: vi.fn(),
          mutate: (input: { pullRequestId: string }) => {
            remote.mutate(input);
            if (remote.outcome.kind === "success")
              options.onSuccess({ requestedHeadSha: "abc1234" });
            else options.onError({ message: remote.outcome.message });
          },
        }),
      },
    },
  },
}));

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});
beforeEach(() => {
  vi.clearAllMocks();
  remote.outcome = { kind: "success" };
});

describe("useUpdatePullRequestBranch", () => {
  it("announces the started update and refreshes the provider state", () => {
    const { result } = renderHook(() =>
      useUpdatePullRequestBranch("pull-request-1", "github"),
    );
    act(() => result.current.onUpdate());
    expect(remote.mutate).toHaveBeenCalledExactlyOnceWith({
      pullRequestId: "pull-request-1",
    });
    expect(toast.success).toHaveBeenCalledExactlyOnceWith(
      "Branch update started on GitHub. Checks will run on the new commit.",
    );
    expect(remote.invalidateLifecycle).toHaveBeenCalledWith({
      pullRequestId: "pull-request-1",
    });
    expect(remote.invalidateProbe).toHaveBeenCalledWith({
      pullRequestId: "pull-request-1",
    });
    expect(result.current.requestedHeadSha).toBe("abc1234");
  });

  it("reports the server's explanation when the update is refused", () => {
    remote.outcome = {
      kind: "error",
      message: "The branch changed on GitHub; refresh and try again",
    };
    const { result } = renderHook(() =>
      useUpdatePullRequestBranch("pull-request-1", "github"),
    );
    act(() => result.current.onUpdate());
    expect(toast.success).not.toHaveBeenCalled();
    expect(toast.error).toHaveBeenCalledExactlyOnceWith(
      "Branch was not updated",
      {
        description: "The branch changed on GitHub; refresh and try again",
      },
    );
    expect(remote.invalidateLifecycle).toHaveBeenCalledWith({
      pullRequestId: "pull-request-1",
    });
    expect(result.current.requestedHeadSha).toBeUndefined();
  });

  it("stops waiting when GitHub accepts the update but never moves the head", () => {
    vi.useFakeTimers();
    const { result } = renderHook(() =>
      useUpdatePullRequestBranch("pull-request-1", "github"),
    );
    act(() => result.current.onUpdate());
    expect(result.current.requestedHeadSha).toBe("abc1234");
    act(() => vi.advanceTimersByTime(BRANCH_UPDATE_WAIT_MS - 1));
    expect(result.current.requestedHeadSha).toBe("abc1234");
    expect(result.current.stalledHeadSha).toBeUndefined();
    act(() => vi.advanceTimersByTime(1));
    expect(result.current.requestedHeadSha).toBeUndefined();
    expect(result.current.stalledHeadSha).toBe("abc1234");
    // A new request clears the stalled note again.
    act(() => result.current.onUpdate());
    expect(result.current.requestedHeadSha).toBe("abc1234");
    expect(result.current.stalledHeadSha).toBeUndefined();
  });

  it("stops waiting when a manual refresh still shows the same branch behind", () => {
    const { result } = renderHook(() =>
      useUpdatePullRequestBranch("pull-request-1", "github"),
    );
    act(() => result.current.onUpdate());
    act(() =>
      result.current.refreshed({
        headSha: "def5678",
        mergeBlockedFix: undefined,
      }),
    );
    expect(result.current.requestedHeadSha).toBe("abc1234");
    act(() =>
      result.current.refreshed({
        headSha: "abc1234",
        mergeBlockedFix: "update_branch",
      }),
    );
    expect(result.current.requestedHeadSha).toBeUndefined();
    expect(result.current.stalledHeadSha).toBe("abc1234");
  });
});
