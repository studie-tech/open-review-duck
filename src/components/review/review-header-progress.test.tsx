// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import {
  ReviewHeaderProgress,
  reviewProgressLabels,
} from "./review-header-progress";

afterEach(cleanup);

describe("reviewProgressLabels", () => {
  it("labels the bar with units and keeps concepts as their own count", () => {
    expect(
      reviewProgressLabels({
        signedUnits: 12,
        totalUnits: 34,
        signedConcepts: 0,
        totalConcepts: 9,
      }),
    ).toEqual({
      percent: 35,
      units: "12/34 units",
      concepts: "0 of 9 concepts complete",
      valueText: "12 of 34 review units signed off (35%)",
    });
  });

  it("uses singular nouns and reports an empty review as 0%", () => {
    expect(
      reviewProgressLabels({
        signedUnits: 0,
        totalUnits: 0,
        signedConcepts: 1,
        totalConcepts: 1,
      }),
    ).toMatchObject({ percent: 0, concepts: "1 of 1 concept complete" });
    expect(
      reviewProgressLabels({
        signedUnits: 1,
        totalUnits: 1,
        signedConcepts: 0,
        totalConcepts: 2,
      }),
    ).toMatchObject({ units: "1/1 unit", percent: 100 });
  });
});

describe("ReviewHeaderProgress", () => {
  it("states what the bar measures next to the percentage it draws", () => {
    render(
      <ReviewHeaderProgress
        counts={{
          signedUnits: 17,
          totalUnits: 34,
          signedConcepts: 2,
          totalConcepts: 9,
        }}
      />,
    );

    const bar = screen.getByRole("progressbar", { name: "Review progress" });
    expect(bar).toHaveAttribute("aria-valuenow", "50");
    expect(bar).toHaveAttribute(
      "aria-valuetext",
      "17 of 34 review units signed off (50%)",
    );
    expect(screen.getByText("17/34 units")).toBeVisible();
    expect(screen.getByText("50%")).toBeVisible();
    expect(screen.getByText("2 of 9 concepts complete")).toBeVisible();
  });
});
