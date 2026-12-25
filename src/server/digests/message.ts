import {
  type NextReviewActionInput,
  nextReviewAction,
} from "~/lib/next-review-action";
import { countLabel } from "~/lib/plural";
import { type PriorityInboxItem, prioritizeInbox } from "~/lib/priority-inbox";

/** Most pull requests one message lists; the inbox shows the rest. */
const LISTED_PULL_REQUESTS = 8;
const DAY = 24 * 60 * 60 * 1000;

/** Escapes the characters chat markup reads as links and mentions. */
function escapeText(value: string) {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

/** Writes a link whose label cannot end the link early. */
function link(url: string, label: string) {
  return `<${url}|${escapeText(label.replaceAll("|", "¦"))}>`;
}

/** Says how long a pull request has waited, once that is a day or more. */
function waitLabel({ queuedAt }: NextReviewActionInput, now: Date) {
  if (!queuedAt) return null;
  const days = Math.floor((now.getTime() - queuedAt.getTime()) / DAY);
  return days > 0 ? `waiting ${countLabel(days, "day")}` : null;
}

/** Picks what a digest says about an inbox, the most pressing first. */
export function digestContents(
  pullRequests: readonly PriorityInboxItem[],
  now: Date,
) {
  const inbox = prioritizeInbox(pullRequests).map((pullRequest) => ({
    pullRequest,
    action: nextReviewAction(pullRequest),
  }));
  const waiting = inbox.filter(({ action }) => action.yourMove);
  return {
    listed: waiting
      .slice(0, LISTED_PULL_REQUESTS)
      .map(({ action, pullRequest }) => ({
        id: pullRequest.id,
        title: pullRequest.title,
        reference: `${pullRequest.repositoryOwner}/${pullRequest.repositoryName} #${pullRequest.number}`,
        details: [action.label, waitLabel(pullRequest, now)]
          .filter(Boolean)
          .join(" · "),
      })),
    waiting: waiting.length,
    ready: inbox.filter(({ action }) => action.kind === "start").length,
  };
}

export type DigestContents = ReturnType<typeof digestContents>;

/**
 * Writes a digest in the markup Slack-compatible webhooks read, or returns
 * null when nothing waits for the reviewer.
 */
export function digestMessage(
  { listed, ready, waiting }: DigestContents,
  appUrl: string,
) {
  if (waiting === 0) return null;
  const unlisted = waiting - listed.length;
  return [
    `*${countLabel(waiting, "pull request")} ${waiting === 1 ? "waits" : "wait"} for you*`,
    ...listed.map(
      ({ details, id, reference, title }) =>
        `• ${link(new URL(`/review/${id}`, appUrl).href, title)}\n   ${escapeText(reference)} · ${details}`,
    ),
    [
      unlisted > 0 ? `${unlisted} more waiting for you` : null,
      ready > 0 ? `${ready} ready to start` : null,
      link(new URL("/pullrequests", appUrl).href, "Open your inbox"),
    ]
      .filter(Boolean)
      .join(" · "),
  ].join("\n");
}
