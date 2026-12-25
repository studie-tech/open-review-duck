import { assessMergeRisk } from "~/lib/merge-risk";
import { countLabel } from "~/lib/plural";

/** What a pull request asks of the reviewer, the most pressing first. */
const ACTION_KINDS = [
  "recheck",
  "continue",
  "requested",
  "address",
  "start",
  "none",
] as const;

export type NextReviewActionKind = (typeof ACTION_KINDS)[number];

/** The severities worth interrupting someone for. */
export interface PressingFindings {
  critical: number;
  high: number;
}

export interface NextReviewActionInput {
  additions: number;
  assignedToViewer?: boolean;
  authoredByViewer?: boolean;
  /** Units that changed after the reviewer signed them off. */
  changedUnits?: number;
  deletions: number;
  openFindings?: PressingFindings;
  /** When the pull request entered the reviewer's inbox. */
  queuedAt?: Date;
  signedUnits: number;
  state: "open" | "draft" | "merged" | "closed";
  totalUnits: number;
}

export interface NextReviewAction {
  kind: NextReviewActionKind;
  label: string;
  /** Someone waits for this reviewer, who can act on it now. */
  yourMove: boolean;
}

/** Counts the pressing findings of both severities together. */
function pressingCount(findings: PressingFindings | undefined) {
  return (findings?.critical ?? 0) + (findings?.high ?? 0);
}

/** Says what the reviewer can do next about one unfinished review. */
export function nextReviewAction(
  pullRequest: NextReviewActionInput,
): NextReviewAction {
  const { signedUnits, totalUnits } = pullRequest;
  const left = Math.max(0, totalUnits - signedUnits);
  const changed = Math.min(pullRequest.changedUnits ?? 0, left);
  const findings = pressingCount(pullRequest.openFindings);
  const draft = pullRequest.state === "draft";
  if (totalUnits === 0) {
    return { kind: "none", label: "No supported units", yourMove: false };
  }
  if (changed > 0) {
    return {
      kind: "recheck",
      label: `Check ${countLabel(changed, "changed unit")}`,
      yourMove: true,
    };
  }
  if (signedUnits > 0) {
    return {
      kind: "continue",
      label: `Finish ${countLabel(left, "more unit")}`,
      yourMove: true,
    };
  }
  if (pullRequest.authoredByViewer && findings > 0) {
    return {
      kind: "address",
      label: `Address ${countLabel(findings, "finding")}`,
      yourMove: true,
    };
  }
  if (pullRequest.assignedToViewer && !draft) {
    return { kind: "requested", label: "Review requested", yourMove: true };
  }
  return {
    kind: "start",
    label: draft ? "Draft · Ready to start" : "Ready to start",
    yourMove: false,
  };
}

const DAY = 24 * 60 * 60 * 1000;
/** How much longer a risky pull request counts as having waited. */
const RISK_HEAD_START = { high: 3 * DAY, medium: DAY, low: 0 } as const;

/** Judges the risk from what an inbox row knows: its size and its findings. */
function inboxRisk(pullRequest: NextReviewActionInput) {
  const { critical = 0, high = 0 } = pullRequest.openFindings ?? {};
  return assessMergeRisk({
    changedLines: pullRequest.additions + pullRequest.deletions,
    files: [],
    findings: [
      ...Array.from({ length: critical }, () => ({ severity: "critical" })),
      ...Array.from({ length: high }, () => ({ severity: "high" })),
    ],
  }).level;
}

/**
 * Orders pull requests by what they ask of the reviewer.
 *
 * The reviewer's own move comes first, then work that is ready, with drafts
 * after it. Among equals the one that waited longest leads, and a risky one
 * counts as if it had waited a few days longer.
 */
export function compareNextReviewActions(
  left: NextReviewActionInput,
  right: NextReviewActionInput,
) {
  const actionOrder =
    ACTION_KINDS.indexOf(nextReviewAction(left).kind) -
    ACTION_KINDS.indexOf(nextReviewAction(right).kind);
  if (actionOrder !== 0) return actionOrder;
  const draftOrder =
    Number(left.state === "draft") - Number(right.state === "draft");
  if (draftOrder !== 0) return draftOrder;
  return waitingSince(left) - waitingSince(right);
}

/** When the wait began, moved back for a risky pull request. */
function waitingSince(pullRequest: NextReviewActionInput) {
  return (
    (pullRequest.queuedAt?.getTime() ?? 0) -
    RISK_HEAD_START[inboxRisk(pullRequest)]
  );
}
