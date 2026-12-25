import { checkIsPending, mergeGatingChecks } from "~/lib/provider-merge-gate";
import type {
  ProviderCheckState,
  ProviderCheckSummary,
  ProviderName,
  ProviderPullRequestCheck,
  ProviderPullRequestLifecycle,
} from "~/server/providers/types";

/**
 * Reports whether ReviewDuck can bring a branch that is behind its target up
 * to date. Only GitHub's merge gate reports such a branch; GitLab asks for a
 * rebase instead, and Azure DevOps and Bitbucket merge a stale source without
 * complaint.
 */
export function providerSupportsBranchUpdate(provider: ProviderName) {
  return provider === "github";
}

/** Rolls individual check states into the badge shown after a review. */
export function providerCheckSummary(
  checks: readonly Pick<ProviderPullRequestCheck, "state" | "required">[],
): ProviderCheckSummary {
  if (checks.length === 0) return "empty";
  const gating = mergeGatingChecks(checks);
  if (gating.some((check) => check.state === "failure")) return "failing";
  if (checks.some((check) => check.state === "failure")) return "failing";
  if (gating.some((check) => checkIsPending(check.state))) return "pending";
  return "passing";
}

/** Builds the provider lifecycle payload shared by every provider. */
export function buildProviderLifecycle(input: {
  checks: ProviderPullRequestCheck[];
  checksUnavailable?: boolean;
  pullRequestState: ProviderPullRequestLifecycle["pullRequestState"];
  headSha: string;
  mergeable: boolean | null;
  canMerge: boolean;
  mergeBypassPermission?: ProviderPullRequestLifecycle["mergeBypassPermission"];
  canBypassMergeRequirements?: boolean;
  mergeBlockedReason?: string;
  mergeBlockedFix?: ProviderPullRequestLifecycle["mergeBlockedFix"];
  mergeActionLabel: string;
  hasMergePermission?: boolean;
}): ProviderPullRequestLifecycle {
  return {
    ...input,
    hasMergePermission: input.hasMergePermission ?? true,
    summary: providerCheckSummary(input.checks),
  };
}

/** Returns a short label for one normalized check state. */
export function providerCheckStateLabel(state: ProviderCheckState) {
  if (state === "in_progress") return "Running";
  if (state === "queued") return "Queued";
  if (state === "success") return "Passed";
  if (state === "failure") return "Failed";
  if (state === "cancelled") return "Cancelled";
  if (state === "skipped") return "Skipped";
  return "Neutral";
}

/** Returns the summary badge copy for the completion-page checks card. */
export function providerLifecycleSummaryLabel(
  summary: ProviderCheckSummary,
  checkCount: number,
  options?: {
    canMerge?: boolean;
    optionalPending?: boolean;
    checksUnavailable?: boolean;
  },
) {
  if (summary === "failing") {
    return checkCount === 1 ? "1 check failed" : "Checks failed";
  }
  if (summary === "pending") {
    return options?.canMerge ? "Checked & ready" : "Checks running";
  }
  if (summary === "passing") {
    if (options?.optionalPending) return "Checked & ready";
    if (options?.checksUnavailable) return "Readable checks passed";
    return checkCount === 1 ? "Check passed" : "All checks passed";
  }
  return options?.checksUnavailable
    ? "CI status unavailable"
    : "No checks reported";
}

/** Refresh cadence for provider status after checks and mergeability settle. */
export const PROVIDER_STATUS_REFRESH_MS = 45_000;

/** Reports whether a pull request was merged or closed and stopped changing on its own. */
export function pullRequestEnded(state: string | null | undefined) {
  return state === "merged" || state === "closed";
}

/** Poll cadence while a requested branch update has not moved the head yet. */
export const BRANCH_UPDATE_POLL_MS = 5_000;

/**
 * Follows provider status, polling quickly while a branch update the reviewer
 * requested still shows the head it was requested for.
 */
export function followProviderLifecycle(
  query: Parameters<typeof followPendingProviderLifecycle>[0],
  awaitedHeadSha?: string,
) {
  if (awaitedHeadSha && query.state.data?.headSha === awaitedHeadSha) {
    return BRANCH_UPDATE_POLL_MS;
  }
  return followPendingProviderLifecycle(query);
}

/** Follows external changes, with faster polling while CI or mergeability settles. */
export function followPendingProviderLifecycle(query: {
  state: {
    data?: {
      headSha?: string;
      summary?: ProviderCheckSummary;
      mergeable?: boolean | null;
      mergeBlockedReason?: string;
      pullRequestState?: ProviderPullRequestLifecycle["pullRequestState"];
    };
  };
}) {
  const data = query.state.data;
  if (!data) return PROVIDER_STATUS_REFRESH_MS;
  if (pullRequestEnded(data.pullRequestState)) return false;
  if (
    data.mergeable === null &&
    data.pullRequestState === "open" &&
    (data.mergeBlockedReason === "Mergeability is still being computed" ||
      data.mergeBlockedReason === "Rebase availability is still being computed")
  ) {
    return 3_000;
  }
  if (
    data.mergeable === null &&
    (data.pullRequestState === "open" || data.pullRequestState === "draft")
  ) {
    return 8_000;
  }
  if (data.summary === "pending") return 8_000;
  return PROVIDER_STATUS_REFRESH_MS;
}
