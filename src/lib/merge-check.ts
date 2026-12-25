import { countLabel } from "./plural";

/** The severities the merge check can hold back a pull request for. */
export const MERGE_CHECK_SEVERITIES = ["critical", "high"] as const;
export type MergeCheckSeverity = (typeof MERGE_CHECK_SEVERITIES)[number];

/** What a pull request has to meet before its merge check passes. */
export interface MergeCheckConditions {
  /** Open findings of this severity or above fail the check. */
  severity: MergeCheckSeverity | null;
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
  review?: { finished: boolean; critical: number; high: number };
  units: { signed: number; total: number };
}

/** Tells whether any condition is set. */
export function hasMergeCheck(conditions: MergeCheckConditions) {
  return conditions.severity !== null || conditions.signOffs;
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
  if (conditions.severity !== null && review) {
    const blocking = [
      { count: review.critical, name: "critical" },
      { count: conditions.severity === "high" ? review.high : 0, name: "high" },
    ].filter(({ count }) => count > 0);
    if (blocking.length > 0) {
      const total = blocking.reduce((sum, { count }) => sum + count, 0);
      return {
        state: "failure",
        description: `${countLabel(total, "open finding")}: ${blocking
          .map(({ count, name }) => `${count} ${name}`)
          .join(", ")}`,
      };
    }
  }
  if (conditions.severity !== null && !review) {
    return {
      state: "pending",
      description: "Waiting for an AI review of this revision",
    };
  }
  if (conditions.severity !== null && !review?.finished) {
    return {
      state: "pending",
      description: "The AI review did not cover every file; run it again",
    };
  }
  if (conditions.signOffs && units.signed < units.total) {
    // Without a count, a sign-off changes the status only when it decides it.
    return {
      state: "pending",
      description: "Waiting for every unit to be signed off",
    };
  }
  return {
    state: "success",
    description: [
      conditions.severity === "critical" ? "No critical finding is open" : "",
      conditions.severity === "high"
        ? "No critical or high finding is open"
        : "",
      conditions.signOffs ? "Every unit is signed off" : "",
    ]
      .filter(Boolean)
      .join(". "),
  };
}
