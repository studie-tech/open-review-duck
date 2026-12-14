import { describe, expect, it } from "vitest";
import {
  caseOutcome,
  evaluationSearch,
  formatDelta,
  matchesCaseSearch,
  nextTabIndex,
  outcomeChange,
  outcomeTones,
  readEvaluationLocation,
  runPollInterval,
  splitPath,
} from "./evaluation-model";

const id = "61c49657-af1a-45cc-ad9b-e7d188e75e65";
const other = "da0e2899-444c-4a9f-94e8-0c5ffa3dce95";

describe("evaluation location", () => {
  it("reads valid identifiers and ignores malformed ones", () => {
    expect(
      readEvaluationLocation({
        dataset: id,
        tab: "experiments",
        run: "../../etc",
        baseline: [other, id],
      }),
    ).toEqual({ dataset: id, tab: "experiment", run: "", baseline: other });
    expect(readEvaluationLocation({})).toEqual({
      dataset: "",
      tab: "cases",
      run: "",
      baseline: "",
    });
  });
  it("round-trips state while keeping unrelated parameters", () => {
    const search = evaluationSearch("?finding=abc", {
      dataset: id,
      tab: "experiment",
      run: other,
      baseline: id,
    });
    expect(search).toBe(
      `?finding=abc&dataset=${id}&tab=experiments&run=${other}&baseline=${id}`,
    );
    expect(
      readEvaluationLocation(
        Object.fromEntries(new URLSearchParams(search).entries()),
      ),
    ).toEqual({ dataset: id, tab: "experiment", run: other, baseline: id });
  });
  it("drops run and baseline outside the experiments tab", () => {
    expect(
      evaluationSearch(`?run=${other}`, {
        dataset: id,
        tab: "cases",
        run: other,
        baseline: id,
      }),
    ).toBe(`?dataset=${id}`);
  });
});

describe("case list helpers", () => {
  it("keeps the file name separate from its folder", () => {
    expect(splitPath("src/very/deep/offset.ts")).toEqual({
      directory: "src/very/deep/",
      name: "offset.ts",
    });
    expect(splitPath("README.md")).toEqual({
      directory: "",
      name: "README.md",
    });
  });
  it("searches findings and rationales as well as titles and paths", () => {
    const row = {
      title: "Off-by-one",
      path: "src/page.ts",
      finding: "Page offset skips the first row",
      rationale: "Pages start at one",
    };
    expect(matchesCaseSearch(row, "page offset")).toBe(true);
    expect(matchesCaseSearch(row, "start ONE")).toBe(true);
    expect(matchesCaseSearch(row, "offset missing")).toBe(false);
    expect(matchesCaseSearch(row, "  ")).toBe(true);
  });
});

describe("run outcomes", () => {
  const running = { status: "running", inFlight: false };
  it("labels cases without results by run status", () => {
    expect(
      caseOutcome("bug", undefined, { status: "running", inFlight: true }),
    ).toBe("running");
    expect(caseOutcome("bug", undefined, running)).toBe("pending");
    expect(
      caseOutcome("bug", undefined, { status: "cancelled", inFlight: false }),
    ).toBe("skipped");
    expect(
      caseOutcome("bug", undefined, { status: "failed", inFlight: false }),
    ).toBe("not_executed");
  });
  it("scores decisions against the human label", () => {
    expect(caseOutcome("bug", "report", running)).toBe("pass");
    expect(caseOutcome("bug", "suppress", running)).toBe("missed_bug");
    expect(caseOutcome("false_positive", "report", running)).toBe(
      "false_alarm",
    );
    expect(caseOutcome("false_positive", "suppress", running)).toBe("pass");
    expect(caseOutcome("bug", "ungraded", running)).toBe("needs_matching");
    expect(caseOutcome("bug", "error", running)).toBe("failed");
  });
  it("keeps unlabeled cases out of pass and fail", () => {
    expect(caseOutcome("unlabeled", "report", running)).toBe("unlabeled");
    expect(caseOutcome("unlabeled", "suppress", running)).toBe("unlabeled");
    expect(caseOutcome("unlabeled", "error", running)).toBe("failed");
  });
  it("colours only scored mistakes and provider failures as failures", () => {
    expect(outcomeTones.pass).toBe("pass");
    expect(outcomeTones.missed_bug).toBe("fail");
    expect(outcomeTones.false_alarm).toBe("fail");
    expect(outcomeTones.failed).toBe("fail");
    for (const outcome of [
      "needs_matching",
      "unlabeled",
      "running",
      "pending",
      "skipped",
      "not_executed",
    ] as const)
      expect(outcomeTones[outcome]).toBe("neutral");
  });
  it("classifies changes against a baseline", () => {
    expect(outcomeChange("missed_bug", "pass")).toBe("fixed");
    expect(outcomeChange("pass", "false_alarm")).toBe("regressed");
    expect(outcomeChange("failed", "pass")).toBe("changed");
    expect(outcomeChange("pass", "pass")).toBeNull();
  });
  it("formats signed percentage-point differences", () => {
    expect(formatDelta(1, 0.5)).toBe("+50 pts");
    expect(formatDelta(0, 1)).toBe("−100 pts");
    expect(formatDelta(0.5, 0.5)).toBe("±0 pts");
    expect(formatDelta(null, 0.5)).toBeNull();
  });
});

describe("run polling", () => {
  const now = Date.parse("2026-12-13T12:00:00Z");
  it("polls while running and briefly after a cancellation", () => {
    expect(
      runPollInterval(
        { status: "running", completedAt: null, pending: 2 },
        now,
      ),
    ).toBe(2_000);
    expect(
      runPollInterval(
        {
          status: "cancelled",
          completedAt: new Date(now - 10_000),
          pending: 1,
        },
        now,
      ),
    ).toBe(3_000);
  });
  it("stops once nothing can still arrive", () => {
    expect(
      runPollInterval(
        {
          status: "cancelled",
          completedAt: new Date(now - 120_000),
          pending: 1,
        },
        now,
      ),
    ).toBe(false);
    expect(
      runPollInterval(
        { status: "cancelled", completedAt: new Date(now), pending: 0 },
        now,
      ),
    ).toBe(false);
    expect(
      runPollInterval(
        { status: "completed", completedAt: new Date(now), pending: 0 },
        now,
      ),
    ).toBe(false);
    expect(runPollInterval(undefined, now)).toBe(false);
  });
});

describe("tab keyboard navigation", () => {
  it("wraps arrows and jumps to the ends", () => {
    expect(nextTabIndex("ArrowRight", 1, 2)).toBe(0);
    expect(nextTabIndex("ArrowLeft", 0, 2)).toBe(1);
    expect(nextTabIndex("Home", 1, 2)).toBe(0);
    expect(nextTabIndex("End", 0, 2)).toBe(1);
    expect(nextTabIndex("Enter", 0, 2)).toBeNull();
  });
});
