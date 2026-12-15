import { describe, expect, it } from "vitest";
import {
  DEFAULT_FILE_SECONDS,
  DEFAULT_SURVEY_TOKENS,
  DEFAULT_TOKEN_COST_MODEL,
  estimateRepositoryRun,
  type FileReviewSample,
  fitTokenCostModel,
} from "./run-estimate-model";

/** Builds samples that follow `tokens = overhead + perByte * bytes` exactly. */
function linearSamples(
  overhead: number,
  perByte: number,
  sizes: number[],
  seconds = 30,
): FileReviewSample[] {
  return sizes.map((sourceBytes) => ({
    sourceBytes,
    tokens: overhead + perByte * sourceBytes,
    seconds,
  }));
}

/** One selected file; its path and change width only matter for ordering. */
function file(sourceBytes: number, changedLineCount = 1, path = "src/a.ts") {
  return { path, sourceBytes, changedLineCount };
}

const base = {
  waivedCount: 0,
  survey: false,
  surveySamples: [],
  slots: 4,
  maxDurationMs: 1_800_000,
  remainingTokens: null,
};

describe("fitTokenCostModel", () => {
  it("recovers the overhead and per-byte cost of exact samples", () => {
    const model = fitTokenCostModel(
      linearSamples(
        15_000,
        0.5,
        [1_000, 4_000, 9_000, 20_000, 2_000, 7_000, 12_000, 30_000],
      ),
    );
    expect(model?.perFileTokens).toBeCloseTo(15_000, 3);
    expect(model?.tokensPerByte).toBeCloseTo(0.5, 6);
  });

  it("needs enough finished files before trusting a fit", () => {
    expect(fitTokenCostModel(linearSamples(1, 1, [1, 2, 3]))).toBeNull();
  });

  it("treats a cost that does not grow with size as overhead", () => {
    const model = fitTokenCostModel(
      [1, 2, 3, 4, 5, 6, 7, 8].map((index) => ({
        sourceBytes: index * 1_000,
        tokens: 40_000 - index * 10,
        seconds: null,
      })),
    );
    expect(model?.tokensPerByte).toBe(0);
    expect(model?.perFileTokens).toBeCloseTo(39_955, 0);
  });

  it("refits through the origin rather than return a negative overhead", () => {
    const model = fitTokenCostModel(
      linearSamples(
        -5_000,
        2,
        [10_000, 20_000, 30_000, 40_000, 50_000, 60_000, 70_000, 80_000],
      ),
    );
    expect(model?.perFileTokens).toBe(0);
    expect(model?.tokensPerByte).toBeGreaterThan(0);
  });

  it("refits through the origin by least squares", () => {
    const model = fitTokenCostModel([
      ...Array.from({ length: 7 }, () => ({
        sourceBytes: 50_000,
        tokens: 10_000,
        seconds: null,
      })),
      { sourceBytes: 100_000, tokens: 1_000_000, seconds: null },
    ]);
    // Σxy / Σx² = (7·5e8 + 1e11) / (7·2.5e9 + 1e10) = 1.035e11 / 2.75e10.
    expect(model?.perFileTokens).toBe(0);
    expect(model?.tokensPerByte).toBeCloseTo(3.7636, 3);
  });
});

describe("estimateRepositoryRun", () => {
  it("uses the defaults with a wide range when there is no history", () => {
    const estimate = estimateRepositoryRun({
      ...base,
      files: [file(10_000), file(30_000)],
      fileSamples: [],
    });
    const expected =
      2 * DEFAULT_TOKEN_COST_MODEL.perFileTokens +
      DEFAULT_TOKEN_COST_MODEL.tokensPerByte * 40_000;
    expect(estimate.tokens).toMatchObject({
      basis: "default",
      sampleCount: 0,
      expected,
      low: Math.round(expected * 0.5),
      high: Math.round(expected * 2),
    });
    expect(estimate.duration.perFileSeconds).toBe(DEFAULT_FILE_SECONDS);
  });

  it("calibrates from history and narrows the range", () => {
    const estimate = estimateRepositoryRun({
      ...base,
      files: [file(10_000)],
      fileSamples: linearSamples(
        10_000,
        1,
        [1_000, 2_000, 3_000, 4_000, 5_000, 6_000, 7_000, 8_000],
      ),
    });
    expect(estimate.tokens.basis).toBe("history");
    expect(estimate.tokens.sampleCount).toBe(8);
    expect(estimate.tokens.expected).toBe(20_000);
    expect(estimate.tokens.low).toBe(14_000);
    expect(estimate.tokens.high).toBe(28_000);
  });

  it("adds the survey and counts files and waivers", () => {
    const estimate = estimateRepositoryRun({
      ...base,
      waivedCount: 3,
      survey: true,
      files: [file(0)],
      fileSamples: [],
    });
    expect(estimate.files).toEqual({
      selected: 1,
      waived: 3,
      sourceBytes: 0,
      survey: true,
    });
    expect(estimate.tokens.expected).toBe(
      DEFAULT_TOKEN_COST_MODEL.perFileTokens + DEFAULT_SURVEY_TOKENS,
    );
  });

  it("schedules files across slots and reports what the time limit admits", () => {
    // Byte size runs against change width, so the admitted files show which
    // order the estimate follows.
    const files = Array.from({ length: 100 }, (_, index) =>
      file(
        (index + 1) * 1_000,
        100 - index,
        `src/file-${String(index).padStart(3, "0")}.ts`,
      ),
    );
    const estimate = estimateRepositoryRun({
      ...base,
      files,
      slots: 4,
      maxDurationMs: 10 * 60_000,
      fileSamples: linearSamples(
        10_000,
        1,
        [1, 2, 3, 4, 5, 6, 7, 8].map((n) => n * 1_000),
        60,
      ),
    });
    // 25 rounds of 60 s against a 600 s ceiling: 10 rounds of 4 files fit.
    expect(estimate.duration.expectedSeconds).toBe(1_500);
    expect(estimate.duration.filesWithinLimit).toBe(40);
    // The widest changes run first, so they are the ones the limit admits.
    const widestForty = files
      .slice(0, 40)
      .reduce((sum, { sourceBytes }) => sum + 10_000 + sourceBytes, 0);
    expect(estimate.duration.tokensWithinLimit).toBe(widestForty);
  });

  it("says plainly when the run would exceed what is left", () => {
    const files = [file(100_000)];
    const within = estimateRepositoryRun({
      ...base,
      files,
      fileSamples: [],
      remainingTokens: 1_000_000,
    });
    expect(within.allowance).toEqual({
      remainingTokens: 1_000_000,
      expectedShare: 0.1,
      exceeds: false,
    });
    const over = estimateRepositoryRun({
      ...base,
      files,
      fileSamples: [],
      remainingTokens: 50_000,
    });
    expect(over.allowance?.exceeds).toBe(true);
    const none = estimateRepositoryRun({
      ...base,
      files,
      fileSamples: [],
      remainingTokens: 0,
    });
    expect(none.allowance).toMatchObject({
      expectedShare: null,
      exceeds: true,
    });
  });
});
