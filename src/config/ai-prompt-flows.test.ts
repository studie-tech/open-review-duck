import { describe, expect, it } from "vitest";
import { AI_PROMPT_KEYS } from "./ai-prompt-catalog";
import { AI_PROMPT_FLOWS, aiPromptFlowCoverage } from "./ai-prompt-flows";

describe("AI prompt flows", () => {
  it("defines each supported pipeline exactly once", () => {
    const flowIds = AI_PROMPT_FLOWS.map(({ id }) => id);
    expect(flowIds).toEqual(["explanations", "deep_review", "grouping"]);
    expect(new Set(flowIds).size).toBe(flowIds.length);
  });

  it("places every catalog key on exactly one pipeline step", () => {
    const { missing, duplicate } = aiPromptFlowCoverage();
    expect(missing).toEqual([]);
    expect(duplicate).toEqual([]);
    expect(
      AI_PROMPT_FLOWS.flatMap((flow) =>
        flow.nodes.flatMap((node) => [...node.keys]),
      ).length,
    ).toBe(AI_PROMPT_KEYS.length);
  });

  it("keeps repository review on the deep-review pipeline", () => {
    const deepReview = AI_PROMPT_FLOWS.find(
      (flow) => flow.id === "deep_review",
    );
    expect(deepReview?.nodes.map((node) => node.id)).toEqual([
      "plan",
      "scout",
      "change",
      "validate",
      "survey",
      "dedupe",
      "checks",
    ]);
    expect(deepReview?.nodes.flatMap((node) => [...node.keys])).toContain(
      "deep_review.scout.system_repository",
    );
  });
});
