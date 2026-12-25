import { nextReviewAction } from "~/lib/next-review-action";
import { countLabel } from "~/lib/plural";
import { prioritizeInbox } from "~/lib/priority-inbox";
import { partitionReviewQueue } from "~/lib/review-queue";
import type { RouterOutputs } from "~/trpc/react";

type Inbox = RouterOutputs["review"]["dashboard"];
type Workspace = RouterOutputs["review"]["workspace"];
type Review = RouterOutputs["review"]["deepReviewFindings"];
type Finding = NonNullable<Review>["findings"][number];
type Scan = RouterOutputs["scan"]["results"];

/** Most units one answer lists. */
const LISTED_UNITS = 200;

/** Shortens a commit hash as Git does. */
function shortSha(sha: string) {
  return sha.slice(0, 8);
}

/** Names the lines of a piece of code. */
function lines({
  endLine,
  startLine,
}: {
  endLine: number | null;
  startLine: number | null;
}) {
  if (startLine === null) return "";
  return endLine === null || endLine === startLine
    ? `:${startLine}`
    : `:${startLine}-${endLine}`;
}

/** Fences code, however many backticks the code itself holds. */
function fenced(code: string) {
  const longest = Math.max(
    2,
    ...(code.match(/`+/g) ?? []).map(({ length }) => length),
  );
  const fence = "`".repeat(longest + 1);
  return `${fence}\n${code}\n${fence}`;
}

/**
 * Lists the pull requests in someone's inbox, the most pressing first. The
 * inbox itself holds no provider links, so they come by pull request.
 */
export function inboxReport(inbox: Inbox, links: ReadonlyMap<string, string>) {
  const { needsReview } = partitionReviewQueue(inbox);
  if (needsReview.length === 0) return "The inbox is empty.";
  return prioritizeInbox(needsReview)
    .map((pullRequest) => {
      const { id, number, repositoryName, repositoryOwner, title } =
        pullRequest;
      return [
        `- ${title} (${repositoryOwner}/${repositoryName} #${number})`,
        `  ${links.get(id)}`,
        `  ${nextReviewAction(pullRequest).label}, ${pullRequest.signedUnits} of ${countLabel(pullRequest.totalUnits, "unit")} signed off`,
      ].join("\n");
    })
    .join("\n");
}

/** Says how far a review is and which changed units are still open. */
export function reviewReport({ pullRequest, snapshot, units }: Workspace) {
  const heading = [
    `# ${pullRequest.title}`,
    `${pullRequest.webUrl} (${pullRequest.state}, ${pullRequest.sourceBranch} into ${pullRequest.targetBranch})`,
  ];
  if (!snapshot) {
    return [...heading, "", "ReviewDuck has not prepared it yet."].join("\n");
  }
  const open = units.filter(({ status }) => status !== "signed_off");
  const paths = [...new Set(open.map(({ path }) => path))];
  const listed = open.slice(0, LISTED_UNITS);
  return [
    ...heading,
    `Prepared revision: ${snapshot.headSha}`,
    `Signed off: ${units.length - open.length} of ${countLabel(units.length, "unit")}`,
    ...(open.length === 0
      ? []
      : ["", `## Not signed off, in ${countLabel(paths.length, "file")}`]),
    ...listed.map(
      ({ changedSinceSignOff, name, path, status, ...unit }) =>
        `- ${name} in ${path}${lines(unit)}${
          changedSinceSignOff
            ? " (changed since it was signed off)"
            : status === "waiting"
              ? " (waiting for an answer from the author)"
              : ""
        }`,
    ),
    ...(open.length > listed.length
      ? [`- and ${open.length - listed.length} more`]
      : []),
  ].join("\n");
}

/** Writes one finding with everything needed to act on it. */
function findingReport(finding: Finding) {
  const { body, earlierRevision, path, severity, suggestionCode, title } =
    finding;
  const elsewhere = finding.locations
    .filter(
      (location) =>
        location.path !== path || location.startLine !== finding.startLine,
    )
    .map((location) => `${location.path}${lines(location)}`);
  return [
    `### ${title || "A finding that could not be read"}`,
    [severity, finding.category, path && `${path}${lines(finding)}`]
      .filter(Boolean)
      .join(", "),
    ...(earlierRevision
      ? ["Reported on an earlier revision, on code that did not change since."]
      : []),
    ...(finding.guidelinePath
      ? [`Enforces the guideline ${finding.guidelinePath}.`]
      : []),
    ...(elsewhere.length > 0 ? [`Also at ${elsewhere.join(", ")}.`] : []),
    ...(body ? ["", body] : []),
    ...(suggestionCode ? ["", "Suggested:", fenced(suggestionCode)] : []),
  ].join("\n");
}

/** Says what an AI review looked at and how it ended. */
function reviewStatus(review: Review, headSha: string) {
  if (!review) return "No AI review of this pull request yet.";
  if (review.outdatedHeadSha) {
    return `The newest revision, ${shortSha(headSha)}, has no AI review yet. This is what still applies from the review of ${shortSha(review.outdatedHeadSha)}.`;
  }
  if (review.status === "queued" || review.status === "running") {
    return `An AI review of ${shortSha(headSha)} is running. More findings may follow.`;
  }
  return review.status === "completed"
    ? `Reviewed revision: ${shortSha(headSha)}`
    : `The AI review of ${shortSha(headSha)} did not finish.`;
}

/**
 * Lists everything open about the changed code: what the AI review found, the
 * team's checks that are not met, and what CI reports.
 */
export function findingsReport({
  headSha,
  review,
  scan,
}: {
  headSha: string | undefined;
  review: Review;
  scan: Scan;
}) {
  if (!headSha) return "ReviewDuck has not prepared this pull request yet.";
  const findings = review?.findings ?? [];
  const unmet = (review?.checks ?? []).filter(
    ({ accepted, outcome }) => outcome !== "passed" && !accepted,
  );
  const sections = [
    ...(review
      ? [
          `## Findings (${findings.length})`,
          ...(findings.length === 0 ? ["None open."] : []),
          ...findings.map(findingReport),
        ]
      : []),
    ...(unmet.length > 0
      ? [
          `## Checks not met (${unmet.length})`,
          unmet
            .map(({ explanation, name }) => `- ${name}: ${explanation}`)
            .join("\n"),
        ]
      : []),
    ...(scan.results.length > 0
      ? [
          `## From CI (${scan.total})`,
          scan.results
            .map(
              ({ level, line, message, path, rule, tool }) =>
                `- ${level}, ${path}:${line}, ${[tool, rule].filter(Boolean).join(" ")}: ${message}`,
            )
            .join("\n"),
          ...(scan.total > scan.results.length
            ? [
                `${countLabel(scan.total - scan.results.length, "more result")} not listed here.`,
              ]
            : []),
        ]
      : []),
  ];
  return [reviewStatus(review, headSha), ...sections].join("\n\n");
}
