import {
  compareNextReviewActions,
  type NextReviewActionInput,
  nextReviewAction,
} from "~/lib/next-review-action";
import {
  type InboxInvolvement,
  matchesInboxInvolvement,
} from "~/lib/pull-request-involvement";
import type { PullRequestLabel } from "~/lib/pull-request-labels";

/** The part of the inbox a pull request belongs to by its progress. */
type InboxProgress = "continue" | "ready" | "unreviewable";
export type PriorityInboxView = "all" | InboxProgress;

type PriorityInboxGroupId = "your-move" | "ready" | "unreviewable";

export interface PriorityInboxItem extends NextReviewActionInput {
  authorLogin: string;
  id: string;
  labels?: readonly PullRequestLabel[];
  number: number;
  provider: "github" | "gitlab" | "azure_devops" | "bitbucket";
  repositoryName: string;
  repositoryOwner: string;
  title: string;
}

export interface PriorityInboxGroup {
  id: PriorityInboxGroupId;
  label: string;
}

const groups = {
  "your-move": { id: "your-move", label: "Your move" },
  ready: { id: "ready", label: "Ready to start" },
  unreviewable: { id: "unreviewable", label: "Not reviewable here" },
} satisfies Record<PriorityInboxGroupId, PriorityInboxGroup>;

/** Compares display text identically in server and browser runtimes. */
export function comparePriorityInboxText(left: string, right: string) {
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

/** Says how far the reviewer is with one unfinished review. */
export function inboxProgress(
  pullRequest: Pick<PriorityInboxItem, "signedUnits" | "totalUnits">,
): InboxProgress {
  if (pullRequest.signedUnits > 0) return "continue";
  if (pullRequest.totalUnits > 0) return "ready";
  return "unreviewable";
}

/** Groups unfinished reviews by whether they wait for this reviewer. */
export function priorityInboxGroup(
  pullRequest: NextReviewActionInput,
): PriorityInboxGroup {
  const action = nextReviewAction(pullRequest);
  if (action.yourMove) return groups["your-move"];
  return action.kind === "none" ? groups.unreviewable : groups.ready;
}

/** Produces a stable repository identity across providers and organizations. */
export function priorityInboxRepositoryKey(
  pullRequest: Pick<
    PriorityInboxItem,
    "provider" | "repositoryName" | "repositoryOwner"
  >,
) {
  return `${pullRequest.provider}:${pullRequest.repositoryOwner}/${pullRequest.repositoryName}`;
}

/** Orders reviews by next action and wait, then by stable repository context. */
export function prioritizeInbox<T extends PriorityInboxItem>(
  pullRequests: readonly T[],
) {
  return [...pullRequests].sort((left, right) => {
    const actionOrder = compareNextReviewActions(left, right);
    if (actionOrder !== 0) return actionOrder;
    const repositoryOrder = [
      comparePriorityInboxText(left.provider, right.provider),
      comparePriorityInboxText(left.repositoryOwner, right.repositoryOwner),
      comparePriorityInboxText(left.repositoryName, right.repositoryName),
    ].find((order) => order !== 0);
    if (repositoryOrder !== undefined) return repositoryOrder;
    const numberOrder = right.number - left.number;
    if (numberOrder !== 0) return numberOrder;
    return comparePriorityInboxText(left.title, right.title);
  });
}

/** The fields the shared inbox filters read from one pull request. */
export type InboxFilterItem = Pick<
  PriorityInboxItem,
  | "assignedToViewer"
  | "authorLogin"
  | "authoredByViewer"
  | "labels"
  | "number"
  | "provider"
  | "repositoryName"
  | "repositoryOwner"
  | "state"
  | "title"
>;

/** The provider, repository, involvement, draft, and text filters every inbox list shares. */
export interface InboxFilters {
  includeDrafts?: boolean;
  involvement?: InboxInvolvement;
  provider: "all" | PriorityInboxItem["provider"];
  repositories: readonly string[];
  search: string;
}

/** Splits a search box value into the lowercase terms every row must contain. */
function inboxSearchTerms(search: string) {
  return search
    .trim()
    .toLowerCase()
    .split(/\s+/u)
    .map((term) => term.replace(/^[#!]/u, ""))
    .filter(Boolean);
}

/**
 * Builds a predicate for the shared inbox filters.
 *
 * The browser filters loaded rows with it and the server filters pull request
 * history with it, so a count from either side describes the same rows.
 */
export function inboxFilterPredicate(filters: InboxFilters) {
  const searchTerms = inboxSearchTerms(filters.search);
  return (pullRequest: InboxFilterItem) => {
    if (filters.includeDrafts === false && pullRequest.state === "draft") {
      return false;
    }
    if (
      filters.provider !== "all" &&
      pullRequest.provider !== filters.provider
    ) {
      return false;
    }
    if (
      filters.repositories.length > 0 &&
      !filters.repositories.includes(priorityInboxRepositoryKey(pullRequest))
    ) {
      return false;
    }
    if (!matchesInboxInvolvement(pullRequest, filters.involvement)) {
      return false;
    }
    if (searchTerms.length === 0) return true;
    const haystack = [
      pullRequest.title,
      pullRequest.authorLogin,
      pullRequest.repositoryOwner,
      pullRequest.repositoryName,
      `${pullRequest.repositoryOwner}/${pullRequest.repositoryName}`,
      String(pullRequest.number),
      pullRequest.provider.replace("_", " "),
      `${pullRequest.provider}:${pullRequest.repositoryOwner}/${pullRequest.repositoryName}`,
      ...(pullRequest.labels ?? []).map((label) => label.name),
    ]
      .join(" ")
      .toLowerCase();
    return searchTerms.every((term) => haystack.includes(term));
  };
}

/** Applies the inbox's composable view, provider, repository, and text filters. */
export function filterPriorityInbox<T extends PriorityInboxItem>(
  pullRequests: readonly T[],
  filters: InboxFilters & { view: PriorityInboxView },
) {
  const matches = inboxFilterPredicate(filters);
  return pullRequests.filter(
    (pullRequest) =>
      (filters.view === "all" || inboxProgress(pullRequest) === filters.view) &&
      matches(pullRequest),
  );
}
