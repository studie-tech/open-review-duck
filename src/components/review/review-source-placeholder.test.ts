import { describe, expect, it } from "vitest";
import { reviewSourcePlaceholderHeight } from "./review-source-placeholder";

describe("reviewSourcePlaceholderHeight", () => {
  it("counts unit rows, short gaps, and per-unit chrome", () => {
    // Lines 1–15 with two one-line gaps, as four units.
    expect(
      reviewSourcePlaceholderHeight([
        { startLine: 14, endLine: 14 },
        { startLine: 1, endLine: 2 },
        { startLine: 4, endLine: 12 },
        { startLine: 15, endLine: 15 },
      ]),
    ).toBe(15 * 21 + 4 * 54);
  });

  it("folds long gaps into a single row", () => {
    expect(
      reviewSourcePlaceholderHeight([
        { startLine: 1, endLine: 5 },
        { startLine: 400, endLine: 404 },
      ]),
    ).toBe(11 * 21 + 2 * 54);
  });

  it("does not count overlapping units twice", () => {
    expect(
      reviewSourcePlaceholderHeight([
        { startLine: 1, endLine: 10 },
        { startLine: 5, endLine: 12 },
      ]),
    ).toBe(12 * 21 + 2 * 54);
  });

  it("stays within sensible bounds", () => {
    expect(reviewSourcePlaceholderHeight([])).toBe(120);
    expect(reviewSourcePlaceholderHeight([{ startLine: 1, endLine: 1 }])).toBe(
      120,
    );
    expect(
      reviewSourcePlaceholderHeight([{ startLine: 1, endLine: 5_000 }]),
    ).toBe(1_200);
  });
});
