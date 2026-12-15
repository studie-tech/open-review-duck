import { describe, expect, it } from "vitest";
import { splitStoppedCoverage } from "./stopped-coverage";

describe("splitStoppedCoverage", () => {
  it("separates never-reached and cancelled files from genuine failures", () => {
    const payload = {
      coverage: { total: 5, completed: 1, reused: 0, waived: 0, failed: 4 },
      items: [
        { id: "done", state: "completed", failureClass: null },
        { id: "error", state: "failed", failureClass: "provider" },
        { id: "interrupted", state: "failed", failureClass: "cancelled" },
        { id: "queued", state: "failed", failureClass: "cancelled" },
        { id: "timeout-never-ran", state: "failed", failureClass: "timeout" },
      ],
    };
    const split = splitStoppedCoverage(
      payload,
      new Set(["done", "error", "interrupted"]),
    );
    expect(split.coverage).toMatchObject({ failed: 1, notReviewed: 3 });
    expect(
      split.items.filter((item) => item.notReviewed).map(({ id }) => id),
    ).toEqual(["interrupted", "queued", "timeout-never-ran"]);
  });

  it("keeps every failure of a run that started each file", () => {
    const split = splitStoppedCoverage(
      {
        coverage: { failed: 2 },
        items: [
          { id: "a", state: "failed", failureClass: "provider" },
          { id: "b", state: "failed", failureClass: "timeout" },
        ],
      },
      new Set(["a", "b"]),
    );
    expect(split.coverage).toEqual({ failed: 2, notReviewed: 0 });
  });
});
