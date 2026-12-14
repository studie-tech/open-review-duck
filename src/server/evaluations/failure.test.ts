import { APICallError, NoSuchModelError, RetryError } from "ai";
import { describe, expect, it } from "vitest";
import { classifyEvaluationFailure } from "./failure";

/** Builds a provider HTTP error as the AI SDK reports it. */
function httpError(statusCode?: number) {
  return new APICallError({
    message: "Provider said no with private details",
    url: "https://provider.test/v1/chat/completions",
    requestBodyValues: {},
    statusCode,
  });
}

describe("evaluation failure classification", () => {
  it.each([
    [401, "authentication"],
    [403, "authentication"],
    [429, "rate_limit"],
    [504, "timeout"],
    [503, "provider"],
  ] as const)("maps HTTP %i to %s", (status, category) => {
    expect(classifyEvaluationFailure(httpError(status), "inference")).toEqual({
      category,
      status,
    });
  });
  it("treats a call without a response as an unreachable provider", () => {
    expect(classifyEvaluationFailure(httpError(), "inference")).toEqual({
      category: "unreachable",
    });
  });
  it("reads the last attempt of a retried call", () => {
    const error = new RetryError({
      message: "Failed after 2 attempts",
      reason: "maxRetriesExceeded",
      errors: [httpError(500), httpError(401)],
    });
    expect(classifyEvaluationFailure(error, "inference")).toEqual({
      category: "authentication",
      status: 401,
    });
  });
  it("recognizes elapsed time limits anywhere in the cause chain", () => {
    const timeout = new DOMException("The operation timed out", "TimeoutError");
    expect(
      classifyEvaluationFailure(
        new Error("wrapped", { cause: timeout }),
        "inference",
      ),
    ).toEqual({ category: "timeout" });
  });
  it("attributes unknown model errors to configuration", () => {
    expect(
      classifyEvaluationFailure(
        new NoSuchModelError({ modelId: "gone", modelType: "languageModel" }),
        "inference",
      ),
    ).toEqual({ category: "configuration" });
    expect(
      classifyEvaluationFailure(
        new Error("Local AI provider is not configured"),
        "model",
      ),
    ).toEqual({ category: "configuration" });
  });
  it("never keeps the provider's message", () => {
    expect(
      JSON.stringify(classifyEvaluationFailure(httpError(500), "inference")),
    ).not.toContain("private");
    expect(
      classifyEvaluationFailure(new Error("socket hang up"), "inference"),
    ).toEqual({ category: "provider" });
  });
});
