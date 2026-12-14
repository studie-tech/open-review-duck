import { describe, expect, it } from "vitest";
import { parseEvalOutput } from "./evaluation-output";

const example = { id: "case", path: "a.ts" };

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
    expect(parseEvalOutput("discovery", output, example)).toEqual({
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
  it("keeps only the vote production counts for the case", () => {
    const output =
      '```json\n{"votes":[{"id":"case","verdict":"refuted","refutation":"Guarded","evidencePath":"a.ts","evidenceLine":3},{"id":"other","verdict":"maybe"},{"verdict":"refuted","refutation":"No id","evidencePath":"a.ts"}]}\n```';
    expect(parseEvalOutput("verification", output, example)).toEqual({
      kind: "verification",
      votes: [
        {
          verdict: "refuted",
          refutation: "Guarded",
          evidencePath: "a.ts",
          evidenceLine: 3,
        },
      ],
    });
  });
  it("ignores unrequested and unidentified votes", () => {
    const output = JSON.stringify({
      votes: [
        {
          id: "other",
          verdict: "refuted",
          refutation: "Elsewhere",
          evidencePath: "a.ts",
        },
        { verdict: "refuted", refutation: "No id", evidencePath: "a.ts" },
        { id: "case", verdict: "not_refuted" },
      ],
    });
    expect(parseEvalOutput("verification", output, example)).toEqual({
      kind: "verification",
      votes: [
        {
          verdict: "not_refuted",
          refutation: "",
          evidencePath: "",
          evidenceLine: null,
        },
      ],
    });
  });
  it("counts no vote when any id repeats", () => {
    const output = JSON.stringify({
      votes: [
        { id: "case", verdict: "not_refuted" },
        { id: "other", verdict: "not_refuted" },
        { id: "other", verdict: "refuted" },
      ],
    });
    expect(parseEvalOutput("verification", output, example)).toEqual({
      kind: "verification",
      votes: [],
    });
  });
  it("marks unsupported refutations unverified", () => {
    for (const vote of [
      { refutation: "", evidencePath: "a.ts" },
      { refutation: "Guarded", evidencePath: "" },
      { refutation: "Guarded", evidencePath: "b.ts" },
    ])
      expect(
        parseEvalOutput(
          "verification",
          JSON.stringify({
            votes: [{ id: "case", verdict: "refuted", ...vote }],
          }),
          example,
        ),
      ).toMatchObject({ votes: [{ verdict: "unverified" }] });
  });
  it("returns null for output it cannot read", () => {
    expect(
      parseEvalOutput("verification", "I think it is fine", example),
    ).toBeNull();
    expect(parseEvalOutput("discovery", '{"votes":[]}', example)).toBeNull();
    expect(parseEvalOutput("verification", "[1,2]", example)).toBeNull();
  });
});
