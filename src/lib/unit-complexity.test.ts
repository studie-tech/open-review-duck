import { describe, expect, it } from "vitest";
import { isSimpleUnit, unitBranches, unitBranchLabel } from "./unit-complexity";

const unit = {
  changedLineCount: 4,
  complexity: 1,
  kind: "function",
  language: "typescript",
};

describe("unit complexity", () => {
  it("counts the branches of code it can measure", () => {
    expect(unitBranches({ ...unit, complexity: 4 })).toBe(3);
    expect(unitBranchLabel({ ...unit, complexity: 2 })).toBe("1 branch");
    expect(unitBranchLabel(unit)).toBeUndefined();
  });

  it("says nothing about code whose branches are not counted", () => {
    expect(unitBranches({ ...unit, language: "elixir" })).toBeUndefined();
    expect(unitBranches({ ...unit, kind: "module" })).toBeUndefined();
  });

  it("takes only a short change without branches for simple", () => {
    expect(isSimpleUnit(unit)).toBe(true);
    expect(isSimpleUnit({ ...unit, complexity: 2 })).toBe(false);
    expect(isSimpleUnit({ ...unit, changedLineCount: 11 })).toBe(false);
    expect(isSimpleUnit({ ...unit, kind: "module" })).toBe(false);
  });
});
