import {
  type InboxInvolvement,
  matchesInboxInvolvement,
} from "~/lib/pull-request-involvement";
import type { PullRequestLabel } from "~/lib/pull-request-labels";

type PriorityInboxGroupId = "continue" | "ready" | "unreviewable";
export type PriorityInboxView = "all" | PriorityInboxGroupId;

export interface PriorityInboxItem {
  additions: number;
  assignedToViewer?: boolean;
  authorLogin: string;
  authoredByViewer?: boolean;
  deletions: number;
  id: string;
  labels?: readonly PullRequestLabel[];
  number: number;
  provider: "github" | "gitlab" | "azure_devops";
  repositoryName: string;
  repositoryOwner: string;
  signedUnits: number;
  state: "open" | "draft" | "merged" | "closed";
  title: string;
  totalUnits: number;
}

export interface PriorityInboxGroup {
  id: PriorityInboxGroupId;
  label: string;
  rank: number;
}

const groups = {
  continue: {
    id: "continue",
    label: "Continue reviewing",
    rank: 0,
  },
  ready: {
    id: "ready",
    label: "Ready to start",
    rank: 1,
  },
  unreviewable: {
    id: "unreviewable",
    label: "Not reviewable here",
    rank: 2,
  },
} satisfies Record<PriorityInboxGroupId, PriorityInboxGroup>;

/** Compares display text identically in server and browser runtimes. */
export function comparePriorityInboxText(left: string, right: string) {
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

/** Identifies the next useful action for one unfinished review. */
export function priorityInboxGroup(
  pullRequest: Pick<PriorityInboxItem, "signedUnits" | "totalUnits">,
): PriorityInboxGroup {
  if (pullRequest.signedUnits > 0) return groups.continue;
  if (pullRequest.totalUnits > 0) return groups.ready;
  return groups.unreviewable;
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

/** Orders reviews by next action, then by stable repository context. */
export function prioritizeInbox<T extends PriorityInboxItem>(
  pullRequests: readonly T[],
) {
  return [...pullRequests].sort((left, right) => {
    const groupOrder =
      priorityInboxGroup(left).rank - priorityInboxGroup(right).rank;
    if (groupOrder !== 0) return groupOrder;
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
      (filters.view === "all" ||
        priorityInboxGroup(pullRequest).id === filters.view) &&
      matches(pullRequest),
  );
}
