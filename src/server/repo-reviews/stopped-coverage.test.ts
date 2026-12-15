import { describe, expect, it } from "vitest";
import { splitStoppedCoverage } from "./stopped-coverage";

describe("splitStoppedCoverage", () => {
  it("separates never-reached and cancelled files from genuine failures", () => {
    const payload = {
      status: "cancelled",
      coverage: { total: 5, completed: 1, reused: 0, waived: 0, failed: 4 },
      items: [
        { id: "done", state: "completed", failureClass: null },
        { id: "error", state: "failed", failureClass: "provider" },
        { id: "interrupted", state: "failed", failureClass: "cancelled" },
        { id: "queued", state: "failed", failureClass: "cancelled" },
        { id: "lost-connection", state: "failed", failureClass: "provider" },
      ],
    };
    const split = splitStoppedCoverage(
      payload,
      new Set(["done", "error", "interrupted"]),
    );
    // A file that failed on its own before its first turn stays a failure,
    // even though the run was cancelled afterwards.
    expect(split.coverage).toMatchObject({ failed: 2, notReviewed: 2 });
    expect(
      split.items.filter((item) => item.notReviewed).map(({ id }) => id),
    ).toEqual(["interrupted", "queued"]);
  });

  it("counts files a run-wide limit stopped before their first turn", () => {
    const split = splitStoppedCoverage(
      {
        status: "completed",
        coverage: { failed: 3 },
        items: [
          { id: "late", state: "failed", failureClass: "timeout" },
          { id: "over-budget", state: "failed", failureClass: "budget" },
          { id: "ran-out", state: "failed", failureClass: "timeout" },
        ],
      },
      new Set(["ran-out"]),
    );
    expect(split.coverage).toEqual({ failed: 1, notReviewed: 2 });
  });

  it("keeps a file that failed on its own before its first turn a failure", () => {
    const split = splitStoppedCoverage(
      {
        status: "completed",
        coverage: { failed: 2 },
        items: [
          { id: "unreadable", state: "failed", failureClass: "unknown" },
          { id: "refused", state: "failed", failureClass: "provider" },
        ],
      },
      new Set(),
    );
    expect(split.coverage).toEqual({ failed: 2, notReviewed: 0 });
  });

  it("keeps every failure of a run that started each file", () => {
    const split = splitStoppedCoverage(
      {
        status: "cancelled",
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
