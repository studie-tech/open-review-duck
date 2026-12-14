import { describe, expect, it } from "vitest";
import { parseEvalOutput } from "./evaluation-output";

describe("evaluation output parsing", () => {
  it("reads recorded discovery findings", () => {
    const output = JSON.stringify({
      completed: true,
      findings: [
        {
          title: "Missing guard",
          body: "Null users crash.",
          existing_code: "user.name",
          severity: "HIGH",
          category: "bug",
        },
        "not a finding",
      ],
      summary: "One issue",
    });
    expect(parseEvalOutput("discovery", output)).toEqual({
      kind: "discovery",
      completed: true,
      summary: "One issue",
      findings: [
        {
          title: "Missing guard",
          body: "Null users crash.",
          existingCode: "user.name",
          severity: "high",
          category: "bug",
        },
      ],
    });
  });
  it("reads fenced verification votes like the production parser", () => {
    const output =
      '```json\n{"votes":[{"id":"x","verdict":"refuted","refutation":"Guarded","evidencePath":"a.ts","evidenceLine":3},{"id":"y","verdict":"maybe"}]}\n```';
    expect(parseEvalOutput("verification", output)).toEqual({
      kind: "verification",
      votes: [
        {
          verdict: "refuted",
          refutation: "Guarded",
          evidencePath: "a.ts",
          evidenceLine: 3,
        },
        {
          verdict: "not_refuted",
          refutation: "",
          evidencePath: "",
          evidenceLine: null,
        },
      ],
    });
  });
  it("returns null for output it cannot read", () => {
    expect(parseEvalOutput("verification", "I think it is fine")).toBeNull();
    expect(parseEvalOutput("discovery", '{"votes":[]}')).toBeNull();
    expect(parseEvalOutput("verification", "[1,2]")).toBeNull();
  });
});
