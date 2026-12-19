import { describe, expect, it } from "vitest";
import {
  ASSISTANT_JOB_TOKEN_RESERVATION,
  acceptFirstFinalSubmission,
  boundedTurnOutput,
  estimatePendingInputTokens,
  jobTokenReservation,
} from "./turn-guards";

describe("AI turn guards", () => {
  it("preserves the first valid final submission", () => {
    const submission: { value: { summary: string } | undefined } = {
      value: undefined,
    };

    expect(acceptFirstFinalSubmission(submission, { summary: "first" })).toBe(
      true,
    );
    expect(acceptFirstFinalSubmission(submission, { summary: "later" })).toBe(
      false,
    );
    expect(submission.value).toEqual({ summary: "first" });
  });

  it("reserves pending input before capping output tokens", () => {
    expect(
      boundedTurnOutput({
        pendingInputTokens: 4_000,
        reservedTokens: 10_000,
        consumedTokens: 2_500,
        reservedMicroUsd: 0,
        consumedMicroUsd: 0,
      }),
    ).toEqual({ maxOutputTokens: 3_500 });
  });

  it("rejects a turn whose pending input exhausts its cost reservation", () => {
    expect(
      boundedTurnOutput({
        pendingInputTokens: 2_000,
        reservedTokens: 10_000,
        consumedTokens: 0,
        reservedMicroUsd: 100,
        consumedMicroUsd: 50,
        pricing: {
          promptNanoUsdPerToken: 30,
          completionNanoUsdPerToken: 60,
        },
      }).limit,
    ).toBe("cost_limit");
  });

  it("rejects exhausted prompt cost when completion tokens are free", () => {
    expect(
      boundedTurnOutput({
        pendingInputTokens: 2_000,
        reservedTokens: 10_000,
        consumedTokens: 0,
        reservedMicroUsd: 100,
        consumedMicroUsd: 50,
        pricing: {
          promptNanoUsdPerToken: 30,
          completionNanoUsdPerToken: 0,
        },
      }).limit,
    ).toBe("cost_limit");
  });

  it.each([
    { name: "dense ASCII", value: "a".repeat(20_000) },
    { name: "dense Unicode", value: "你好".repeat(10_000) },
  ])("conservatively reserves long $name input", ({ value }) => {
    const messages = [{ role: "user", content: value }];
    const systemPrompt = value;
    const contentBytes =
      Buffer.byteLength(JSON.stringify(messages)) +
      Buffer.byteLength(systemPrompt);

    expect(estimatePendingInputTokens(messages, systemPrompt)).toBeGreaterThan(
      contentBytes / 2 + 2_000,
    );
  });
});

describe("jobTokenReservation", () => {
  it("stores no cap for a self-hosted job without a review cap", () => {
    for (const maxReviewTokens of [null, undefined, 0]) {
      expect(
        jobTokenReservation({
          kind: "review",
          maxReviewTokens,
          remainingAllowance: null,
        }),
      ).toEqual({ input: 0, output: 0 });
    }
    expect(
      jobTokenReservation({
        kind: "explain",
        maxReviewTokens: 50_000,
        remainingAllowance: null,
      }),
    ).toEqual({ input: 0, output: 0 });
  });

  it("stores the reviewer's cap on a self-hosted review", () => {
    expect(
      jobTokenReservation({
        kind: "review",
        maxReviewTokens: 50_000,
        remainingAllowance: null,
      }),
    ).toEqual({ input: 50_000, output: 0 });
  });

  it("bounds a managed review by what is left of the allowance", () => {
    expect(
      jobTokenReservation({
        kind: "review",
        maxReviewTokens: null,
        remainingAllowance: 3_000_000,
      }),
    ).toEqual({ input: 3_000_000, output: 0 });
    expect(
      jobTokenReservation({
        kind: "review",
        maxReviewTokens: 50_000,
        remainingAllowance: 3_000_000,
      }),
    ).toEqual({ input: 50_000, output: 0 });
    expect(
      jobTokenReservation({
        kind: "review",
        maxReviewTokens: 5_000_000,
        remainingAllowance: 12_345,
      }),
    ).toEqual({ input: 12_345, output: 0 });
  });

  it("keeps a managed question small so other work can still start", () => {
    expect(
      jobTokenReservation({
        kind: "explain",
        maxReviewTokens: null,
        remainingAllowance: 20_000_000,
      }),
    ).toEqual({ input: ASSISTANT_JOB_TOKEN_RESERVATION, output: 0 });
    expect(
      jobTokenReservation({
        kind: "explain",
        maxReviewTokens: 50_000,
        remainingAllowance: 80_000,
      }),
    ).toEqual({ input: 80_000, output: 0 });
  });
});
