/**
 * Evaluation rules shared by the server and the browser.
 *
 * This module must not import zod: the Evaluations page validates cases in the
 * browser with these rules, and the server builds its schema from them.
 */

/** Largest number of cases one dataset can hold. */
export const MAX_DATASET_CASES = 200;
/** Largest number of labeled cases one experiment run can execute. */
export const MAX_RUN_CASES = 50;

export const evalLabels = ["bug", "false_positive", "unlabeled"] as const;
export const evalSplits = ["development", "holdout"] as const;

/** Text fields of a case, with the name shown in messages and their limits. */
export const evalCaseText = {
  title: { name: "case title", max: 180, required: true, trim: true },
  path: { name: "file path", max: 500, required: true, trim: true },
  source: {
    name: "frozen source code",
    max: 100_000,
    required: true,
    trim: false,
  },
  previousSource: {
    name: "previous source",
    max: 100_000,
    required: false,
    trim: false,
  },
  finding: {
    name: "finding or missed bug",
    max: 10_000,
    required: true,
    trim: true,
  },
  existingCode: {
    name: "quoted code",
    max: 10_000,
    required: false,
    trim: false,
  },
  rationale: { name: "rationale", max: 5_000, required: false, trim: false },
} as const;

/** Message for a required text field that is empty. */
export function missingTextMessage(name: string) {
  return `Add the ${name}.`;
}

/** Message for a text field over its length limit. */
export function longTextMessage(name: string, max: number) {
  return `Shorten the ${name} to ${max.toLocaleString("en-US")} characters or fewer.`;
}

/** Returns the first problem with a case draft, or null when it can be saved. */
export function evalCaseProblem(
  draft: Record<keyof typeof evalCaseText, string>,
): string | null {
  for (const [key, rule] of Object.entries(evalCaseText)) {
    const raw = draft[key as keyof typeof evalCaseText] ?? "";
    const value = rule.trim ? raw.trim() : raw;
    if (rule.required && !value) return missingTextMessage(rule.name);
    if (value.length > rule.max) return longTextMessage(rule.name, rule.max);
  }
  return null;
}

export type EvalMode = "discovery" | "verification";
export type EvalLabel = (typeof evalLabels)[number];
export type EvalSplit = (typeof evalSplits)[number];
/** One frozen evaluation case, as stored and validated by the server. */
export type EvalCase = {
  title: string;
  path: string;
  source: string;
  previousSource: string;
  finding: string;
  existingCode: string;
  label: EvalLabel;
  rationale: string;
  split: EvalSplit;
  sourceFindingId?: string;
};
export type EvalPrediction = "report" | "suppress" | "ungraded" | "error";

/** Why a case produced no usable decision, without provider error details. */
export type EvalFailureCategory =
  | "configuration"
  | "authentication"
  | "rate_limit"
  | "timeout"
  | "unreachable"
  | "provider"
  | "invalid_response"
  | "incomplete";

export interface EvalFailure {
  category: EvalFailureCategory;
  /** HTTP status returned by the provider, when there was one. */
  status?: number;
}

export interface EvalOutput {
  prediction: EvalPrediction;
  output: string;
  failure?: EvalFailure;
  originalPrediction?: EvalPrediction;
  gradedBy?: string;
  gradedAt?: string;
  inputTokens: number;
  outputTokens: number;
}

const failureCopy: Record<
  EvalFailureCategory,
  { title: string; hint: string; settings: boolean }
> = {
  configuration: {
    title: "AI provider not configured",
    hint: "The run's provider or model is missing or changed. Check AI assistant settings and start a new run.",
    settings: true,
  },
  authentication: {
    title: "Provider rejected the credentials",
    hint: "Check the API key in AI assistant settings and start a new run.",
    settings: true,
  },
  rate_limit: {
    title: "Provider rate limit reached",
    hint: "Wait for the provider's limit to reset, then start a new run.",
    settings: false,
  },
  timeout: {
    title: "Provider timed out",
    hint: "The model did not answer within 90 seconds. Retry later or choose a faster model.",
    settings: false,
  },
  unreachable: {
    title: "Provider unreachable",
    hint: "The provider's address could not be reached. Check the base URL in AI assistant settings.",
    settings: true,
  },
  provider: {
    title: "Provider returned an error",
    hint: "The provider could not complete the request. Retry in a new run.",
    settings: false,
  },
  invalid_response: {
    title: "Unusable model response",
    hint: "The model's answer could not be read as a decision. Check that the prompt asks for the expected format.",
    settings: false,
  },
  incomplete: {
    title: "Review did not finish",
    hint: "The model stopped without declaring the file reviewed: it either used all six steps or answered without calling finish_file. Check the raw response.",
    settings: false,
  },
};

/** Copy for a failed case whose result has no recorded category. */
const unknownFailureCopy = {
  title: "Execution failed",
  hint: "The cause was not recorded. Check AI assistant settings and retry in a new run.",
  settings: true,
};

/** Describes a stored failure for people inspecting a run. */
export function describeEvalFailure(failure: EvalFailure | undefined) {
  const copy = failure ? failureCopy[failure.category] : unknownFailureCopy;
  return {
    title: failure?.status
      ? `${copy.title} (HTTP ${failure.status})`
      : copy.title,
    hint: copy.hint,
    settings: copy.settings,
  };
}

/** Formats a count with the singular or plural form of its noun. */
export function plural(count: number, singular: string, pluralForm?: string) {
  return `${count.toLocaleString("en-US")} ${
    count === 1 ? singular : (pluralForm ?? `${singular}s`)
  }`;
}

/** Computes case-level metrics only for completed, human-labeled decisions. */
export function evalMetrics(
  rows: { label: EvalLabel; prediction: EvalPrediction }[],
) {
  let tp = 0,
    fp = 0,
    tn = 0,
    fn = 0,
    excluded = 0;
  for (const row of rows) {
    if (
      row.label === "unlabeled" ||
      row.prediction === "error" ||
      row.prediction === "ungraded"
    ) {
      excluded++;
      continue;
    }
    if (row.label === "bug") {
      if (row.prediction === "report") tp++;
      else fn++;
    } else if (row.prediction === "report") fp++;
    else tn++;
  }
  return {
    tp,
    fp,
    tn,
    fn,
    excluded,
    graded: tp + fp + tn + fn,
    precision: tp + fp ? tp / (tp + fp) : null,
    recall: tp + fn ? tp / (tp + fn) : null,
    falsePositiveRate: fp + tn ? fp / (fp + tn) : null,
  };
}
