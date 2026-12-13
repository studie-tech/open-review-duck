import { describe, expect, it } from "vitest";
import {
  AI_REVIEW_ACTIVE_POLL_MS,
  AI_REVIEW_IDLE_POLL_MS,
  AI_REVIEW_RUNS_ACTIVE_POLL_MS,
  followAiReviewRuns,
  followAiReviewStatus,
} from "./ai-review-polling";

describe("followAiReviewStatus", () => {
  it("refreshes slowly when no review exists or the latest run settled", () => {
    expect(followAiReviewStatus({ state: {} })).toBe(AI_REVIEW_IDLE_POLL_MS);
    expect(followAiReviewStatus({ state: { data: null } })).toBe(
      AI_REVIEW_IDLE_POLL_MS,
    );
    for (const status of ["completed", "failed", "cancelled"]) {
      expect(followAiReviewStatus({ state: { data: { status } } })).toBe(
        AI_REVIEW_IDLE_POLL_MS,
      );
    }
  });

  it("follows every non-terminal run closely", () => {
    for (const status of ["queued", "running", "waiting_for_provider"]) {
      expect(followAiReviewStatus({ state: { data: { status } } })).toBe(
        AI_REVIEW_ACTIVE_POLL_MS,
      );
    }
  });
});

describe("followAiReviewRuns", () => {
  it("refreshes slowly while every listed run has settled", () => {
    expect(followAiReviewRuns({ state: {} })).toBe(AI_REVIEW_IDLE_POLL_MS);
    expect(followAiReviewRuns({ state: { data: [] } })).toBe(
      AI_REVIEW_IDLE_POLL_MS,
    );
    expect(
      followAiReviewRuns({
        state: { data: [{ status: "completed" }, { status: "failed" }] },
      }),
    ).toBe(AI_REVIEW_IDLE_POLL_MS);
  });

  it("follows the list closely while any run is in flight", () => {
    expect(
      followAiReviewRuns({
        state: { data: [{ status: "completed" }, { status: "running" }] },
      }),
    ).toBe(AI_REVIEW_RUNS_ACTIVE_POLL_MS);
  });
});
