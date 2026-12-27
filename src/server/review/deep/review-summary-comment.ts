import { countLabel } from "~/lib/plural";
import type { ReviewCheckOutcome } from "~/lib/review-check";

/** Hidden text that tells the summary apart from everybody else's comments. */
const SUMMARY_MARKER = "<!-- reviewduck:review-summary -->";

/** How many findings the comment names before it counts the rest. */
const LISTED_FINDINGS = 20;

const SEVERITIES = ["critical", "high", "medium", "low"] as const;

interface SummaryFinding {
  severity: string;
  title: string;
  path: string;
  startLine: number;
  endLine: number | null;
}

interface SummaryCheck {
  name: string;
  outcome: ReviewCheckOutcome;
  explanation: string;
  accepted: boolean;
}

/** Reports whether a provider comment is a review summary. */
export function isReviewSummaryComment(body: string) {
  return body.trimEnd().endsWith(SUMMARY_MARKER);
}

/**
 * Writes model text as one line of plain Markdown.
 *
 * A finding's title is derived from the code under review, so whoever wrote
 * that code must not be able to notify people, link issues or place markup in
 * a comment posted under the reviewer's name.
 */
function plainInlineText(text: string) {
  return text
    .replace(/\s+/g, " ")
    .trim()
    .replace(/[\\`*_[\]<>|~&!]/g, "\\$&")
    .replace(/[@#](?=[\w-])/g, "$&\u200b")
    .replace(/:\/\//g, ":\u200b//");
}

/** Writes a path as inline code, whatever characters the file name holds. */
function inlineCode(text: string) {
  const line = text.replace(/\s+/g, " ");
  const longest = Math.max(
    0,
    ...[...line.matchAll(/`+/g)].map(([run]) => run.length),
  );
  const fence = "`".repeat(longest + 1);
  return longest > 0 ? `${fence} ${line} ${fence}` : `${fence}${line}${fence}`;
}

/** Names a finding's lines the way editors and terminals do. */
function findingLocation(finding: SummaryFinding) {
  const end =
    finding.endLine !== null && finding.endLine > finding.startLine
      ? `-${finding.endLine}`
      : "";
  return inlineCode(`${finding.path}:${finding.startLine}${end}`);
}

/** Counts findings per severity, most severe first. */
function severityBreakdown(findings: readonly SummaryFinding[]) {
  return SEVERITIES.flatMap((severity) => {
    const count = findings.filter(
      (finding) => finding.severity === severity,
    ).length;
    return count > 0 ? [`${count} ${severity}`] : [];
  }).join(", ");
}

/** How many of the changed files the review read, left out, or lost. */
interface SummaryFiles {
  /** Includes the unchanged ones. */
  reviewed: number;
  /** Not changed since an earlier review, whose findings still count. */
  unchanged: number;
  skipped: number;
  failed: number;
}

/** Says what the review covered, naming anything it did not read. */
function coverageText(headSha: string, files: SummaryFiles) {
  return [
    `Reviewed ${countLabel(files.reviewed, "file")} at ${inlineCode(headSha.slice(0, 9))}${files.unchanged > 0 ? `, ${files.unchanged} of them unchanged since an earlier review` : ""}.`,
    files.failed > 0
      ? `${countLabel(files.failed, "file")} not reviewed yet; the next review continues with ${files.failed === 1 ? "it" : "them"}.`
      : "",
    files.skipped > 0 ? `Skipped ${countLabel(files.skipped, "file")}.` : "",
  ]
    .filter(Boolean)
    .join(" ");
}

/** Lists how the repository's own checks came out, unmet ones by name. */
function checksText(checks: readonly SummaryCheck[]) {
  const open = checks.filter(
    ({ accepted, outcome }) => outcome !== "passed" && !accepted,
  );
  const met = checks.length - open.length;
  if (checks.length === 0) return "";
  return [
    `**Checks:** ${met} of ${countLabel(checks.length, "check")} met`,
    ...open.map(
      ({ explanation, name, outcome }) =>
        `- **${outcome === "failed" ? "failed" : "undecided"}** ${plainInlineText(name)}${explanation ? `: ${plainInlineText(explanation)}` : ""}`,
    ),
  ].join("\n");
}

/** Writes the comment that sums up one finished review. */
export function reviewSummaryComment(input: {
  headSha: string;
  files: SummaryFiles;
  findings: readonly SummaryFinding[];
  checks: readonly SummaryCheck[];
  /** How many findings of the review before it the code no longer has. */
  addressed: number;
  /** Opens the review in ReviewDuck; absent when others cannot reach it. */
  reviewUrl?: string;
}) {
  const { findings } = input;
  const listed = findings.slice(0, LISTED_FINDINGS);
  const unlisted = findings.length - listed.length;
  return [
    findings.length === 0
      ? `### ReviewDuck found no issues${input.files.failed > 0 ? " so far" : ""}`
      : `### ReviewDuck found ${countLabel(findings.length, "issue")}: ${severityBreakdown(findings)}`,
    listed
      .map(
        (finding) =>
          `- **${finding.severity}** ${plainInlineText(finding.title)} (${findingLocation(finding)})`,
      )
      .concat(unlisted > 0 ? [`- and ${unlisted} more`] : [])
      .join("\n"),
    checksText(input.checks),
    [
      coverageText(input.headSha, input.files),
      input.addressed > 0
        ? `${countLabel(input.addressed, "earlier finding")} addressed.`
        : "",
    ]
      .filter(Boolean)
      .join(" "),
    input.reviewUrl ? `[Review in ReviewDuck](${input.reviewUrl})` : "",
    SUMMARY_MARKER,
  ]
    .filter(Boolean)
    .join("\n\n");
}
