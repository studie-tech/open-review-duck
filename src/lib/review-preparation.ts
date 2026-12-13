import {
  type PriorityInboxItem,
  priorityInboxRepositoryKey,
} from "~/lib/priority-inbox";
import {
  type InboxInvolvement,
  matchesInboxInvolvement,
} from "~/lib/pull-request-involvement";

export interface ReviewPreparationItem {
  provider: PriorityInboxItem["provider"];
  pullRequestNumber: number;
  repositoryName: string;
  repositoryOwner: string;
  title: string | null;
}

/** What the inbox knows about the viewer's part in one pull request. */
export interface ReviewPreparationParticipant {
  assignedToViewer?: boolean;
  authoredByViewer?: boolean;
}

/** Identifies the pull request one preparation entry is preparing. */
export function reviewPreparationKey(
  item: Pick<
    PriorityInboxItem,
    "provider" | "repositoryName" | "repositoryOwner"
  > & { pullRequestNumber: number },
) {
  return `${priorityInboxRepositoryKey(item)}:${item.pullRequestNumber}`;
}

/**
 * Applies the shared inbox filters to preparation and failure entries.
 *
 * A preparation row carries no author or reviewer of its own, so the
 * involvement filter reads them from `participants`, keyed by
 * `reviewPreparationKey`. An entry nobody can vouch for is left out of every
 * choice except Anyone rather than shown under a filter it may not match.
 */
export function filterReviewPreparations<T extends ReviewPreparationItem>(
  preparations: readonly T[],
  filters: {
    involvement?: InboxInvolvement;
    participants?: ReadonlyMap<string, ReviewPreparationParticipant>;
    provider: "all" | PriorityInboxItem["provider"];
    repositories: readonly string[];
    search: string;
  },
) {
  const involvement = filters.involvement ?? "all";
  const searchTerms = filters.search
    .trim()
    .toLowerCase()
    .split(/\s+/u)
    .map((term) => term.replace(/^[#!]/u, ""))
    .filter(Boolean);

  return preparations.filter((preparation) => {
    if (
      filters.provider !== "all" &&
      preparation.provider !== filters.provider
    ) {
      return false;
    }
    if (
      filters.repositories.length > 0 &&
      !filters.repositories.includes(priorityInboxRepositoryKey(preparation))
    ) {
      return false;
    }
    if (involvement !== "all") {
      const participant = filters.participants?.get(
        reviewPreparationKey(preparation),
      );
      if (!participant || !matchesInboxInvolvement(participant, involvement)) {
        return false;
      }
    }
    if (searchTerms.length === 0) return true;
    const haystack = [
      preparation.title,
      preparation.repositoryOwner,
      preparation.repositoryName,
      `${preparation.repositoryOwner}/${preparation.repositoryName}`,
      String(preparation.pullRequestNumber),
      preparation.provider.replace("_", " "),
      priorityInboxRepositoryKey(preparation),
    ]
      .filter(Boolean)
      .join(" ")
      .toLowerCase();
    return searchTerms.every((term) => haystack.includes(term));
  });
}
