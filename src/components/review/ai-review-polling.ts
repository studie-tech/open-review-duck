import { aiJobActive } from "./review-workspace-hooks";

/** Refresh cadence while an AI review run can still change state. */
export const AI_REVIEW_ACTIVE_POLL_MS = 2_000;

/** Refresh cadence for run lists while one of their runs is in flight. */
export const AI_REVIEW_RUNS_ACTIVE_POLL_MS = 4_000;

/**
 * Background refresh that notices runs started elsewhere, such as another tab
 * or the pull request inbox, while nothing on this page is running.
 */
export const AI_REVIEW_IDLE_POLL_MS = 60_000;

/** Follows a pull request's latest AI review quickly only while it is in flight. */
export function followAiReviewStatus(query: {
  state: { data?: { status: string } | null };
}) {
  return aiJobActive(query.state.data?.status)
    ? AI_REVIEW_ACTIVE_POLL_MS
    : AI_REVIEW_IDLE_POLL_MS;
}

/** Follows a list of AI review runs quickly only while one is in flight. */
export function followAiReviewRuns(query: {
  state: { data?: readonly { status: string }[] };
}) {
  return query.state.data?.some((run) => aiJobActive(run.status))
    ? AI_REVIEW_RUNS_ACTIVE_POLL_MS
    : AI_REVIEW_IDLE_POLL_MS;
}
