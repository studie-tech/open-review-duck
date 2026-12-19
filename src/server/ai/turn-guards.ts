/** Stores the first valid final submission and rejects every later call. */
export function acceptFirstFinalSubmission<T>(
  submission: { value: T | undefined },
  candidate: T,
) {
  if (submission.value !== undefined) return false;
  submission.value = candidate;
  return true;
}

/** Conservatively estimates the complete pending model input. */
export function estimatePendingInputTokens(
  messages: unknown,
  systemPrompt: string,
) {
  const contentBytes =
    Buffer.byteLength(JSON.stringify(messages)) +
    Buffer.byteLength(systemPrompt);
  // Every content token consumes at least one UTF-8 byte for the supported
  // provider tokenizers. The fixed allowance covers the current tool schemas,
  // role markers, and provider request framing that are not present in content.
  return contentBytes + 2_000;
}

/**
 * Most tokens one assistant job other than a review may reserve.
 *
 * A question or a grouping is small next to a review, and reserving the whole
 * remaining allowance for one would refuse every other start until it ends.
 */
export const ASSISTANT_JOB_TOKEN_RESERVATION = 500_000;

/**
 * Sizes the token reservation stored on a job, which its turns are held to.
 *
 * A review keeps the account's optional per-review cap. With a managed
 * allowance the reservation is also bounded by what is left of it, so a job
 * that starts near the end of the month stops there instead of running past
 * it. Without one (a self-hosted provider) only the per-review cap applies,
 * and zero means unbounded.
 */
export function jobTokenReservation(input: {
  kind: string;
  maxReviewTokens: number | null | undefined;
  remainingAllowance: number | null;
}) {
  const reviewCap =
    input.kind === "review" ? Math.trunc(input.maxReviewTokens ?? 0) : 0;
  const caps: number[] = [];
  if (Number.isFinite(reviewCap) && reviewCap > 0) caps.push(reviewCap);
  if (input.remainingAllowance !== null) {
    caps.push(Math.max(0, Math.trunc(input.remainingAllowance)));
    if (input.kind !== "review") caps.push(ASSISTANT_JOB_TOKEN_RESERVATION);
  }
  if (caps.length === 0) return { input: 0, output: 0 };
  return { input: Math.min(...caps), output: 0 };
}

/** Reserves pending input and cost before calculating a safe output cap. */
export function boundedTurnOutput(input: {
  pendingInputTokens: number;
  reservedTokens: number;
  consumedTokens: number;
  reservedMicroUsd: number;
  consumedMicroUsd: number;
  pricing?: {
    promptNanoUsdPerToken: number;
    completionNanoUsdPerToken: number;
  };
}) {
  let maxOutputTokens = 8_000;
  if (input.reservedTokens > 0) {
    maxOutputTokens = Math.min(
      maxOutputTokens,
      input.reservedTokens - input.consumedTokens - input.pendingInputTokens,
    );
    if (maxOutputTokens < 1) {
      return { limit: "quota_limit" as const, maxOutputTokens: 0 };
    }
  }
  if (input.reservedMicroUsd > 0) {
    if (!input.pricing) {
      return { limit: "cost_limit" as const, maxOutputTokens: 0 };
    }
    const remainingNanoUsd =
      (input.reservedMicroUsd - input.consumedMicroUsd) * 1_000 -
      input.pendingInputTokens * input.pricing.promptNanoUsdPerToken;
    if (remainingNanoUsd < 0) {
      return { limit: "cost_limit" as const, maxOutputTokens: 0 };
    }
    const affordableOutput =
      input.pricing.completionNanoUsdPerToken > 0
        ? Math.floor(remainingNanoUsd / input.pricing.completionNanoUsdPerToken)
        : maxOutputTokens;
    maxOutputTokens = Math.min(maxOutputTokens, affordableOutput);
    if (maxOutputTokens < 1) {
      return { limit: "cost_limit" as const, maxOutputTokens: 0 };
    }
  }
  return { maxOutputTokens: Math.max(1, maxOutputTokens) };
}
