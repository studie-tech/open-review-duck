import type {
  EvalCase,
  EvalMode,
  EvalPrediction,
  EvalSplit,
} from "~/lib/evaluation-rules";

export const labelNames: Record<EvalCase["label"], string> = {
  bug: "Real bug",
  false_positive: "False positive",
  unlabeled: "Needs labeling",
};
export const splitNames: Record<EvalSplit, string> = {
  development: "Development",
  holdout: "Holdout",
};
export const stageNames: Record<EvalMode, string> = {
  discovery: "Frozen-file discovery",
  verification: "Finding verification",
};
export const shortStageNames: Record<EvalMode, string> = {
  discovery: "Discovery",
  verification: "Verification",
};

export type EvaluationTab = "cases" | "experiment";

/** The page state kept in the address bar so it survives reloads and links. */
export interface EvaluationLocation {
  dataset: string;
  tab: EvaluationTab;
  run: string;
  baseline: string;
}

/** Reads the page state from search parameters, ignoring malformed values. */
export function readEvaluationLocation(
  params: Record<string, string | string[] | undefined>,
): EvaluationLocation {
  /** Reads one identifier parameter, or an empty string. */
  const value = (key: string) => {
    const raw = params[key];
    const text = Array.isArray(raw) ? raw[0] : raw;
    return text && /^[0-9a-f-]{36}$/i.test(text) ? text : "";
  };
  return {
    dataset: value("dataset"),
    tab: params.tab === "experiments" ? "experiment" : "cases",
    run: value("run"),
    baseline: value("baseline"),
  };
}

/** Writes the page state into a query string, keeping unrelated parameters. */
export function evaluationSearch(
  current: string,
  location: EvaluationLocation,
): string {
  const params = new URLSearchParams(current);
  /** Writes a parameter, removing it when empty. */
  const set = (key: string, value: string) => {
    if (value) params.set(key, value);
    else params.delete(key);
  };
  set("dataset", location.dataset);
  set("tab", location.tab === "experiment" ? "experiments" : "");
  set("run", location.tab === "experiment" ? location.run : "");
  set(
    "baseline",
    location.tab === "experiment" && location.run ? location.baseline : "",
  );
  const search = params.toString();
  return search ? `?${search}` : "";
}

/** Splits a path so the file name can stay visible when the folder shortens. */
export function splitPath(path: string) {
  const slash = path.lastIndexOf("/");
  return slash < 0
    ? { directory: "", name: path }
    : { directory: path.slice(0, slash + 1), name: path.slice(slash + 1) };
}

/** Matches a case against the search text across every annotated field. */
export function matchesCaseSearch(
  row: Pick<EvalCase, "title" | "path" | "finding" | "rationale">,
  query: string,
) {
  const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (!terms.length) return true;
  const haystack =
    `${row.title}\n${row.path}\n${row.finding}\n${row.rationale}`.toLowerCase();
  return terms.every((term) => haystack.includes(term));
}

export type CaseOutcome =
  | "pass"
  | "missed_bug"
  | "false_alarm"
  | "needs_matching"
  | "failed"
  | "unlabeled"
  | "running"
  | "pending"
  | "skipped"
  | "not_executed";

export const outcomeNames: Record<CaseOutcome, string> = {
  pass: "Pass",
  missed_bug: "Missed bug",
  false_alarm: "False alarm",
  needs_matching: "Needs matching",
  failed: "Execution failed",
  unlabeled: "Unlabeled",
  running: "Running…",
  pending: "Pending",
  skipped: "Skipped (cancelled)",
  not_executed: "Not executed",
};

export type EvalOutcomeTone = "pass" | "fail" | "neutral";

/** Whether an outcome passed, failed, or cannot be judged (yet). */
export const outcomeTones: Record<CaseOutcome, EvalOutcomeTone> = {
  pass: "pass",
  missed_bug: "fail",
  false_alarm: "fail",
  failed: "fail",
  needs_matching: "neutral",
  unlabeled: "neutral",
  running: "neutral",
  pending: "neutral",
  skipped: "neutral",
  not_executed: "neutral",
};

/** Names the outcome of one case, including cases the run has not reached. */
export function caseOutcome(
  label: EvalCase["label"],
  prediction: EvalPrediction | undefined,
  run: { status: string; inFlight: boolean },
): CaseOutcome {
  if (!prediction) {
    if (run.status === "running") return run.inFlight ? "running" : "pending";
    if (run.status === "cancelled") return "skipped";
    return "not_executed";
  }
  if (prediction === "ungraded") return "needs_matching";
  if (prediction === "error") return "failed";
  if (label === "unlabeled") return "unlabeled";
  if (prediction === (label === "bug" ? "report" : "suppress")) return "pass";
  return label === "bug" ? "missed_bug" : "false_alarm";
}

/** Reports whether an outcome is a scored, correct decision. */
export function isScored(outcome: CaseOutcome) {
  return (
    outcome === "pass" || outcome === "missed_bug" || outcome === "false_alarm"
  );
}

/** Classifies how a case changed between a baseline and the candidate. */
export function outcomeChange(
  before: CaseOutcome,
  after: CaseOutcome,
): "fixed" | "regressed" | "changed" | null {
  if (before === after) return null;
  if (isScored(before) && isScored(after))
    return after === "pass"
      ? "fixed"
      : before === "pass"
        ? "regressed"
        : "changed";
  return "changed";
}

/** Formats a metric difference in percentage points, with an explicit sign. */
export function formatDelta(current: number | null, baseline: number | null) {
  if (current === null || baseline === null) return null;
  const points = Math.round(current * 100) - Math.round(baseline * 100);
  if (points === 0) return "±0 pts";
  return `${points > 0 ? "+" : "−"}${Math.abs(points)} pts`;
}

/** Keeps polling briefly after a cancellation so an in-flight case appears. */
export function runPollInterval(
  run:
    | {
        status: string;
        completedAt: Date | null;
        pending: number;
      }
    | undefined,
  now = Date.now(),
): number | false {
  if (!run) return false;
  if (run.status === "running") return 2_000;
  // An in-flight case may finish after cancellation, but never later than the
  // 90-second inference timeout plus a few seconds to persist its result.
  if (
    run.status === "cancelled" &&
    run.pending > 0 &&
    run.completedAt &&
    now - run.completedAt.getTime() < 100_000
  )
    return 3_000;
  return false;
}

/** Moves keyboard focus between tabs following the WAI-ARIA tabs pattern. */
export function nextTabIndex(key: string, index: number, count: number) {
  if (key === "ArrowRight") return (index + 1) % count;
  if (key === "ArrowLeft") return (index - 1 + count) % count;
  if (key === "Home") return 0;
  if (key === "End") return count - 1;
  return null;
}
