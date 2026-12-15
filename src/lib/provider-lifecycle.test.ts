import { describe, expect, it } from "vitest";
import {
  BRANCH_UPDATE_POLL_MS,
  buildProviderLifecycle,
  followPendingProviderLifecycle,
  followProviderLifecycle,
  PROVIDER_STATUS_REFRESH_MS,
  providerCheckStateLabel,
  providerCheckSummary,
  providerLifecycleSummaryLabel,
  pullRequestEnded,
} from "./provider-lifecycle";

describe("providerCheckSummary", () => {
  it("treats failures as blocking and cancelled checks as non-blocking", () => {
    expect(providerCheckSummary([])).toBe("empty");
    expect(
      providerCheckSummary([{ state: "success" }, { state: "in_progress" }]),
    ).toBe("pending");
    expect(
      providerCheckSummary([
        { state: "success" },
        { state: "failure" },
        { state: "queued" },
      ]),
    ).toBe("failing");
    expect(
      providerCheckSummary([
        { state: "success" },
        { state: "cancelled" },
        { state: "skipped" },
        { state: "neutral" },
      ]),
    ).toBe("passing");
    expect(
      providerCheckSummary([
        { state: "success", required: true },
        { state: "queued", required: false },
        { state: "skipped", required: false },
      ]),
    ).toBe("passing");
    expect(
      providerCheckSummary([
        { state: "queued", required: true },
        { state: "success", required: false },
      ]),
    ).toBe("pending");
  });
});

describe("provider lifecycle labels", () => {
  it("names check states and summarizes the completion-page badge", () => {
    expect(providerCheckStateLabel("in_progress")).toBe("Running");
    expect(providerCheckStateLabel("failure")).toBe("Failed");
    expect(providerLifecycleSummaryLabel("empty", 0)).toBe(
      "No checks reported",
    );
    expect(providerLifecycleSummaryLabel("passing", 3)).toBe(
      "All checks passed",
    );
    expect(providerLifecycleSummaryLabel("failing", 1)).toBe("1 check failed");
    expect(providerLifecycleSummaryLabel("pending", 2)).toBe("Checks running");
    expect(
      providerLifecycleSummaryLabel("pending", 2, { canMerge: true }),
    ).toBe("Checked & ready");
    expect(
      providerLifecycleSummaryLabel("passing", 3, { optionalPending: true }),
    ).toBe("Checked & ready");
  });

  it("does not claim complete CI results when the token was refused some", () => {
    expect(
      providerLifecycleSummaryLabel("empty", 0, { checksUnavailable: true }),
    ).toBe("CI status unavailable");
    expect(
      providerLifecycleSummaryLabel("passing", 2, { checksUnavailable: true }),
    ).toBe("Readable checks passed");
    expect(
      providerLifecycleSummaryLabel("failing", 1, { checksUnavailable: true }),
    ).toBe("1 check failed");
  });
});

describe("buildProviderLifecycle", () => {
  it("attaches the derived check summary to the merge payload", () => {
    expect(
      buildProviderLifecycle({
        checks: [{ id: "ci", name: "CI", state: "success" }],
        pullRequestState: "open",
        headSha: "abc1234",
        mergeable: true,
        canMerge: true,
        mergeActionLabel: "Merge",
      }).summary,
    ).toBe("passing");
  });
});

describe("followPendingProviderLifecycle", () => {
  it("keeps refreshing settled status and recovers from an initial read failure", () => {
    expect(followPendingProviderLifecycle({ state: {} })).toBe(
      PROVIDER_STATUS_REFRESH_MS,
    );
    expect(
      followPendingProviderLifecycle({
        state: { data: { summary: "passing", mergeable: true } },
      }),
    ).toBe(PROVIDER_STATUS_REFRESH_MS);
    for (const summary of ["failing", "empty"] as const) {
      expect(
        followPendingProviderLifecycle({
          state: {
            data: { summary, mergeable: false, pullRequestState: "open" },
          },
        }),
      ).toBe(PROVIDER_STATUS_REFRESH_MS);
    }
  });

  it("polls faster while checks or mergeability are still settling", () => {
    expect(
      followPendingProviderLifecycle({
        state: { data: { summary: "pending", mergeable: true } },
      }),
    ).toBe(8_000);
    for (const summary of ["passing", "pending", "failing"] as const) {
      expect(
        followPendingProviderLifecycle({
          state: {
            data: {
              summary,
              mergeable: null,
              mergeBlockedReason: "Mergeability is still being computed",
              pullRequestState: "open",
            },
          },
        }),
      ).toBe(3_000);
    }
  });

  it("keeps the existing cadence for null mergeability unrelated to computation", () => {
    for (const mergeBlockedReason of [
      "Required approvals are missing",
      "Pipeline is still running",
      "Branch policies are not satisfied",
      undefined,
    ]) {
      expect(
        followPendingProviderLifecycle({
          state: {
            data: {
              summary: "pending",
              mergeable: null,
              mergeBlockedReason,
              pullRequestState: "open",
            },
          },
        }),
      ).toBe(8_000);
    }
    expect(
      followPendingProviderLifecycle({
        state: {
          data: {
            summary: "passing",
            mergeable: null,
            mergeBlockedReason: "Draft pull requests cannot be merged",
            pullRequestState: "draft",
          },
        },
      }),
    ).toBe(8_000);
  });

  it("also follows an open pull request's pending rebase computation quickly", () => {
    expect(
      followPendingProviderLifecycle({
        state: {
          data: {
            mergeable: null,
            mergeBlockedReason: "Rebase availability is still being computed",
            pullRequestState: "open",
          },
        },
      }),
    ).toBe(3_000);
  });

  it("stops polling closed and merged pull requests even if checks are pending", () => {
    for (const pullRequestState of ["closed", "merged"] as const) {
      expect(
        followPendingProviderLifecycle({
          state: {
            data: { summary: "pending", mergeable: null, pullRequestState },
          },
        }),
      ).toBe(false);
    }
  });
});

describe("followProviderLifecycle", () => {
  const behind = {
    state: {
      data: {
        headSha: "requested",
        summary: "passing" as const,
        mergeable: true,
        pullRequestState: "open" as const,
      },
    },
  };

  it("polls quickly while the requested branch update has not landed", () => {
    expect(followProviderLifecycle(behind, "requested")).toBe(
      BRANCH_UPDATE_POLL_MS,
    );
  });

  it("returns to the settled cadence once the head moves or nothing is awaited", () => {
    expect(followProviderLifecycle(behind, "older")).toBe(
      PROVIDER_STATUS_REFRESH_MS,
    );
    expect(followProviderLifecycle(behind)).toBe(PROVIDER_STATUS_REFRESH_MS);
  });
});

describe("pullRequestEnded", () => {
  it("treats merged and closed pull requests as ended", () => {
    expect(pullRequestEnded("merged")).toBe(true);
    expect(pullRequestEnded("closed")).toBe(true);
  });

  it("keeps open, draft, and unknown pull requests live", () => {
    for (const state of ["open", "draft", undefined, null]) {
      expect(pullRequestEnded(state)).toBe(false);
    }
  });
});
