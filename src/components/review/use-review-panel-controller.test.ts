// @vitest-environment jsdom

import { renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  REVIEW_PATH_PANEL_WIDE_QUERY,
  REVIEW_PATH_PANEL_WIDTHS,
} from "./review-panel-resize-handle";
import { useReviewPanelController } from "./use-review-panel-controller";

/** Answers every media query as if the screen were the given width. */
function screenWidth(width: number) {
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: Number(/min-width: (\d+)px/.exec(query)?.[1] ?? 0) <= width,
    media: query,
  }));
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("useReviewPanelController", () => {
  it("keeps the review path at its default width below 1920px", () => {
    screenWidth(1440);
    const { result } = renderHook(() => useReviewPanelController());

    expect(result.current.pathPanelWidth).toBe(
      REVIEW_PATH_PANEL_WIDTHS.default,
    );
  });

  it("starts the review path wider on a 1920px screen", () => {
    screenWidth(1920);
    const { result } = renderHook(() => useReviewPanelController());

    expect(window.matchMedia(REVIEW_PATH_PANEL_WIDE_QUERY).matches).toBe(true);
    expect(result.current.pathPanelWidth).toBe(REVIEW_PATH_PANEL_WIDTHS.wide);
    // Resetting the handle returns the path to the width it started at.
    expect(result.current.pathPanelStartWidth).toBe(
      REVIEW_PATH_PANEL_WIDTHS.wide,
    );
  });
});
