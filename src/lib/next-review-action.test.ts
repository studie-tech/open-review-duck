import { describe, expect, it } from "vitest";
import {
  compareNextReviewActions,
  type NextReviewActionInput,
  nextReviewAction,
} from "./next-review-action";

/** Builds one open pull request nobody has started on. */
function pullRequest(
  overrides: Partial<NextReviewActionInput> = {},
): NextReviewActionInput {
  return {
    additions: 10,
    deletions: 2,
    queuedAt: new Date("2026-03-10T12:00:00Z"),
    signedUnits: 0,
    state: "open",
    totalUnits: 8,
    ...overrides,
  };
}

describe("the next action on a pull request", () => {
  it("names what is left for the reviewer to do", () => {
    const labels = [
      pullRequest({ signedUnits: 5, changedUnits: 1 }),
      pullRequest({ signedUnits: 6 }),
      pullRequest({
        authoredByViewer: true,
        openFindings: { critical: 1, high: 1 },
      }),
      pullRequest({ assignedToViewer: true }),
      pullRequest(),
      pullRequest({ state: "draft", assignedToViewer: true }),
      pullRequest({ totalUnits: 0 }),
    ].map((candidate) => {
      const { label, yourMove } = nextReviewAction(candidate);
      return [label, yourMove];
    });
    expect(labels).toEqual([
      ["Check 1 changed unit", true],
      ["Finish 2 more units", true],
      ["Address 2 findings", true],
      ["Review requested", true],
      ["Ready to start", false],
      ["Draft · Ready to start", false],
      ["No supported units", false],
    ]);
  });

  it("leaves findings on someone else's pull request to its author", () => {
    expect(
      nextReviewAction(pullRequest({ openFindings: { critical: 2, high: 0 } }))
        .kind,
    ).toBe("start");
  });

  it("leads with the reviewer's own move, then the longest wait", () => {
    const candidates = {
      draft: pullRequest({
        state: "draft",
        queuedAt: new Date("2026-03-01T12:00:00Z"),
      }),
      newest: pullRequest({ queuedAt: new Date("2026-03-11T12:00:00Z") }),
      oldest: pullRequest({ queuedAt: new Date("2026-03-08T12:00:00Z") }),
      requested: pullRequest({ assignedToViewer: true }),
      changed: pullRequest({ signedUnits: 2, changedUnits: 1 }),
    };
    expect(
      Object.entries(candidates)
        .sort(([, left], [, right]) => compareNextReviewActions(left, right))
        .map(([name]) => name),
    ).toEqual(["changed", "requested", "oldest", "newest", "draft"]);
  });

  it("moves a risky pull request ahead of one that waited a little longer", () => {
    const risky = pullRequest({
      additions: 4_000,
      queuedAt: new Date("2026-03-10T12:00:00Z"),
    });
    const [twoDaysLonger, fourDaysLonger] = [
      "2026-03-08T12:00:00Z",
      "2026-03-06T12:00:00Z",
    ].map((date) => pullRequest({ queuedAt: new Date(date) }));
    if (!twoDaysLonger || !fourDaysLonger) throw new Error("Missing fixture");
    expect(compareNextReviewActions(risky, twoDaysLonger)).toBeLessThan(0);
    expect(compareNextReviewActions(risky, fourDaysLonger)).toBeGreaterThan(0);
  });
});
