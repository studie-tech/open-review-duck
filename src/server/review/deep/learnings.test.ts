import { describe, expect, it } from "vitest";
import { learningsForFile, type ReviewLearning } from "./learnings";

/** Creates a learning, by default an unexplained one about `src/a.ts`. */
function learning(overrides: Partial<ReviewLearning> = {}): ReviewLearning {
  return {
    dismissal: "intended",
    note: null,
    path: "src/a.ts",
    title: "Missing check",
    ...overrides,
  };
}

describe("learningsForFile", () => {
  it("tells other files only about explained dismissals", () => {
    const own = learning();
    const explained = learning({
      note: "The proxy checks this.",
      path: "b.ts",
    });
    const unexplained = learning({ path: "b.ts" });
    expect(learningsForFile([unexplained, explained, own], "src/a.ts")).toEqual(
      [own, explained],
    );
  });

  it("keeps the newest when there are too many", () => {
    const many = Array.from({ length: 40 }, (_, index) =>
      learning({ title: `Finding ${index}` }),
    );
    expect(learningsForFile(many, "src/a.ts")).toEqual(many.slice(0, 30));
  });
});
