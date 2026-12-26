"use client";

import { keepPreviousData } from "@tanstack/react-query";
import {
  CheckCheck,
  CircleAlert,
  GitPullRequest,
  Loader2,
  Plus,
  RefreshCw,
  Search,
  X,
} from "lucide-react";
import Link from "next/link";
import { useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import { InvolvementFilter } from "~/components/dashboard/involvement-filter";
import {
  type InboxPullRequest,
  PullRequestList,
} from "~/components/dashboard/pull-request-list";
import { RepositoryFilter } from "~/components/dashboard/repository-filter";
import { ReviewPreparationList } from "~/components/dashboard/review-preparation-list";
import { UnimportedPullRequestList } from "~/components/dashboard/unimported-pull-request-list";
import { PageContainer } from "~/components/page-container";
import { PageHeader } from "~/components/page-header";
import { Button } from "~/components/ui/button";
import {
  LinkNavigationStatus,
  LinkPendingSpinner,
} from "~/components/ui/link-status";
import { aiAvailability } from "~/lib/ai-availability";
import {
  dashboardFilters,
  rememberDashboardFilters,
} from "~/lib/dashboard-filters";
import {
  clampToClientClock,
  hydratedQueryOptions,
} from "~/lib/hydration-clock";
import {
  CLOSED_HISTORY_PAGE_SIZE,
  INBOX_VIEW_PARAM,
  type InboxView,
  parseInboxView,
} from "~/lib/inbox-view";
import { countLabel } from "~/lib/plural";
import {
  comparePriorityInboxText,
  filterPriorityInbox,
  inboxProgress,
  type PriorityInboxItem,
  type PriorityInboxView,
  prioritizeInbox,
  priorityInboxRepositoryKey,
} from "~/lib/priority-inbox";
import { PROVIDER_NAMES, providerLabel } from "~/lib/provider-labels";
import {
  type InboxInvolvement,
  inboxInvolvementEmptyDetail,
} from "~/lib/pull-request-involvement";
import {
  filterReviewPreparations,
  type ReviewPreparationParticipant,
  reviewPreparationKey,
} from "~/lib/review-preparation";
import { partitionReviewQueue } from "~/lib/review-queue";
import {
  useSearchParamsHistory,
  writeSearchParams,
} from "~/lib/search-param-state";
import { followActiveReviewJobs } from "~/lib/sync-progress";
import {
  filterUnimportedPullRequests,
  type UnimportedPullRequest,
  unimportedPullRequestKey,
  unimportedRepositoryKey,
} from "~/lib/unimported-pull-requests";
import { cn } from "~/lib/utils";
import { api, type RouterOutputs } from "~/trpc/react";

type DashboardPullRequests = RouterOutputs["review"]["dashboard"];
type ClosedHistory = RouterOutputs["review"]["closedHistory"];
type UnimportedInboxSectionProps = {
  draftsHidden: boolean;
  errorMessage?: string;
  errors: Array<{
    message: string;
    repositoryId: string;
    repositoryName: string;
    repositoryOwner: string;
  }>;
  filtersActive: boolean;
  heading?: boolean;
  involvement: InboxInvolvement;
  isError: boolean;
  isLoading: boolean;
  onClearFilters: () => void;
  onPrepare: (pullRequest: UnimportedPullRequest) => void;
  onRetry: () => void;
  onShowDrafts: () => void;
  pendingKeys?: ReadonlySet<string>;
  pullRequests: UnimportedPullRequest[];
  totalCount: number;
};
type WorkView = InboxView;

const workCopy = {
  all: "Your priority inbox",
  continue: "In progress",
  ready: "Ready to start",
  unreviewable: "Not reviewable here",
  reviewed: "Reviewed, awaiting merge",
  closed: "Closed history",
  removed: "Removed from my queue",
  unimported: "Un-imported PRs",
} satisfies Record<WorkView, string>;

/** Explains a My work or history view that has nothing in it yet. */
const emptyViewCopy = {
  all: {
    title: "Nothing needs review",
    detail: "New pull requests from your connected repositories appear here.",
  },
  continue: {
    title: "Nothing in progress",
    detail: "Pull requests you have started reviewing appear here.",
  },
  ready: {
    title: "Nothing ready to start",
    detail: "Prepared pull requests you have not opened yet appear here.",
  },
  unreviewable: {
    title: "Everything here is reviewable",
    detail: "Pull requests without supported review units would appear here.",
  },
  unimported: {
    title: "No un-imported pull requests",
    detail: "Open pull requests that are not in your queue appear here.",
  },
  reviewed: {
    title: "Nothing awaiting merge",
    detail:
      "Pull requests you finish reviewing wait here until they merge or close.",
  },
  closed: {
    title: "No closed pull requests",
    detail: "Merged and closed pull requests from your queue appear here.",
  },
  removed: {
    title: "Nothing removed from your queue",
    detail:
      "Pull requests you remove from your queue appear here, ready to restore.",
  },
} satisfies Record<WorkView, { title: string; detail: string }>;

/** How long the search box rests before history is searched on the server. */
const HISTORY_SEARCH_DELAY_MS = 300;

/** Returns whether the selected My work tab shows history instead of the inbox. */
function isHistoryView(
  view: WorkView,
): view is "reviewed" | "closed" | "removed" {
  return view === "reviewed" || view === "closed" || view === "removed";
}

/** Renders live dashboard data and follows durable synchronization progress. */
export function PullRequestsContent({
  initialPullRequests,
  initialClosedHistory,
  initialView = "all",
  fetchedAt,
}: {
  initialPullRequests: DashboardPullRequests;
  /**
   * Unfiltered closed history counts, plus its first page when the page
   * opened on the closed view.
   */
  initialClosedHistory: ClosedHistory;
  initialView?: WorkView;
  fetchedAt: number;
}) {
  const utils = api.useUtils();
  const [pendingPullRequestId, setPendingPullRequestId] = useState<string>();
  const [workView, setWorkViewState] = useState<WorkView>(initialView);
  /** Shows one My work view and records it in the address bar. */
  function setWorkView(view: WorkView) {
    setWorkViewState(view);
    writeSearchParams({
      [INBOX_VIEW_PARAM]: view === "all" ? undefined : view,
    });
  }
  useSearchParamsHistory((params) =>
    setWorkViewState(parseInboxView(params.get(INBOX_VIEW_PARAM))),
  );
  const [providerFilter, setProviderFilter] = useState<
    "all" | PriorityInboxItem["provider"]
  >("all");
  const [repositoryFilter, setRepositoryFilter] = useState<string[]>([]);
  const [searchQuery, setSearchQuery] = useState("");
  const [showDrafts, setShowDrafts] = useState(true);
  const [involvement, setInvolvement] = useState<InboxInvolvement>("all");
  const [filtersReady, setFiltersReady] = useState(false);
  const activeSyncs = api.review.activeSyncs.useQuery(undefined, {
    refetchOnMount: "always",
    refetchOnWindowFocus: true,
    refetchInterval: followActiveReviewJobs,
  });
  const recentSyncFailures = api.review.recentSyncFailures.useQuery(undefined, {
    refetchOnMount: "always",
    refetchOnWindowFocus: true,
  });
  const pullRequests = api.review.dashboard.useQuery(undefined, {
    ...hydratedQueryOptions(initialPullRequests, fetchedAt),
    enabled: activeSyncs.isFetched,
    refetchInterval: 60_000,
  });
  // Merged and closed history is never part of the queue read. Its counts
  // follow the same filters on the server, and its rows load a page at a time
  // only while the closed view is open.
  const [historySearch, setHistorySearch] = useState(searchQuery);
  useEffect(() => {
    const timeout = window.setTimeout(
      () => setHistorySearch(searchQuery),
      HISTORY_SEARCH_DELAY_MS,
    );
    return () => window.clearTimeout(timeout);
  }, [searchQuery]);
  const historyFilters = {
    involvement,
    provider: providerFilter,
    repositories: repositoryFilter,
    search: historySearch.trim(),
  };
  const historyFiltersAreDefault =
    involvement === "all" &&
    providerFilter === "all" &&
    repositoryFilter.length === 0 &&
    historyFilters.search.length === 0;
  const closedHistory = api.review.closedHistory.useQuery(
    { ...historyFilters, limit: 0 },
    {
      ...(historyFiltersAreDefault
        ? hydratedQueryOptions(
            { ...initialClosedHistory, items: [], nextCursor: null },
            fetchedAt,
          )
        : { refetchOnWindowFocus: true }),
      enabled: filtersReady,
      placeholderData: keepPreviousData,
      refetchInterval: 60_000,
    },
  );
  const closedPages = api.review.closedHistory.useInfiniteQuery(
    { ...historyFilters, limit: CLOSED_HISTORY_PAGE_SIZE },
    {
      ...(historyFiltersAreDefault && initialView === "closed"
        ? {
            initialData: {
              pages: [initialClosedHistory],
              pageParams: [null],
            },
            initialDataUpdatedAt: clampToClientClock(fetchedAt),
          }
        : {}),
      enabled: filtersReady && workView === "closed",
      getNextPageParam: (page) => page.nextCursor,
      placeholderData: keepPreviousData,
      refetchOnWindowFocus: true,
    },
  );
  const unimportedPullRequests =
    api.provider.listUnimportedPullRequests.useQuery(undefined, {
      staleTime: 30_000,
      retry: false,
      refetchOnWindowFocus: true,
      refetchInterval: 60_000,
    });
  const aiConfiguration = api.ai.configuration.useQuery();
  const canStartAiReview = aiConfiguration.data?.deepReviewAvailable ?? false;
  const aiReviewDisabled = aiAvailability(aiConfiguration.data) !== "ready";
  const [pendingPreparationKeys, setPendingPreparationKeys] = useState(
    () => new Set<string>(),
  );
  const [dismissingSyncIds, setDismissingSyncIds] = useState(
    () => new Set<string>(),
  );
  const hadActiveSync = useRef(false);
  const reviews = pullRequests.data ?? initialPullRequests;
  const synchronizing = activeSyncs.data ?? [];
  const failedSyncs = recentSyncFailures.data ?? [];
  const dismissSyncFailure = api.review.dismissSyncFailure.useMutation({
    onMutate: ({ syncId }) =>
      setDismissingSyncIds((current) => new Set(current).add(syncId)),
    onSuccess: (_result, { syncId }) => {
      utils.review.recentSyncFailures.setData(undefined, (current) =>
        current?.filter((sync) => sync.id !== syncId),
      );
    },
    onError: (error) =>
      toast.error("Could not dismiss this preparation", {
        description: error.message,
      }),
    onSettled: (_result, _error, { syncId }) => {
      setDismissingSyncIds((current) => {
        const next = new Set(current);
        next.delete(syncId);
        return next;
      });
      void utils.review.recentSyncFailures.invalidate();
    },
  });

  /** Updates one queue item immediately while the server mutation settles. */
  function setQueueState(
    pullRequestId: string,
    queueState: "active" | "removed",
  ) {
    utils.review.dashboard.setData(undefined, (current) =>
      current?.map((pullRequest) =>
        pullRequest.id === pullRequestId
          ? { ...pullRequest, queueState }
          : pullRequest,
      ),
    );
  }

  const restoreToQueue = api.review.restoreToQueue.useMutation({
    onMutate: ({ pullRequestId }) => {
      setPendingPullRequestId(pullRequestId);
      setQueueState(pullRequestId, "active");
    },
    onSuccess: () => toast.success("Restored to your review queue"),
    onError: (error) => {
      void utils.review.dashboard.invalidate();
      toast.error("Could not restore review", { description: error.message });
    },
    onSettled: () => setPendingPullRequestId(undefined),
  });
  const removeFromQueue = api.review.removeFromQueue.useMutation({
    onMutate: ({ pullRequestId }) => {
      setPendingPullRequestId(pullRequestId);
      setQueueState(pullRequestId, "removed");
    },
    onSuccess: (_result, variables) =>
      toast.success("Removed from your review queue", {
        description:
          "It stays under Removed and can be restored at any time. Automatic intake may bring it back after a new revision.",
        duration: 12_000,
        action: {
          label: "Undo",
          onClick: () =>
            restoreToQueue.mutate({
              pullRequestId: variables.pullRequestId,
            }),
        },
      }),
    onError: (error) => {
      void utils.review.dashboard.invalidate();
      toast.error("Could not remove review", { description: error.message });
    },
    onSettled: () => setPendingPullRequestId(undefined),
  });
  const prepareReview = api.review.sync.useMutation({
    onMutate: (input) => {
      const key = unimportedPullRequestKey({
        repositoryId: input.repositoryId,
        number: input.number,
      });
      setPendingPreparationKeys((current) => {
        const next = new Set(current);
        next.add(key);
        return next;
      });
    },
    onSuccess: (_result, input) => {
      void Promise.all([
        utils.review.activeSyncs.invalidate(),
        utils.review.dashboard.invalidate(),
        utils.provider.listUnimportedPullRequests.invalidate(),
        utils.provider.listOpenPullRequests.invalidate(),
      ]);
      toast.success("Review synchronization queued", {
        description: `Pull request #${input.number} is being prepared in the background.`,
      });
    },
    onError: (error, input) => {
      const key = unimportedPullRequestKey({
        repositoryId: input.repositoryId,
        number: input.number,
      });
      setPendingPreparationKeys((current) => {
        if (!current.has(key)) return current;
        const next = new Set(current);
        next.delete(key);
        return next;
      });
      toast.error("Could not prepare review", {
        description: error.message,
      });
    },
  });

  useEffect(() => {
    const hasActiveSync = synchronizing.length > 0;
    if (hadActiveSync.current && !hasActiveSync) {
      void pullRequests.refetch();
      void closedHistory.refetch();
      void recentSyncFailures.refetch();
      void unimportedPullRequests.refetch();
    }
    hadActiveSync.current = hasActiveSync;
  }, [
    closedHistory,
    pullRequests,
    recentSyncFailures,
    synchronizing.length,
    unimportedPullRequests,
  ]);

  const { needsReview, reviewed, removed } = useMemo(
    () => partitionReviewQueue(reviews),
    [reviews],
  );
  const closedSummary = closedHistory.data ?? initialClosedHistory;
  const closedTotal = closedSummary.total;
  const closedMatching = closedSummary.matching;
  const closed = useMemo(() => {
    const seen = new Set<string>();
    const items: InboxPullRequest[] = [];
    for (const page of closedPages.data?.pages ?? []) {
      for (const item of page.items) {
        if (seen.has(item.id)) continue;
        seen.add(item.id);
        items.push(item);
      }
    }
    return items;
  }, [closedPages.data]);
  const closedLoading = closedPages.data === undefined && closedMatching > 0;
  const prioritizedNeedsReview = useMemo(
    () => prioritizeInbox(needsReview),
    [needsReview],
  );
  const unimportedSource = unimportedPullRequests.data?.pullRequests ?? [];
  const mergeConflictKeys = useMemo(
    () => new Set(unimportedPullRequests.data?.mergeConflictKeys ?? []),
    [unimportedPullRequests.data?.mergeConflictKeys],
  );
  const synchronizingKeys = useMemo(
    () =>
      new Set(
        synchronizing.map(
          (sync) => `${sync.repositoryId}:${sync.pullRequestNumber}`,
        ),
      ),
    [synchronizing],
  );
  const preparationKeys = useMemo(
    () =>
      new Set(
        [...synchronizing, ...failedSyncs].map(
          (sync) => `${sync.repositoryId}:${sync.pullRequestNumber}`,
        ),
      ),
    [failedSyncs, synchronizing],
  );
  const queuedKeys = useMemo(
    () =>
      new Set(
        reviews.map(
          (pullRequest) =>
            `${priorityInboxRepositoryKey(pullRequest)}:${pullRequest.number}`,
        ),
      ),
    [reviews],
  );
  useEffect(() => {
    setPendingPreparationKeys((current) => {
      const next = new Set(current);
      for (const key of synchronizingKeys) next.delete(key);
      return next.size === current.size ? current : next;
    });
  }, [synchronizingKeys]);
  const availableUnimported = useMemo(
    () =>
      unimportedSource.filter(
        (pullRequest) =>
          !preparationKeys.has(unimportedPullRequestKey(pullRequest)) &&
          !queuedKeys.has(
            `${priorityInboxRepositoryKey(pullRequest)}:${pullRequest.number}`,
          ),
      ),
    [preparationKeys, queuedKeys, unimportedSource],
  );
  // Preparation rows know only a repository and a number, so who opened the
  // pull request and who reviews it come from the queue and provider listings.
  const preparationParticipants = useMemo(() => {
    const participants = new Map<string, ReviewPreparationParticipant>();
    for (const pullRequest of [...unimportedSource, ...reviews]) {
      participants.set(
        reviewPreparationKey({
          ...pullRequest,
          pullRequestNumber: pullRequest.number,
        }),
        pullRequest,
      );
    }
    return participants;
  }, [reviews, unimportedSource]);
  const preparationFilters = useMemo(
    () => ({
      involvement,
      participants: preparationParticipants,
      provider: providerFilter,
      repositories: repositoryFilter,
      search: searchQuery,
    }),
    [
      involvement,
      preparationParticipants,
      providerFilter,
      repositoryFilter,
      searchQuery,
    ],
  );
  const inboxFilters = useMemo(
    () => ({
      involvement,
      provider: providerFilter,
      repositories: repositoryFilter,
      search: searchQuery,
    }),
    [involvement, providerFilter, repositoryFilter, searchQuery],
  );
  const actionableFailedSyncs = useMemo(
    () =>
      failedSyncs.filter(
        (sync) =>
          !synchronizingKeys.has(
            `${sync.repositoryId}:${sync.pullRequestNumber}`,
          ),
      ),
    [failedSyncs, synchronizingKeys],
  );
  const visibleSynchronizing = useMemo(
    () => filterReviewPreparations(synchronizing, preparationFilters),
    [preparationFilters, synchronizing],
  );
  const visibleFailedSyncs = useMemo(
    () => filterReviewPreparations(actionableFailedSyncs, preparationFilters),
    [actionableFailedSyncs, preparationFilters],
  );
  const visiblePreparationCount =
    visibleSynchronizing.length + visibleFailedSyncs.length;
  const sourceItems: readonly InboxPullRequest[] = isHistoryView(workView)
    ? workView === "reviewed"
      ? reviewed
      : workView === "closed"
        ? closed
        : removed
    : prioritizedNeedsReview;
  // The selected view's own pull requests before any filter, which is what
  // its count and empty state describe.
  const viewItems = useMemo(
    () =>
      isHistoryView(workView) || workView === "all"
        ? sourceItems
        : sourceItems.filter(
            (pullRequest) => inboxProgress(pullRequest) === workView,
          ),
    [sourceItems, workView],
  );
  const scopedItems = useMemo(
    () =>
      filterPriorityInbox(sourceItems, {
        view: "all",
        ...inboxFilters,
        includeDrafts: showDrafts,
      }),
    [inboxFilters, showDrafts, sourceItems],
  );
  const visibleItems = useMemo(
    () =>
      isHistoryView(workView) || workView === "all"
        ? scopedItems
        : scopedItems.filter(
            (pullRequest) => inboxProgress(pullRequest) === workView,
          ),
    [scopedItems, workView],
  );
  // Until history answers for the current filters, an empty list means only
  // that the rows loaded so far do not match, so it waits instead.
  const closedSettling =
    workView === "closed" &&
    (closedLoading ||
      (visibleItems.length === 0 &&
        (closedPages.isPlaceholderData || historySearch !== searchQuery)));
  const visibleUnimported = useMemo(
    () =>
      filterUnimportedPullRequests(availableUnimported, {
        includeDrafts: showDrafts,
        ...inboxFilters,
      }),
    [availableUnimported, inboxFilters, showDrafts],
  );
  /** Applies the current provider, repository, and search filters to one list. */
  const applySharedFilters = (
    items: DashboardPullRequests,
    view: PriorityInboxView,
  ) =>
    filterPriorityInbox(items, {
      view,
      ...inboxFilters,
      includeDrafts: showDrafts,
    });
  // "Needs review" counts imported pull requests, as the dashboard does;
  // preparations and un-imported pull requests carry their own counts.
  const workCounts = {
    all: applySharedFilters(prioritizedNeedsReview, "all").length,
    continue: applySharedFilters(prioritizedNeedsReview, "continue").length,
    ready: applySharedFilters(prioritizedNeedsReview, "ready").length,
    unreviewable: applySharedFilters(prioritizedNeedsReview, "unreviewable")
      .length,
    reviewed: applySharedFilters(reviewed, "all").length,
    // History is filtered where it is stored, so only its count is here.
    closed: closedMatching,
    removed: applySharedFilters(removed, "all").length,
    unimported: visibleUnimported.length,
  };
  const hasConnectedRepositories =
    (unimportedPullRequests.data?.repositoryCount ?? 0) > 0;
  const repositorySource = useMemo(
    () =>
      workView === "closed"
        ? closedSummary.repositories
        : isHistoryView(workView)
          ? sourceItems
          : workView === "unimported"
            ? availableUnimported
            : [
                ...prioritizedNeedsReview,
                ...synchronizing,
                ...actionableFailedSyncs,
                ...availableUnimported,
              ],
    [
      availableUnimported,
      actionableFailedSyncs,
      closedSummary.repositories,
      prioritizedNeedsReview,
      sourceItems,
      synchronizing,
      workView,
    ],
  );
  const repositories = useMemo(
    () =>
      [
        ...new Map(
          repositorySource
            .filter(
              (pullRequest) =>
                providerFilter === "all" ||
                pullRequest.provider === providerFilter,
            )
            .map((pullRequest) => {
              const key =
                "repositoryId" in pullRequest
                  ? unimportedRepositoryKey(pullRequest)
                  : priorityInboxRepositoryKey(pullRequest);
              return [
                key,
                {
                  key,
                  label: `${pullRequest.repositoryOwner}/${pullRequest.repositoryName}`,
                  provider: pullRequest.provider,
                },
              ] as const;
            }),
        ).values(),
      ].sort((left, right) =>
        comparePriorityInboxText(left.label, right.label),
      ),
    [providerFilter, repositorySource],
  );
  useEffect(() => {
    const stored = dashboardFilters(window.localStorage);
    setProviderFilter(stored.provider);
    setRepositoryFilter(stored.repositories);
    setSearchQuery(stored.search);
    setHistorySearch(stored.search);
    setShowDrafts(stored.showDrafts);
    setInvolvement(stored.involvement);
    setFiltersReady(true);
  }, []);
  useEffect(() => {
    if (!filtersReady) return;
    rememberDashboardFilters(window.localStorage, {
      involvement,
      provider: providerFilter,
      repositories: repositoryFilter,
      search: searchQuery,
      showDrafts,
    });
  }, [
    filtersReady,
    involvement,
    providerFilter,
    repositoryFilter,
    searchQuery,
    showDrafts,
  ]);
  useEffect(() => {
    if (unimportedPullRequests.isFetched === false) return;
    const available = new Set(repositories.map((repository) => repository.key));
    if (repositoryFilter.some((key) => !available.has(key))) {
      setRepositoryFilter(repositoryFilter.filter((key) => available.has(key)));
    }
  }, [repositories, repositoryFilter, unimportedPullRequests.isFetched]);
  const filtersActive =
    providerFilter !== "all" ||
    repositoryFilter.length > 0 ||
    searchQuery.trim().length > 0 ||
    involvement !== "all";
  const hasAnyPullRequest = reviews.length + closedTotal > 0;
  const hasImportedWork =
    needsReview.length + reviewed.length + closedTotal + removed.length > 0;
  const hasUnimportedQueryError =
    unimportedPullRequests.isError ||
    (unimportedPullRequests.data?.errors.length ?? 0) > 0;
  const hasPreparationWork =
    synchronizing.length + actionableFailedSyncs.length > 0;
  const hasWorkNav =
    hasImportedWork ||
    hasPreparationWork ||
    hasConnectedRepositories ||
    hasUnimportedQueryError;
  const showCatchUpEmpty =
    !isHistoryView(workView) &&
    workView !== "unimported" &&
    needsReview.length === 0 &&
    !hasPreparationWork &&
    !(
      workView === "all" &&
      (availableUnimported.length > 0 || unimportedPullRequests.isLoading)
    ) &&
    !hasUnimportedQueryError;
  // Needs review also lists preparations and un-imported pull requests, so
  // it has something to filter even before any pull request is imported.
  const viewTotal = workView === "closed" ? closedTotal : viewItems.length;
  const viewHasItems =
    viewTotal > 0 ||
    (workView === "all" &&
      (hasPreparationWork || availableUnimported.length > 0));
  const showListFilters =
    filtersActive ||
    (workView === "unimported" ? hasConnectedRepositories : viewHasItems);
  const listKind = isHistoryView(workView) ? workView : "active";
  const sectionTitle = workCopy[workView];
  const listedCount =
    workView === "unimported"
      ? visibleUnimported.length
      : workView === "closed"
        ? closedMatching
        : visibleItems.length;
  const listedTotal =
    workView === "unimported" ? availableUnimported.length : viewTotal;
  const filterScopeItems = useMemo(() => {
    if (workView === "unimported") {
      return filterUnimportedPullRequests(availableUnimported, {
        includeDrafts: true,
        ...inboxFilters,
      });
    }
    const matching = filterPriorityInbox(sourceItems, {
      view: "all",
      ...inboxFilters,
      includeDrafts: true,
    });
    return isHistoryView(workView) || workView === "all"
      ? matching
      : matching.filter(
          (pullRequest) => inboxProgress(pullRequest) === workView,
        );
  }, [availableUnimported, inboxFilters, sourceItems, workView]);
  const draftsHidden =
    !showDrafts &&
    (workView === "unimported"
      ? filterScopeItems.some((pullRequest) => pullRequest.state === "draft")
      : filterScopeItems.some((pullRequest) => pullRequest.state === "draft") ||
        (workView === "all" &&
          filterUnimportedPullRequests(availableUnimported, {
            includeDrafts: true,
            ...inboxFilters,
          }).some((pullRequest) => pullRequest.state === "draft")));

  /** Clears the search and list filters while keeping the selected view. */
  function clearFilters() {
    setProviderFilter("all");
    setRepositoryFilter([]);
    setSearchQuery("");
    setInvolvement("all");
  }

  const unimportedSectionProps = {
    draftsHidden,
    errorMessage: unimportedPullRequests.error?.message,
    errors: unimportedPullRequests.data?.errors ?? [],
    filtersActive,
    involvement,
    isError: unimportedPullRequests.isError,
    isLoading: unimportedPullRequests.isLoading,
    onClearFilters: clearFilters,
    onPrepare: (pullRequest: UnimportedPullRequest) =>
      prepareReview.mutate({
        repositoryId: pullRequest.repositoryId,
        number: pullRequest.number,
      }),
    onRetry: () => void unimportedPullRequests.refetch(),
    onShowDrafts: () => setShowDrafts(true),
    pendingKeys: pendingPreparationKeys,
    pullRequests: visibleUnimported,
    totalCount: availableUnimported.length,
  } satisfies Omit<UnimportedInboxSectionProps, "heading">;

  return (
    <PageContainer>
      <PageHeader
        title="Pull requests"
        about={
          <>
            <p>
              Find the pull requests from your connected repositories, and open
              one to review it.
            </p>
            <p>
              The views show what needs your review and what you have started.
              “Un-imported” holds pull requests that ReviewDuck has not prepared
              for review yet.
            </p>
          </>
        }
      >
        <Button
          variant="secondary"
          aria-label="Refresh pull requests"
          loading={
            unimportedPullRequests.isFetching ||
            pullRequests.isFetching ||
            closedHistory.isFetching
          }
          onClick={() => {
            void pullRequests.refetch();
            void closedHistory.refetch();
            if (workView === "closed") void closedPages.refetch();
            void unimportedPullRequests.refetch();
            void activeSyncs.refetch();
            void recentSyncFailures.refetch();
          }}
        >
          <RefreshCw className="size-4" />
          Refresh
        </Button>
        <Button asChild>
          <Link href="/settings/providers">
            <LinkNavigationStatus
              idle={<Plus className="size-4" />}
              pending={<LinkPendingSpinner />}
            />{" "}
            Add repository
          </Link>
        </Button>
      </PageHeader>

      <section className="@container/inbox">
        <div
          className={cn(
            "grid items-start gap-4",
            hasWorkNav && "@4xl/inbox:grid-cols-[15rem_minmax(0,1fr)]",
          )}
        >
          {hasWorkNav && (
            <aside
              aria-label="Inbox views"
              className="bg-surface/55 grid grid-cols-[repeat(auto-fit,minmax(6.5rem,1fr))] gap-1 rounded-2xl border border-line p-1.5 @4xl/inbox:block @4xl/inbox:p-2"
            >
              <p className="text-fog hidden px-3 pt-2 pb-1 text-[10px] font-semibold tracking-[.1em] uppercase @4xl/inbox:block">
                My work
              </p>
              <nav
                className="contents @4xl/inbox:grid @4xl/inbox:grid-cols-1 @4xl/inbox:gap-0.5"
                aria-label="My work"
              >
                {(
                  [
                    [
                      "all",
                      "Needs review",
                      workCounts.all,
                      "bg-lime",
                      "Needs review",
                    ],
                    [
                      "continue",
                      "In progress",
                      workCounts.continue,
                      "bg-lime",
                      "In progress",
                    ],
                    [
                      "ready",
                      "Ready to start",
                      workCounts.ready,
                      "bg-cyan",
                      "Ready to start",
                    ],
                    [
                      "unreviewable",
                      "Not reviewable here",
                      workCounts.unreviewable,
                      "bg-fog",
                      "Not reviewable",
                    ],
                  ] as const
                ).map(([view, label, count, dot, shortLabel]) => (
                  <WorkTab
                    key={view}
                    label={label}
                    shortLabel={shortLabel}
                    count={count}
                    dot={dot}
                    selected={workView === view}
                    onSelect={() => setWorkView(view)}
                  />
                ))}
                {(hasConnectedRepositories ||
                  unimportedPullRequests.isError) && (
                  <WorkTab
                    label="Un-imported"
                    count={workCounts.unimported}
                    dot="bg-coral"
                    selected={workView === "unimported"}
                    onSelect={() => setWorkView("unimported")}
                  />
                )}
              </nav>
              {(hasImportedWork ||
                workView === "reviewed" ||
                workView === "closed" ||
                workView === "removed") && (
                <>
                  <p className="text-fog mt-2 hidden px-3 pt-2 pb-1 text-[10px] font-semibold tracking-[.1em] uppercase @4xl/inbox:block">
                    History
                  </p>
                  <nav
                    className="contents @4xl/inbox:grid @4xl/inbox:grid-cols-1 @4xl/inbox:gap-0.5"
                    aria-label="Review history"
                  >
                    {(reviewed.length > 0 || workView === "reviewed") && (
                      <WorkTab
                        label="Reviewed"
                        count={workCounts.reviewed}
                        dot="bg-lime"
                        selected={workView === "reviewed"}
                        onSelect={() => setWorkView("reviewed")}
                      />
                    )}
                    <WorkTab
                      label="Closed history"
                      shortLabel="Closed"
                      count={workCounts.closed}
                      dot="bg-cyan"
                      selected={workView === "closed"}
                      onSelect={() => setWorkView("closed")}
                    />
                    {(removed.length > 0 || workView === "removed") && (
                      <WorkTab
                        label="Removed"
                        count={workCounts.removed}
                        dot="bg-fog"
                        selected={workView === "removed"}
                        onSelect={() => setWorkView("removed")}
                      />
                    )}
                  </nav>
                </>
              )}
            </aside>
          )}

          <div className="min-w-0">
            <div className="mb-4 flex flex-wrap items-end justify-between gap-3">
              <h2 className="text-base font-medium">{sectionTitle}</h2>
              <span
                aria-live="polite"
                className="text-fog text-xs tabular-nums"
              >
                {listedCount === listedTotal
                  ? countLabel(listedTotal, "pull request")
                  : `${listedCount} of ${countLabel(listedTotal, "pull request")}`}
              </span>
            </div>
            {showCatchUpEmpty ? (
              <div className="bg-surface/55 grid min-h-80 place-items-center rounded-3xl border border-dashed border-line-strong p-8 text-center">
                <div>
                  <span className="text-lime mx-auto grid size-12 place-items-center rounded-2xl bg-lime/10">
                    {hasAnyPullRequest ? (
                      <CheckCheck className="size-5" />
                    ) : (
                      <GitPullRequest className="size-5" />
                    )}
                  </span>
                  <h3 className="mt-5 text-lg font-medium">
                    {synchronizing.length > 0
                      ? "Your review is being prepared"
                      : hasAnyPullRequest
                        ? "You're caught up"
                        : "Connect your first repository"}
                  </h3>
                  <p className="text-mist mx-auto mt-2 max-w-sm text-sm leading-6">
                    {synchronizing.length > 0
                      ? "You can stay on this page. The pull request will appear as soon as its dependency path is ready."
                      : hasAnyPullRequest
                        ? "There is nothing waiting for review. Closed and finished work stays in My work."
                        : "Add GitHub, GitLab, Azure DevOps, or Bitbucket and choose the pull requests you want to review with full context."}
                  </p>
                  {synchronizing.length === 0 && !hasAnyPullRequest && (
                    <Button asChild className="mt-6">
                      <Link href="/settings/providers">
                        <LinkPendingSpinner />
                        Connect a provider
                      </Link>
                    </Button>
                  )}
                </div>
              </div>
            ) : (
              <>
                {showListFilters && (
                  <div className="@container/filters bg-surface/55 mb-3 flex flex-col gap-2 rounded-2xl border border-line p-3">
                    <InvolvementFilter
                      onChange={setInvolvement}
                      value={involvement}
                    />
                    <div className="flex flex-wrap items-center gap-2">
                      <label className="relative order-1 min-w-0 flex-1 basis-32">
                        <span className="sr-only">Search pull requests</span>
                        <Search className="text-fog pointer-events-none absolute top-1/2 left-3 size-3.5 -translate-y-1/2" />
                        <input
                          type="search"
                          value={searchQuery}
                          onChange={(event) =>
                            setSearchQuery(event.currentTarget.value)
                          }
                          placeholder="Search"
                          className="bg-ink/35 placeholder:text-fog h-9 w-full rounded-xl border border-line py-2 pr-3 pl-9 text-xs outline-none transition focus:border-line-strong"
                        />
                      </label>
                      <select
                        aria-label="Filter by provider"
                        value={providerFilter}
                        onChange={(event) => {
                          setProviderFilter(
                            event.currentTarget.value as
                              | "all"
                              | PriorityInboxItem["provider"],
                          );
                        }}
                        className="bg-ink/35 order-3 h-9 min-w-0 flex-1 basis-[calc(50%-0.25rem)] rounded-xl border border-line px-3 text-xs outline-none transition focus:border-line-strong @2xl/filters:order-2 @2xl/filters:max-w-36 @2xl/filters:flex-none @2xl/filters:basis-auto"
                      >
                        <option value="all">All providers</option>
                        {PROVIDER_NAMES.map((provider) => (
                          <option key={provider} value={provider}>
                            {providerLabel(provider)}
                          </option>
                        ))}
                      </select>
                      <RepositoryFilter
                        className="order-3 flex-1 basis-[calc(50%-0.25rem)] @2xl/filters:order-2 @2xl/filters:max-w-52 @2xl/filters:flex-none @2xl/filters:basis-auto"
                        onChange={setRepositoryFilter}
                        providerFilter={providerFilter}
                        repositories={repositories}
                        selected={repositoryFilter}
                      />
                      <button
                        type="button"
                        role="switch"
                        aria-checked={showDrafts}
                        aria-label="Show draft pull requests"
                        title={
                          showDrafts
                            ? "Hide draft pull requests"
                            : "Show draft pull requests"
                        }
                        onClick={() => setShowDrafts((current) => !current)}
                        className="bg-ink/35 order-2 flex h-9 shrink-0 cursor-pointer items-center gap-2 rounded-xl border border-line px-3 text-xs outline-none transition hover:border-line-strong focus-visible:border-line-strong @2xl/filters:order-4"
                      >
                        <span className="text-mist pointer-events-none">
                          Drafts
                        </span>
                        <span
                          aria-hidden="true"
                          className={cn(
                            "pointer-events-none relative block h-5 w-9 rounded-full border transition",
                            showDrafts
                              ? "border-lime bg-lime"
                              : "border-line bg-surface-subtle",
                          )}
                        >
                          <span
                            className={cn(
                              "absolute top-1/2 size-3.5 -translate-y-1/2 rounded-full shadow-sm transition-[left]",
                              showDrafts
                                ? "left-[1.125rem] bg-accent-foreground"
                                : "left-0.5 bg-cloud",
                            )}
                          />
                        </span>
                      </button>
                      {filtersActive && (
                        <button
                          type="button"
                          aria-label="Clear inbox filters"
                          title="Clear filters"
                          onClick={clearFilters}
                          className="text-mist hover:bg-surface-subtle hover:text-cloud order-2 grid size-9 shrink-0 place-items-center rounded-xl transition @2xl/filters:order-5"
                        >
                          <X className="size-4" />
                        </button>
                      )}
                    </div>
                  </div>
                )}

                {workView === "unimported" ? (
                  <UnimportedInboxSection {...unimportedSectionProps} />
                ) : closedSettling ? (
                  <div
                    role="status"
                    className="bg-surface/45 grid min-h-56 place-items-center rounded-2xl border border-dashed border-line-strong"
                  >
                    <Loader2 className="text-cyan size-4 animate-spin" />
                    <span className="sr-only">Loading closed history</span>
                  </div>
                ) : visibleItems.length === 0 &&
                  !(workView === "all" && visiblePreparationCount > 0) &&
                  !(
                    workView === "all" &&
                    (availableUnimported.length > 0 ||
                      hasUnimportedQueryError ||
                      unimportedPullRequests.isLoading)
                  ) ? (
                  <div className="bg-surface/45 grid min-h-56 place-items-center rounded-2xl border border-dashed border-line-strong p-6 text-center">
                    {!viewHasItems ? (
                      <div>
                        <GitPullRequest className="text-fog mx-auto size-5" />
                        <h3 className="mt-3 text-sm font-medium">
                          {emptyViewCopy[workView].title}
                        </h3>
                        <p className="text-mist mx-auto mt-1 max-w-sm text-xs leading-5">
                          {emptyViewCopy[workView].detail}
                        </p>
                        {workView !== "all" && workCounts.all > 0 && (
                          <button
                            type="button"
                            onClick={() => setWorkView("all")}
                            className="text-lime mt-4 text-xs font-medium hover:underline"
                          >
                            Back to Needs review
                          </button>
                        )}
                      </div>
                    ) : (
                      <div>
                        <Search className="text-fog mx-auto size-5" />
                        <h3 className="mt-3 text-sm font-medium">
                          {draftsHidden
                            ? "Draft pull requests are hidden"
                            : "No pull requests match"}
                        </h3>
                        <p className="text-mist mt-1 text-xs">
                          {draftsHidden
                            ? "Turn on Drafts to include them in this list."
                            : inboxInvolvementEmptyDetail(involvement)}
                        </p>
                        {draftsHidden ? (
                          <button
                            type="button"
                            onClick={() => setShowDrafts(true)}
                            className="text-lime mt-4 text-xs font-medium hover:underline"
                          >
                            Show drafts
                          </button>
                        ) : (
                          filtersActive && (
                            <button
                              type="button"
                              onClick={clearFilters}
                              className="text-lime mt-4 text-xs font-medium hover:underline"
                            >
                              Clear filters
                            </button>
                          )
                        )}
                      </div>
                    )}
                  </div>
                ) : (
                  <div className="space-y-6">
                    {workView === "all" && visiblePreparationCount > 0 && (
                      <ReviewPreparationList
                        failedSyncs={visibleFailedSyncs}
                        synchronizing={visibleSynchronizing}
                        retryingKeys={pendingPreparationKeys}
                        dismissingIds={dismissingSyncIds}
                        onDismiss={(sync) =>
                          dismissSyncFailure.mutate({ syncId: sync.id })
                        }
                        onRetry={(sync) =>
                          prepareReview.mutate({
                            repositoryId: sync.repositoryId,
                            number: sync.pullRequestNumber,
                          })
                        }
                      />
                    )}
                    {visibleItems.length > 0 && (
                      <PullRequestList
                        pullRequests={visibleItems}
                        fetchedAt={fetchedAt}
                        kind={listKind}
                        showPriorityGroups={!isHistoryView(workView)}
                        pendingPullRequestId={pendingPullRequestId}
                        canStartAiReview={canStartAiReview}
                        aiReviewDisabled={aiReviewDisabled}
                        mergeConflictKeys={mergeConflictKeys}
                        onRemove={
                          listKind === "active" || listKind === "reviewed"
                            ? (pullRequest) =>
                                removeFromQueue.mutate({
                                  pullRequestId: pullRequest.id,
                                })
                            : undefined
                        }
                        onRestore={
                          listKind === "removed"
                            ? (pullRequest) =>
                                restoreToQueue.mutate({
                                  pullRequestId: pullRequest.id,
                                })
                            : undefined
                        }
                      />
                    )}
                    {workView === "closed" &&
                      closedPages.hasNextPage &&
                      visibleItems.length > 0 && (
                        <HistoryPageLoader
                          loaded={closed.length}
                          matching={closedMatching}
                          loading={closedPages.isFetchingNextPage}
                          onLoadMore={() => void closedPages.fetchNextPage()}
                        />
                      )}
                    {workView === "all" &&
                      (availableUnimported.length > 0 ||
                        unimportedPullRequests.isLoading ||
                        unimportedPullRequests.isError ||
                        (unimportedPullRequests.data?.errors.length ?? 0) >
                          0) && (
                        <UnimportedInboxSection
                          {...unimportedSectionProps}
                          heading
                        />
                      )}
                  </div>
                )}
              </>
            )}
          </div>
        </div>
      </section>
    </PageContainer>
  );
}

/**
 * Loads the next page of closed history once the end of the list scrolls into
 * view, with a button for keyboards and browsers without that signal.
 */
function HistoryPageLoader({
  loaded,
  matching,
  loading,
  onLoadMore,
}: {
  loaded: number;
  matching: number;
  loading: boolean;
  onLoadMore: () => void;
}) {
  const sentinel = useRef<HTMLDivElement>(null);
  const loadMore = useRef(onLoadMore);
  useEffect(() => {
    loadMore.current = onLoadMore;
  });
  useEffect(() => {
    const element = sentinel.current;
    if (!element || loading || typeof IntersectionObserver === "undefined") {
      return;
    }
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          loadMore.current();
        }
      },
      { rootMargin: "400px 0px" },
    );
    observer.observe(element);
    return () => observer.disconnect();
  }, [loading]);
  return (
    <div
      ref={sentinel}
      className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-line bg-surface/45 px-4 py-3"
    >
      <span className="text-fog text-xs tabular-nums">
        Showing {loaded} of {countLabel(matching, "pull request")}
      </span>
      <Button
        size="sm"
        variant="secondary"
        loading={loading}
        onClick={onLoadMore}
      >
        Load more
      </Button>
    </div>
  );
}

/** Renders un-imported pull requests with prepare actions and load errors. */
function UnimportedInboxSection({
  draftsHidden,
  errorMessage,
  errors,
  filtersActive,
  heading = false,
  involvement,
  isError,
  isLoading,
  onClearFilters,
  onPrepare,
  onRetry,
  onShowDrafts,
  pendingKeys,
  pullRequests,
  totalCount,
}: UnimportedInboxSectionProps) {
  return (
    <div className="space-y-3">
      {heading && (
        <div className="flex flex-wrap items-end justify-between gap-3">
          <h3 className="text-base font-medium">Un-imported PRs</h3>
          <span className="text-fog text-xs tabular-nums">
            {pullRequests.length === totalCount
              ? countLabel(totalCount, "pull request")
              : `${pullRequests.length} of ${countLabel(totalCount, "pull request")}`}
          </span>
        </div>
      )}
      {isError && (
        <div
          role="alert"
          className="border-coral/25 bg-coral/[.055] flex items-start gap-3 rounded-xl border px-4 py-3"
        >
          <CircleAlert className="text-coral mt-0.5 size-4 shrink-0" />
          <div className="min-w-0 flex-1">
            <p className="text-xs font-medium">
              Un-imported pull requests could not be loaded
            </p>
            <p className="text-mist mt-1 text-[11px] leading-5">
              {errorMessage ??
                "The provider could not list open pull requests."}
            </p>
          </div>
          <Button size="sm" variant="secondary" onClick={onRetry}>
            <RefreshCw className="size-3.5" />
            Retry
          </Button>
        </div>
      )}
      {errors.map((error) => (
        <div
          key={error.repositoryId}
          role="alert"
          className="border-coral/25 bg-coral/[.055] flex items-start gap-3 rounded-xl border px-4 py-3"
        >
          <CircleAlert className="text-coral mt-0.5 size-4 shrink-0" />
          <div>
            <p className="text-xs font-medium">
              {error.repositoryOwner}/{error.repositoryName} could not be
              checked
            </p>
            <p className="text-mist mt-1 text-[11px] leading-5">
              {error.message}
            </p>
          </div>
        </div>
      ))}
      {isLoading ? (
        <div className="bg-surface/45 grid min-h-40 place-items-center rounded-2xl border border-dashed border-line-strong">
          <Loader2 className="text-cyan size-4 animate-spin" />
        </div>
      ) : pullRequests.length === 0 ? (
        <div className="bg-surface/45 grid min-h-40 place-items-center rounded-2xl border border-dashed border-line-strong p-6 text-center">
          <div>
            <GitPullRequest className="text-fog mx-auto size-5" />
            <h3 className="mt-3 text-sm font-medium">
              {totalCount === 0
                ? isError || errors.length > 0
                  ? "Some repositories could not be checked"
                  : "No un-imported pull requests"
                : draftsHidden
                  ? "Draft pull requests are hidden"
                  : "No pull requests match"}
            </h3>
            <p className="text-mist mt-1 text-xs">
              {totalCount === 0
                ? isError || errors.length > 0
                  ? "Refresh to check for open pull requests again."
                  : "Every open pull request from your connected repositories is already in your queue or history."
                : draftsHidden
                  ? "Turn on Drafts to include them in this list."
                  : inboxInvolvementEmptyDetail(involvement)}
            </p>
            {draftsHidden ? (
              <button
                type="button"
                onClick={onShowDrafts}
                className="text-lime mt-4 text-xs font-medium hover:underline"
              >
                Show drafts
              </button>
            ) : (
              filtersActive &&
              totalCount > 0 && (
                <button
                  type="button"
                  onClick={onClearFilters}
                  className="text-lime mt-4 text-xs font-medium hover:underline"
                >
                  Clear filters
                </button>
              )
            )}
          </div>
        </div>
      ) : (
        <UnimportedPullRequestList
          onPrepare={onPrepare}
          pendingKeys={pendingKeys}
          pullRequests={pullRequests}
        />
      )}
    </div>
  );
}

/**
 * Renders one selectable My work or history view.
 *
 * In the side column it is a list row; where the views sit above the list it
 * becomes a compact tile, count first, so every view fits in two short rows.
 */
function WorkTab({
  label,
  shortLabel = label,
  count,
  dot,
  selected,
  onSelect,
}: {
  label: string;
  /** Fits a phone-width tile; defaults to `label`. */
  shortLabel?: string;
  count: number;
  dot: string;
  selected: boolean;
  onSelect: () => void;
}) {
  return (
    <button
      type="button"
      aria-label={`${label}, ${count}`}
      aria-pressed={selected}
      onClick={onSelect}
      className={cn(
        "grid min-w-0 grid-cols-[auto_minmax(0,1fr)] items-center gap-x-1.5 gap-y-0.5 rounded-xl px-2.5 py-2 text-left text-xs @4xl/inbox:flex @4xl/inbox:gap-2 @4xl/inbox:px-3 @4xl/inbox:py-2.5",
        selected
          ? "bg-surface-subtle text-cloud font-medium"
          : "text-mist hover:bg-surface-subtle/70 hover:text-cloud transition",
      )}
    >
      <span
        aria-hidden="true"
        className={`size-1.5 shrink-0 rounded-full ${dot}`}
      />
      <span className="text-cloud order-1 text-sm font-semibold tabular-nums @4xl/inbox:text-fog @4xl/inbox:order-2 @4xl/inbox:text-xs @4xl/inbox:font-normal">
        {count}
      </span>
      <span className="order-2 col-span-2 min-w-0 truncate text-[11px] @4xl/inbox:order-1 @4xl/inbox:flex-1 @4xl/inbox:text-xs @4xl/inbox:whitespace-normal">
        <span className="@4xl/inbox:hidden">{shortLabel}</span>
        <span className="hidden @4xl/inbox:inline">{label}</span>
      </span>
    </button>
  );
}
