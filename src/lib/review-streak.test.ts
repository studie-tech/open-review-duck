import { describe, expect, it } from "vitest";
import { activeReviewStreak } from "./review-streak";

const now = Date.UTC(2026, 11, 15, 9, 30);

describe("activeReviewStreak", () => {
  it("keeps the stored streak when the last review was today", () => {
    expect(
      activeReviewStreak(4, new Date(Date.UTC(2026, 11, 15, 0, 5)), now),
    ).toBe(4);
  });

  it("keeps the stored streak when the last review was yesterday", () => {
    expect(
      activeReviewStreak(4, new Date(Date.UTC(2026, 11, 14, 23, 59)), now),
    ).toBe(4);
  });

  it("ends the streak once a whole day passes without a review", () => {
    expect(
      activeReviewStreak(4, new Date(Date.UTC(2026, 11, 13, 23, 59)), now),
    ).toBe(0);
    expect(
      activeReviewStreak(1, new Date(Date.UTC(2026, 11, 7, 9, 12)), now),
    ).toBe(0);
  });

  it("is zero without any review", () => {
    expect(activeReviewStreak(3, null, now)).toBe(0);
    expect(activeReviewStreak(0, new Date(now), now)).toBe(0);
  });
});
