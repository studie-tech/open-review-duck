/**
 * Cost and duration model for a repository code audit or compliance check.
 *
 * A file agent's prompt carries the whole file, and every one of its turns
 * resends that prompt, so a file costs a fixed overhead (instructions, tool
 * schemas, rulebook, its own reasoning) plus an amount proportional to its
 * size. The two terms are fitted from file reviews this workspace has already
 * finished; without enough of them the defaults below stand in.
 */

/** A finished file review the model learns from. */
export interface FileReviewSample {
  /** Size of the reviewed file's source. */
  sourceBytes: number;
  /** Tokens the file agent spent, input and output together. */
  tokens: number;
  /** Wall-clock seconds from its first turn to its last, when known. */
  seconds: number | null;
}

/** A finished cross-file survey the model learns from. */
export interface SurveySample {
  tokens: number;
  seconds: number | null;
}

export interface TokenCostModel {
  /** Tokens every file costs regardless of its size. */
  perFileTokens: number;
  /** Additional tokens per byte of the file's source. */
  tokensPerByte: number;
}

/**
 * The fallback before a workspace has finished enough file reviews.
 *
 * On the managed model, files averaging 129 KB of source cost about 124k
 * tokens each in a repository audit: three turns over a prompt that holds the
 * file at roughly 0.27 tokens per byte, plus about 20k of fixed overhead. That
 * is a single observation, hence the wide range applied to these defaults.
 */
export const DEFAULT_TOKEN_COST_MODEL: TokenCostModel = {
  perFileTokens: 20_000,
  tokensPerByte: 0.8,
};

/** Seconds one file agent was observed to take on the managed model. */
export const DEFAULT_FILE_SECONDS = 45;
export const DEFAULT_SURVEY_TOKENS = 150_000;
export const DEFAULT_SURVEY_SECONDS = 90;

/** Fewer finished files than this and the fit is noise, so defaults apply. */
export const MIN_CALIBRATION_SAMPLES = 8;

/** How far the actual total may plausibly land from the expected one. */
const RANGE = {
  history: { low: 0.7, high: 1.4 },
  default: { low: 0.5, high: 2 },
} as const;

/**
 * Fits `tokens = perFileTokens + tokensPerByte * bytes` by least squares.
 *
 * Both terms are kept non-negative, because a negative overhead or a negative
 * per-byte cost would make some file look free. When the samples cannot
 * separate the terms (all files the same size) the mean cost is all overhead.
 */
export function fitTokenCostModel(
  samples: readonly FileReviewSample[],
): TokenCostModel | null {
  if (samples.length < MIN_CALIBRATION_SAMPLES) return null;
  const n = samples.length;
  const meanBytes = samples.reduce((sum, s) => sum + s.sourceBytes, 0) / n;
  const meanTokens = samples.reduce((sum, s) => sum + s.tokens, 0) / n;
  let covariance = 0;
  let variance = 0;
  for (const sample of samples) {
    covariance +=
      (sample.sourceBytes - meanBytes) * (sample.tokens - meanTokens);
    variance += (sample.sourceBytes - meanBytes) ** 2;
  }
  if (variance === 0 || covariance <= 0) {
    return { perFileTokens: Math.max(0, meanTokens), tokensPerByte: 0 };
  }
  const tokensPerByte = covariance / variance;
  const perFileTokens = meanTokens - tokensPerByte * meanBytes;
  if (perFileTokens >= 0) return { perFileTokens, tokensPerByte };
  // The overhead cannot be negative; refit through the origin instead, where
  // the least-squares slope is Σxy / Σx².
  let crossProducts = 0;
  let squaredBytes = 0;
  for (const sample of samples) {
    crossProducts += sample.sourceBytes * sample.tokens;
    squaredBytes += sample.sourceBytes ** 2;
  }
  return {
    perFileTokens: 0,
    tokensPerByte: squaredBytes > 0 ? crossProducts / squaredBytes : 0,
  };
}

/** Returns the median of the known values, or null when there are none. */
function median(values: readonly (number | null)[]): number | null {
  const known = values
    .filter((value): value is number => value !== null && value > 0)
    .sort((left, right) => left - right);
  if (known.length === 0) return null;
  const middle = Math.floor(known.length / 2);
  return known.length % 2
    ? (known[middle] as number)
    : ((known[middle - 1] as number) + (known[middle] as number)) / 2;
}

export interface RepositoryRunEstimateInput {
  /** The files the run would review, in any order. */
  files: ReadonlyArray<{
    path: string;
    sourceBytes: number;
    changedLineCount: number;
  }>;
  waivedCount: number;
  survey: boolean;
  fileSamples: readonly FileReviewSample[];
  surveySamples: readonly SurveySample[];
  /** Files reviewed at the same time. */
  slots: number;
  /** The run's wall-clock ceiling. */
  maxDurationMs: number;
  /** Tokens left this month, or null where no managed allowance applies. */
  remainingTokens: number | null;
}

/** Predicts what one repository run will review, cost, and take. */
export function estimateRepositoryRun(input: RepositoryRunEstimateInput) {
  const fitted = fitTokenCostModel(input.fileSamples);
  const model = fitted ?? DEFAULT_TOKEN_COST_MODEL;
  const basis = fitted ? ("history" as const) : ("default" as const);
  /** Predicts one file's tokens from its source size. */
  const fileTokens = (sourceBytes: number) =>
    model.perFileTokens + model.tokensPerByte * sourceBytes;
  // A run dispatches its widest changes first, then by path, so those are the
  // files a time limit lets through.
  const inDispatchOrder = [...input.files]
    .sort(
      (left, right) =>
        right.changedLineCount - left.changedLineCount ||
        (left.path < right.path ? -1 : left.path > right.path ? 1 : 0),
    )
    .map(({ sourceBytes }) => sourceBytes);
  const surveyTokens =
    input.survey && input.surveySamples.length > 0
      ? (median(input.surveySamples.map(({ tokens }) => tokens)) ??
        DEFAULT_SURVEY_TOKENS)
      : input.survey
        ? DEFAULT_SURVEY_TOKENS
        : 0;
  const filesTokens = inDispatchOrder.reduce(
    (sum, bytes) => sum + fileTokens(bytes),
    0,
  );
  const expected = Math.round(filesTokens + surveyTokens);
  const range = RANGE[basis];

  const slots = Math.max(1, input.slots);
  const perFileSeconds =
    median(input.fileSamples.map(({ seconds }) => seconds)) ??
    DEFAULT_FILE_SECONDS;
  const surveySeconds = input.survey
    ? (median(input.surveySamples.map(({ seconds }) => seconds)) ??
      DEFAULT_SURVEY_SECONDS)
    : 0;
  const rounds = Math.ceil(inDispatchOrder.length / slots);
  const expectedSeconds = Math.round(rounds * perFileSeconds + surveySeconds);
  const limitSeconds = Math.floor(input.maxDurationMs / 1000);
  const filesWithinLimit =
    expectedSeconds > limitSeconds
      ? Math.min(
          inDispatchOrder.length,
          Math.floor(limitSeconds / perFileSeconds) * slots,
        )
      : inDispatchOrder.length;
  const tokensWithinLimit =
    filesWithinLimit < inDispatchOrder.length
      ? Math.round(
          inDispatchOrder
            .slice(0, filesWithinLimit)
            .reduce((sum, bytes) => sum + fileTokens(bytes), 0),
        )
      : expected;

  return {
    files: {
      selected: inDispatchOrder.length,
      waived: input.waivedCount,
      sourceBytes: inDispatchOrder.reduce((sum, bytes) => sum + bytes, 0),
      survey: input.survey,
    },
    tokens: {
      low: Math.round(expected * range.low),
      expected,
      high: Math.round(expected * range.high),
      basis,
      sampleCount: fitted ? input.fileSamples.length : 0,
      perFileTokens: Math.round(model.perFileTokens),
      tokensPerByte: Math.round(model.tokensPerByte * 100) / 100,
    },
    duration: {
      expectedSeconds,
      perFileSeconds: Math.round(perFileSeconds),
      slots,
      limitSeconds,
      /** Files the time limit lets through; all of them when it fits. */
      filesWithinLimit,
      tokensWithinLimit,
    },
    allowance:
      input.remainingTokens === null
        ? null
        : {
            remainingTokens: input.remainingTokens,
            /** Expected spend as a share of what is left; null when none is. */
            expectedShare:
              input.remainingTokens > 0
                ? expected / input.remainingTokens
                : null,
            /** The likely spend, time limit included, exceeds what is left. */
            exceeds:
              Math.min(expected, tokensWithinLimit) > input.remainingTokens,
          },
  };
}

export type RepositoryRunEstimate = ReturnType<typeof estimateRepositoryRun>;
