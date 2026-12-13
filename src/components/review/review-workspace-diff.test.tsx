// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  REMOVED_LINE_COMMENT_HINT,
  SideBySideUnitDiff,
} from "./review-workspace-diff";

vi.mock("~/lib/syntax-highlighting", () => ({
  useHighlightedSource: (source: string) =>
    source.split("\n").map((text) => ({
      text,
      tokens: [{ text, className: "", from: 0, to: text.length }],
    })),
}));

Object.defineProperty(window, "matchMedia", {
  configurable: true,
  value: () => ({
    matches: true,
    addEventListener: () => {},
    removeEventListener: () => {},
  }),
});

afterEach(() => {
  cleanup();
});

/** Renders a one-line rewrite whose base line may or may not take comments. */
function renderRewrite(canSelectPreviousLine: (line: number) => boolean) {
  return render(
    <SideBySideUnitDiff
      previousSource={"const total = 1;\nconst tax = 2;\nexport { total };"}
      currentSource={"const total = 1;\nconst tax = 3;\nexport { total };"}
      language="typescript"
      previousStartLine={1}
      currentStartLine={1}
      previousFocusStartLine={1}
      previousFocusEndLine={3}
      currentFocusStartLine={1}
      currentFocusEndLine={3}
      onSelectReviewLine={vi.fn()}
      canSelectPreviousLine={canSelectPreviousLine}
    />,
  );
}

describe("SideBySideUnitDiff removed lines", () => {
  it("explains why a removed line in a modified unit opens no actions", () => {
    renderRewrite(() => false);

    expect(
      screen.queryByRole("button", { name: /Open actions for deleted line/ }),
    ).not.toBeInTheDocument();
    const hinted = screen.getAllByTitle(REMOVED_LINE_COMMENT_HINT);
    expect(hinted.length).toBeGreaterThan(0);
    expect(hinted.some((cell) => cell.textContent?.includes("tax = 2"))).toBe(
      true,
    );
  });

  it("offers actions instead of the hint where the base line takes comments", () => {
    renderRewrite(() => true);

    expect(screen.queryAllByTitle(REMOVED_LINE_COMMENT_HINT)).toHaveLength(0);
  });
});
