import { countLabel } from "./plural";

/** The severities the merge check can hold back a pull request for. */
export const MERGE_CHECK_SEVERITIES = ["critical", "high"] as const;
export type MergeCheckSeverity = (typeof MERGE_CHECK_SEVERITIES)[number];

/** What a pull request has to meet before its merge check passes. */
export interface MergeCheckConditions {
  /** Open findings of this severity or above fail the check. */
  severity: MergeCheckSeverity | null;
  /** Every check of the repository has to pass or be accepted. */
  checks: boolean;
  /** Every unit has to be signed off by someone. */
  signOffs: boolean;
}

/** What the merge check says about a pull request. */
export interface MergeCheckVerdict {
  state: "pending" | "success" | "failure";
  /** One line, short enough for a provider's status. */
  description: string;
}

/** The verdict last reported, and the revision it was reported on. */
export interface ReportedMergeCheck extends MergeCheckVerdict {
  headSha: string;
}

/** What is known about the revision the check is about. */
export interface MergeCheckFacts {
  /** The latest AI review of the revision, unless it has none. */
  review?: {
    finished: boolean;
    critical: number;
    high: number;
    checks: { failed: number; undecided: number; missing: number };
  };
  /** An AI review of the revision has started and not ended yet. */
  reviewing?: boolean;
  /** When the allowance automatic reviews draw on resets, once it is spent. */
  allowanceResetsAt?: Date;
  /** No automatic review comes until a person starts a review. */
  paused?: boolean;
  units: { signed: number; total: number };
}

/** Tells whether any condition is set. */
export function hasMergeCheck(conditions: MergeCheckConditions) {
  return (
    conditions.severity !== null || conditions.checks || conditions.signOffs
  );
}

const resetDay = new Intl.DateTimeFormat("en-US", {
  day: "numeric",
  month: "long",
  timeZone: "UTC",
});

/** Says what a revision without a finished AI review waits for. */
function missingReview({
  allowanceResetsAt,
  paused,
  reviewing,
}: MergeCheckFacts) {
  if (reviewing) return "An AI review of this revision is running";
  if (allowanceResetsAt) {
    return `Not reviewed: the monthly AI allowance is used up until ${resetDay.format(allowanceResetsAt)}`;
  }
  return paused
    ? "Automatic reviews are paused; start one in ReviewDuck"
    : "Waiting for an AI review of this revision";
}

/**
 * Decides whether a revision may be merged.
 *
 * An open finding fails the check; everything that only takes someone to act
 * or a review to finish leaves it pending.
 */
export function mergeCheckVerdict(
  conditions: MergeCheckConditions,
  facts: MergeCheckFacts,
): MergeCheckVerdict {
  const { review, units } = facts;
  const { checks, severity, signOffs } = conditions;
  const problems: string[] = [];
  if (severity !== null && review) {
    const blocking = [
      { count: review.critical, name: "critical" },
      { count: severity === "high" ? review.high : 0, name: "high" },
    ].filter(({ count }) => count > 0);
    if (blocking.length > 0) {
      const total = blocking.reduce((sum, { count }) => sum + count, 0);
      problems.push(
        `${countLabel(total, "open finding")}: ${blocking
          .map(({ count, name }) => `${count} ${name}`)
          .join(", ")}`,
      );
    }
  }
  if (checks && review && review.checks.failed > 0) {
    problems.push(`${countLabel(review.checks.failed, "check")} failed`);
  }
  if (problems.length > 0) {
    return { state: "failure", description: problems.join(". ") };
  }
  if ((severity !== null || checks) && !review) {
    return { state: "pending", description: missingReview(facts) };
  }
  if (severity !== null && !review?.finished) {
    return {
      state: "pending",
      description: "The AI review did not cover every file; run it again",
    };
  }
  if (checks && review && review.checks.missing > 0) {
    return {
      state: "pending",
      description: "The AI review did not run every check; run it again",
    };
  }
  if (checks && review && review.checks.undecided > 0) {
    return {
      state: "pending",
      description: `${countLabel(review.checks.undecided, "check")} could not be decided and needs a reviewer`,
    };
  }
  if (signOffs && units.signed < units.total) {
    // Without a count, a sign-off changes the status only when it decides it.
    return {
      state: "pending",
      description: "Waiting for every unit to be signed off",
    };
  }
  return {
    state: "success",
    description: [
      severity === "critical" ? "No critical finding is open" : "",
      severity === "high" ? "No critical or high finding is open" : "",
      checks ? "Every check passes" : "",
      signOffs ? "Every unit is signed off" : "",
    ]
      .filter(Boolean)
      .join(". "),
  };
}
