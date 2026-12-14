import type { PriorityInboxView } from "~/lib/priority-inbox";

/** Every My work or history list the pull request inbox can show. */
export type InboxView =
  | PriorityInboxView
  | "reviewed"
  | "closed"
  | "removed"
  | "unimported";

const inboxViews: ReadonlySet<string> = new Set<InboxView>([
  "all",
  "continue",
  "ready",
  "unreviewable",
  "unimported",
  "reviewed",
  "closed",
  "removed",
]);

/** The search parameter that holds the selected inbox view. */
export const INBOX_VIEW_PARAM = "view";

/** Reads an inbox view from a URL value, falling back to the full inbox. */
export function parseInboxView(value: string | null | undefined): InboxView {
  return value && inboxViews.has(value) ? (value as InboxView) : "all";
}

/** Links to the pull request inbox opened on one view. */
export function inboxViewHref(view: InboxView) {
  return view === "all"
    ? "/pullrequests"
    : `/pullrequests?${INBOX_VIEW_PARAM}=${view}`;
}

/** Closed history rows the inbox loads at a time. */
export const CLOSED_HISTORY_PAGE_SIZE = 50;
