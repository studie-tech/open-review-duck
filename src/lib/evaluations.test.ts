import { describe, expect, it } from "vitest";
import {
  describeEvalFailure,
  evalCaseProblem,
  evalCaseSchema,
  evalMetrics,
  plural,
} from "./evaluations";

describe("evaluation metrics", () => {
  it("uses negative cases as the false positive rate denominator", () => {
    expect(
      evalMetrics([
        { label: "bug", prediction: "report" },
        { label: "bug", prediction: "report" },
        { label: "bug", prediction: "suppress" },
        { label: "false_positive", prediction: "report" },
        { label: "false_positive", prediction: "suppress" },
      ]),
    ).toEqual({
      tp: 2,
      fp: 1,
      fn: 1,
      tn: 1,
      excluded: 0,
      graded: 5,
      precision: 2 / 3,
      recall: 2 / 3,
      falsePositiveRate: 1 / 2,
    });
  });
  it("excludes provider failures, unknown labels, and ungraded matches", () => {
    expect(
      evalMetrics([
        { label: "bug", prediction: "error" },
        { label: "unlabeled", prediction: "report" },
        { label: "false_positive", prediction: "ungraded" },
      ]),
    ).toMatchObject({
      graded: 0,
      excluded: 3,
      precision: null,
      recall: null,
      falsePositiveRate: null,
    });
  });
  it("does not turn missing denominators into 100 percent", () => {
    expect(
      evalMetrics([{ label: "false_positive", prediction: "suppress" }]),
    ).toMatchObject({ precision: null, recall: null, falsePositiveRate: 0 });
  });
  it("rejects empty and excessive context", () => {
    const example = {
      title: "Bug",
      path: "a.ts",
      source: "a".repeat(100_001),
      finding: "Bug",
      label: "bug",
    };
    expect(evalCaseSchema.safeParse(example).success).toBe(false);
    expect(evalCaseSchema.safeParse({ ...example, source: "" }).success).toBe(
      false,
    );
    expect(
      evalCaseSchema.safeParse({ ...example, source: "x", title: " " }).success,
    ).toBe(false);
  });
});

describe("evaluation copy helpers", () => {
  it("pluralizes counts", () => {
    expect(plural(1, "case")).toBe("1 case");
    expect(plural(0, "case")).toBe("0 cases");
    expect(plural(2, "real bug")).toBe("2 real bugs");
    expect(plural(1200, "case")).toBe("1,200 cases");
  });
  it("describes failures with their HTTP status", () => {
    expect(
      describeEvalFailure({ category: "authentication", status: 401 }),
    ).toMatchObject({
      title: "Provider rejected the credentials (HTTP 401)",
      settings: true,
    });
    expect(describeEvalFailure(undefined)).toMatchObject({
      title: "Execution failed",
      settings: true,
    });
  });
  it("names the field that failed validation", () => {
    const result = evalCaseSchema.safeParse({
      title: " ",
      path: "a.ts",
      source: "x",
      finding: "Bug",
      label: "bug",
    });
    expect(result.error?.issues[0]?.message).toBe("Add the case title.");
  });
  it("gives the browser the same messages as the server schema", () => {
    const draft = {
      title: "Null user",
      path: " ",
      source: "x",
      previousSource: "",
      finding: "Bug",
      existingCode: "",
      rationale: "r".repeat(5_001),
    };
    expect(evalCaseProblem(draft)).toBe("Add the file path.");
    expect(
      evalCaseSchema.safeParse({ ...draft, label: "bug" }).error?.issues[0]
        ?.message,
    ).toBe("Add the file path.");
    expect(evalCaseProblem({ ...draft, path: "a.ts" })).toBe(
      "Shorten the rationale to 5,000 characters or fewer.",
    );
    expect(
      evalCaseProblem({ ...draft, path: "a.ts", rationale: "" }),
    ).toBeNull();
  });
});
