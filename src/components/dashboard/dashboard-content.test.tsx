// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
import {
  cleanup,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ComponentProps } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { dashboardFilters } from "~/lib/dashboard-filters";
import {
  type InboxFilters,
  inboxFilterPredicate,
  priorityInboxRepositoryKey,
} from "~/lib/priority-inbox";
import { api } from "~/trpc/react";
import { PullRequestsContent } from "./dashboard-content";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn() }),
}));

const queryState = vi.hoisted(() => ({
  activeSyncs: [
    {
      id: "sync-1",
      repositoryId: "repository-1",
      pullRequestNumber: 42,
      status: "running",
      progress: 25,
      createdAt: new Date(),
      startedAt: new Date(),
      repositoryOwner: "reviewduck",
      repositoryName: "app",
      provider: "azure_devops",
      title: "Make synchronization visible",
    },
  ] as Array<Record<string, unknown>>,
  recentSyncFailures: [] as Array<Record<string, unknown>>,
  failuresRefetch: vi.fn(),
  dashboardRefetch: vi.fn(),
  activeSyncsRefetch: vi.fn(),
  dashboardSetData: vi.fn(),
  dashboardInvalidate: vi.fn(),
  removeMutate: vi.fn(),
  restoreMutate: vi.fn(),
  syncMutate: vi.fn(),
  dismissMutate: vi.fn(),
  unimported: {
    pullRequests: [] as Array<Record<string, unknown>>,
    errors: [] as Array<Record<string, unknown>>,
    repositoryCount: 0,
    mergeConflictKeys: [] as string[],
  },
  closed: [] as Array<Record<string, unknown>>,
  closedPage: (_input: Record<string, unknown>): unknown => undefined,
  closedRefetch: vi.fn(),
  closedFetchNextPage: vi.fn(),
  unimportedError: undefined as { message: string } | undefined,
  unimportedRefetch: vi.fn(),
  unimportedInvalidate: vi.fn(),
  startAiMutate: vi.fn(),
  aiConfiguration: {
    deepReviewAvailable: true,
    mode: "on_demand",
    ready: true,
    reviewPullRequests: false,
  },
}));

vi.mock("~/trpc/react", () => ({
  api: {
    useUtils: vi.fn(() => ({
      ai: {
        reviewStatus: { setData: vi.fn() },
        reviewRuns: { invalidate: vi.fn() },
        reviewHistory: { invalidate: vi.fn() },
      },
      review: {
        deepReviewFindings: { invalidate: vi.fn() },
        dashboard: {
          setData: queryState.dashboardSetData,
          invalidate: queryState.dashboardInvalidate,
        },
        activeSyncs: { invalidate: vi.fn() },
        recentSyncFailures: { setData: vi.fn(), invalidate: vi.fn() },
      },
      provider: {
        listUnimportedPullRequests: {
          invalidate: queryState.unimportedInvalidate,
        },
        listOpenPullRequests: { invalidate: vi.fn() },
      },
    })),
    provider: {
      listUnimportedPullRequests: {
        useQuery: vi.fn(() => ({
          data: queryState.unimported,
          error: queryState.unimportedError,
          isError: Boolean(queryState.unimportedError),
          isLoading: false,
          refetch: queryState.unimportedRefetch,
        })),
      },
    },
    review: {
      closedHistory: {
        useQuery: vi.fn((input: Record<string, unknown>) => ({
          data: queryState.closedPage(input),
          isFetching: false,
          refetch: queryState.closedRefetch,
        })),
        useInfiniteQuery: vi.fn(
          (input: Record<string, unknown>, options: { enabled: boolean }) => {
            if (!options.enabled) {
              return {
                data: undefined,
                hasNextPage: false,
                isFetchingNextPage: false,
                fetchNextPage: queryState.closedFetchNextPage,
                refetch: queryState.closedRefetch,
              };
            }
            const page = queryState.closedPage(input) as {
              nextCursor: number | null;
            };
            return {
              data: { pages: [page], pageParams: [null] },
              hasNextPage: page.nextCursor !== null,
              isFetchingNextPage: false,
              fetchNextPage: queryState.closedFetchNextPage,
              refetch: queryState.closedRefetch,
            };
          },
        ),
      },
      removeFromQueue: {
        useMutation: vi.fn(() => ({ mutate: queryState.removeMutate })),
      },
      restoreToQueue: {
        useMutation: vi.fn(() => ({ mutate: queryState.restoreMutate })),
      },
      activeSyncs: {
        useQuery: vi.fn(() => ({
          data: queryState.activeSyncs,
          isFetched: true,
          refetch: queryState.activeSyncsRefetch,
        })),
      },
      recentSyncFailures: {
        useQuery: vi.fn(() => ({
          data: queryState.recentSyncFailures,
          refetch: queryState.failuresRefetch,
        })),
      },
      dismissSyncFailure: {
        useMutation: vi.fn(() => ({ mutate: queryState.dismissMutate })),
      },
      dashboard: {
        useQuery: vi.fn((_input, options) => ({
          data: options.initialData,
          refetch: queryState.dashboardRefetch,
        })),
      },
      sync: {
        useMutation: vi.fn(
          (options?: {
            onMutate?: (input: {
              repositoryId: string;
              number: number;
            }) => void;
          }) => ({
            mutate: (input: { repositoryId: string; number: number }) => {
              options?.onMutate?.(input);
              queryState.syncMutate(input);
            },
            isPending: false,
          }),
        ),
      },
    },
    ai: {
      reviewRuns: { useQuery: vi.fn(() => ({ data: [] })) },
      reviewStatus: {
        useQuery: vi.fn(() => ({ data: null, isLoading: false })),
      },
      reviewHistory: {
        useQuery: vi.fn(() => ({ data: [], isLoading: false })),
      },
      reviewRun: { useQuery: vi.fn(() => ({ data: null, isLoading: false })) },
      configuration: {
        useQuery: vi.fn(() => ({
          data: queryState.aiConfiguration,
        })),
      },
      start: {
        useMutation: vi.fn(
          (options?: {
            onSuccess?: (job: { pullRequestId: string }) => void;
          }) => ({
            mutate: (input: { pullRequestId: string; kind: string }) => {
              queryState.startAiMutate(input);
              options?.onSuccess?.({ pullRequestId: input.pullRequestId });
            },
            isPending: false,
          }),
        ),
      },
    },
  },
}));

/** Answers a closed history read the way the server filters and pages it. */
queryState.closedPage = (input) => {
  const filters: InboxFilters & { cursor?: number; limit: number } = {
    involvement: "all",
    provider: "all",
    repositories: [],
    search: "",
    limit: 0,
    ...input,
  };
  const rows = queryState.closed as unknown as ClosedRow[];
  const matched = rows.filter(inboxFilterPredicate(filters));
  const offset = filters.cursor ?? 0;
  const nextOffset = offset + filters.limit;
  return {
    total: rows.length,
    matching: matched.length,
    repositories: [
      ...new Map(
        rows.map((row) => [priorityInboxRepositoryKey(row), row]),
      ).values(),
    ].map(({ provider, repositoryName, repositoryOwner }) => ({
      provider,
      repositoryName,
      repositoryOwner,
    })),
    items: matched.slice(offset, nextOffset),
    nextCursor:
      filters.limit > 0 && nextOffset < matched.length ? nextOffset : null,
  };
};

type ClosedRow = ComponentProps<
  typeof PullRequestsContent
>["initialClosedHistory"]["items"][number];

/** The closed history counts the inbox page reads for its first render. */
function closedHistory() {
  return queryState.closedPage({ limit: 0 }) as ComponentProps<
    typeof PullRequestsContent
  >["initialClosedHistory"];
}

/** Opens a jsdom dialog the way a browser would, then restores the original. */
function withBrowserShowModal() {
  const original = Object.getOwnPropertyDescriptor(
    HTMLDialogElement.prototype,
    "showModal",
  );
  HTMLDialogElement.prototype.showModal = function showModal(
    this: HTMLDialogElement,
  ) {
    this.setAttribute("open", "");
  };
  return () => {
    if (original)
      Object.defineProperty(HTMLDialogElement.prototype, "showModal", original);
    else
      delete (HTMLDialogElement.prototype as { showModal?: unknown }).showModal;
  };
}

afterEach(() => {
  cleanup();
  localStorage.clear();
  queryState.activeSyncs = [
    {
      id: "sync-1",
      repositoryId: "repository-1",
      pullRequestNumber: 42,
      status: "running",
      progress: 25,
      createdAt: new Date(),
      startedAt: new Date(),
      repositoryOwner: "reviewduck",
      repositoryName: "app",
      provider: "azure_devops",
      title: "Make synchronization visible",
    },
  ];
  queryState.recentSyncFailures = [];
  queryState.failuresRefetch.mockReset();
  queryState.dashboardRefetch.mockReset();
  queryState.activeSyncsRefetch.mockReset();
  queryState.dashboardSetData.mockReset();
  queryState.dashboardInvalidate.mockReset();
  queryState.removeMutate.mockReset();
  queryState.restoreMutate.mockReset();
  queryState.syncMutate.mockReset();
  queryState.dismissMutate.mockReset();
  queryState.unimportedRefetch.mockReset();
  queryState.unimportedInvalidate.mockReset();
  queryState.unimported = {
    pullRequests: [],
    errors: [],
    repositoryCount: 0,
    mergeConflictKeys: [] as string[],
  };
  queryState.unimportedError = undefined;
  queryState.closed = [];
  queryState.closedRefetch.mockReset();
  queryState.closedFetchNextPage.mockReset();
  queryState.startAiMutate.mockReset();
  queryState.aiConfiguration = {
    deepReviewAvailable: true,
    mode: "on_demand",
    ready: true,
    reviewPullRequests: false,
  };
});

describe("PullRequestsContent", () => {
  /** Builds one dashboard item with focused test overrides. */
  const pullRequest = (
    overrides: Partial<
      ComponentProps<typeof PullRequestsContent>["initialPullRequests"][number]
    > & { id: string },
  ): ComponentProps<
    typeof PullRequestsContent
  >["initialPullRequests"][number] => {
    const { id, ...rest } = overrides;
    return {
      id,
      number: 42,
      title: "Improve the dashboard",
      authorLogin: "reviewer",
      state: "open",
      sourceBranch: "feature/dashboard",
      targetBranch: "main",
      lastSyncedAt: new Date("2026-08-15T12:00:00Z"),
      updatedAt: new Date("2026-08-15T12:00:00Z"),
      additions: 12,
      deletions: 2,
      repositoryOwner: "acme",
      repositoryName: "web",
      provider: "github",
      assignedToViewer: false,
      authoredByViewer: false,
      queueState: "active",
      queuedAt: new Date("2026-08-14T12:00:00Z"),
      changedUnits: 0,
      openFindings: { critical: 0, high: 0 },
      totalUnits: 4,
      signedUnits: 0,
      labels: [],
      ...rest,
    };
  };
  /** Builds one merged history row, which also carries its provider link. */
  const closedPullRequest = (
    overrides: Parameters<typeof pullRequest>[0],
  ): ClosedRow => ({
    ...pullRequest({ state: "merged", ...overrides }),
    webUrl: `https://example.com/pull/${overrides.number ?? 42}`,
  });
  /** The merged pull request the history tests open. */
  const mergedSettlement = () =>
    closedPullRequest({ id: "closed", number: 88, title: "Merged settlement" });

  it("shows how long a review waits, and its last sync on hover", () => {
    const lastSyncedAt = new Date("2026-08-15T12:00:37.245Z");
    const queuedAt = new Date("2026-08-12T12:00:00Z");
    render(
      <PullRequestsContent
        initialPullRequests={[
          pullRequest({
            id: "synced",
            lastSyncedAt,
            queuedAt,
            updatedAt: new Date("2026-08-16T12:00:00Z"),
          }),
        ]}
        fetchedAt={Date.parse("2026-08-16T12:00:00Z")}
        initialClosedHistory={closedHistory()}
      />,
    );

    expect(screen.getByText(/^Added /u)).toHaveAttribute(
      "datetime",
      queuedAt.toISOString(),
    );
    expect(screen.getByText(/^Added /u)).toHaveAttribute(
      "title",
      `Last synced ${lastSyncedAt.toISOString()}`,
    );
    expect(screen.getByText("feature/dashboard")).toBeVisible();
    expect(screen.getByText("main")).toBeVisible();
  });

  it("names the next action and the findings behind it", () => {
    render(
      <PullRequestsContent
        initialPullRequests={[
          pullRequest({
            id: "mine",
            authoredByViewer: true,
            openFindings: { critical: 1, high: 2 },
          }),
          pullRequest({ id: "changed", signedUnits: 2, changedUnits: 2 }),
        ]}
        fetchedAt={Date.parse("2026-08-16T12:00:00Z")}
        initialClosedHistory={closedHistory()}
      />,
    );

    expect(screen.getByText("Check 2 changed units")).toBeVisible();
    expect(screen.getByText("Address 3 findings")).toBeVisible();
    expect(screen.getByText("1 critical · 2 high findings")).toBeVisible();
  });

  it("shows durable sync progress and refreshes reviews when it finishes", async () => {
    const view = render(
      <PullRequestsContent
        initialPullRequests={[]}
        fetchedAt={Date.now()}
        initialClosedHistory={closedHistory()}
      />,
    );

    const preparationStatus = screen.getByRole("region", {
      name: "Review preparation status",
    });
    expect(
      within(preparationStatus).getByText("Preparing for review"),
    ).toBeVisible();
    expect(within(preparationStatus).getByText("Azure DevOps")).toBeVisible();
    expect(
      within(preparationStatus).getByText("reviewduck/app #42"),
    ).toBeVisible();
    expect(
      within(preparationStatus).getByText("Make synchronization visible"),
    ).toBeVisible();
    expect(
      within(preparationStatus).getByText(
        "Fetching pull request and changed files",
      ),
    ).toBeVisible();
    expect(
      screen.getByRole("progressbar", {
        name: "reviewduck/app #42 synchronization progress",
      }),
    ).toHaveAttribute("aria-valuenow", "25");
    expect(
      screen.queryByText("The review queue updates automatically"),
    ).not.toBeInTheDocument();

    queryState.activeSyncs = [];
    view.rerender(
      <PullRequestsContent
        initialPullRequests={[]}
        fetchedAt={Date.now()}
        initialClosedHistory={closedHistory()}
      />,
    );

    await waitFor(() =>
      expect(queryState.dashboardRefetch).toHaveBeenCalledTimes(1),
    );
    expect(queryState.failuresRefetch).toHaveBeenCalledTimes(1);
  });

  it("keeps a recent synchronization failure visible with safe guidance", () => {
    queryState.activeSyncs = [];
    queryState.recentSyncFailures = [
      {
        id: "sync-failed",
        repositoryId: "repository-failed",
        pullRequestNumber: 18_622,
        progress: 10,
        completedAt: new Date(),
        repositoryOwner: "DSAIE",
        repositoryName: "hub-app",
        provider: "azure_devops",
        title: "Track Chat AI token usage per user and model",
        message:
          "Azure DevOps denied access while loading this pull request. Reconnect a token with Code: Read & write access to this repository.",
        failureKind: "forbidden",
      },
    ];

    render(
      <PullRequestsContent
        initialPullRequests={[]}
        fetchedAt={Date.now()}
        initialClosedHistory={closedHistory()}
      />,
    );

    const preparationStatus = screen.getByRole("region", {
      name: "Review preparation status",
    });
    expect(
      within(preparationStatus).getByText("Preparation needs attention"),
    ).toBeVisible();
    expect(within(preparationStatus).getByText("Azure DevOps")).toBeVisible();
    expect(
      within(preparationStatus).getByText("DSAIE/hub-app #18622"),
    ).toBeVisible();
    expect(
      within(preparationStatus).getByText(
        /Failed at 10% while fetching pull request/,
      ),
    ).toHaveTextContent(
      "Reconnect a token with Code: Read & write access to this repository.",
    );
    expect(
      screen.getByRole("link", { name: "Review connection" }),
    ).toHaveAttribute("href", "/settings/providers");
    expect(screen.getByRole("button", { name: "Retry" })).toBeVisible();
  });

  it("retries a failed synchronization from the inbox", async () => {
    const user = userEvent.setup();
    queryState.activeSyncs = [];
    queryState.recentSyncFailures = [
      {
        id: "sync-failed",
        repositoryId: "repository-failed",
        pullRequestNumber: 18_622,
        progress: 10,
        completedAt: new Date(),
        repositoryOwner: "DSAIE",
        repositoryName: "hub-app",
        provider: "azure_devops",
        title: "Track Chat AI token usage per user and model",
        message: "Azure DevOps denied access while loading this pull request.",
        failureKind: "forbidden",
      },
    ];

    render(
      <PullRequestsContent
        initialPullRequests={[]}
        fetchedAt={Date.now()}
        initialClosedHistory={closedHistory()}
      />,
    );
    await user.click(screen.getByRole("button", { name: "Retry" }));
    expect(queryState.syncMutate).toHaveBeenCalledWith({
      repositoryId: "repository-failed",
      number: 18_622,
    });
  });

  it("keeps every concurrent preparation retry disabled independently", async () => {
    const user = userEvent.setup();
    queryState.activeSyncs = [];
    queryState.recentSyncFailures = [
      {
        id: "sync-failed-a",
        repositoryId: "repository-a",
        pullRequestNumber: 101,
        progress: 10,
        completedAt: new Date(),
        repositoryOwner: "acme",
        repositoryName: "web",
        provider: "github",
        title: "First failed review",
        message: "The first preparation failed.",
        failureKind: "unknown",
      },
      {
        id: "sync-failed-b",
        repositoryId: "repository-b",
        pullRequestNumber: 202,
        progress: 20,
        completedAt: new Date(),
        repositoryOwner: "acme",
        repositoryName: "api",
        provider: "github",
        title: "Second failed review",
        message: "The second preparation failed.",
        failureKind: "unknown",
      },
    ];

    render(
      <PullRequestsContent
        initialPullRequests={[]}
        fetchedAt={Date.now()}
        initialClosedHistory={closedHistory()}
      />,
    );

    const retryButtons = screen.getAllByRole("button", { name: "Retry" });
    expect(retryButtons).toHaveLength(2);
    const [firstRetry, secondRetry] = retryButtons;
    if (!firstRetry || !secondRetry) throw new Error("Retry buttons missing");
    await user.click(firstRetry);
    expect(firstRetry).toBeDisabled();
    expect(secondRetry).toBeEnabled();

    await user.click(secondRetry);
    expect(firstRetry).toBeDisabled();
    expect(secondRetry).toBeDisabled();
    expect(queryState.syncMutate).toHaveBeenNthCalledWith(1, {
      repositoryId: "repository-a",
      number: 101,
    });
    expect(queryState.syncMutate).toHaveBeenNthCalledWith(2, {
      repositoryId: "repository-b",
      number: 202,
    });
  });

  it("keeps recovery controls for a missing pull request and dismisses it outside the review count", async () => {
    const user = userEvent.setup();
    queryState.activeSyncs = [];
    queryState.recentSyncFailures = [
      {
        id: "sync-missing",
        repositoryId: "repository-missing",
        pullRequestNumber: 99,
        progress: 10,
        completedAt: new Date(),
        repositoryOwner: "mock-org",
        repositoryName: "acme-web",
        provider: "github",
        title: null,
        message: "GitHub could not find this pull request.",
        failureKind: "not_found",
      },
    ];

    render(
      <PullRequestsContent
        initialPullRequests={[]}
        fetchedAt={Date.now()}
        initialClosedHistory={closedHistory()}
      />,
    );

    expect(screen.getByRole("button", { name: "Retry" })).toBeVisible();
    expect(
      screen.getByRole("link", { name: "Review connection" }),
    ).toHaveAttribute("href", "/settings/providers");
    expect(
      screen.getByRole("button", { name: "Needs review, 0" }),
    ).toBeVisible();
    await user.click(
      screen.getByRole("button", { name: "Dismiss mock-org/acme-web #99" }),
    );
    expect(queryState.dismissMutate).toHaveBeenCalledWith({
      syncId: "sync-missing",
    });
  });

  it("folds failures past the first few behind a count instead of dropping them", async () => {
    const user = userEvent.setup();
    queryState.activeSyncs = [];
    queryState.recentSyncFailures = [1, 2, 3, 4, 5].map((number) => ({
      id: `sync-${number}`,
      repositoryId: `repository-${number}`,
      pullRequestNumber: number,
      progress: 10,
      completedAt: new Date(),
      repositoryOwner: "acme",
      repositoryName: "web",
      provider: "github",
      title: `Failed review ${number}`,
      message: "The preparation failed.",
      failureKind: "unknown",
    }));

    render(
      <PullRequestsContent
        initialPullRequests={[]}
        fetchedAt={Date.now()}
        initialClosedHistory={closedHistory()}
      />,
    );

    expect(screen.getAllByRole("button", { name: "Retry" })).toHaveLength(3);
    await user.click(
      screen.getByRole("button", { name: "Show 2 more failed preparations" }),
    );
    expect(screen.getAllByRole("button", { name: "Retry" })).toHaveLength(5);
  });

  it("hides a stale failure while the same review is synchronizing", () => {
    queryState.recentSyncFailures = [
      {
        id: "sync-failed",
        repositoryId: "repository-1",
        pullRequestNumber: 42,
        progress: 10,
        completedAt: new Date(),
        repositoryOwner: "reviewduck",
        repositoryName: "app",
        provider: "azure_devops",
        title: "Make synchronization visible",
        message: "The previous preparation failed.",
        failureKind: "unknown",
      },
    ];

    render(
      <PullRequestsContent
        initialPullRequests={[]}
        fetchedAt={Date.now()}
        initialClosedHistory={closedHistory()}
      />,
    );

    expect(screen.getByText("Preparing for review")).toBeVisible();
    expect(
      screen.queryByText("Preparation needs attention"),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Retry" }),
    ).not.toBeInTheDocument();
  });

  it("prioritizes continued work and filters across providers", async () => {
    queryState.activeSyncs = [];
    const user = userEvent.setup();
    const items = [
      pullRequest({
        id: "ready",
        number: 102,
        title: "Retry settlement webhooks",
        authorLogin: "sonia",
        provider: "gitlab",
        repositoryOwner: "payments",
        repositoryName: "api",
      }),
      pullRequest({
        id: "continue",
        number: 101,
        title: "Inventory improvements",
        signedUnits: 2,
        labels: [
          { name: "size:XXL", color: "b60205" },
          { name: "feat", color: "0e8a16" },
        ],
      }),
      pullRequest({
        id: "unsupported",
        number: 103,
        title: "Update generated assets",
        provider: "azure_devops",
        totalUnits: 0,
      }),
    ];
    const view = render(
      <PullRequestsContent
        initialPullRequests={items}
        fetchedAt={Date.now()}
        initialClosedHistory={closedHistory()}
      />,
    );

    const continued = screen.getByText("Inventory improvements");
    const ready = screen.getByText("Retry settlement webhooks");
    expect(
      continued.compareDocumentPosition(ready) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(screen.getByText("Your move")).toBeVisible();
    expect(screen.getByText("size:XXL")).toBeVisible();
    expect(screen.getByText("feat")).toBeVisible();
    expect(screen.getAllByText("Ready to start").length).toBeGreaterThan(0);

    await user.selectOptions(
      screen.getByRole("combobox", { name: "Filter by provider" }),
      "gitlab",
    );
    expect(screen.getByText("Retry settlement webhooks")).toBeVisible();
    expect(
      screen.queryByText("Inventory improvements"),
    ).not.toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "In progress, 0" }),
    ).toBeVisible();
    expect(
      screen.getByRole("button", { name: "Ready to start, 1" }),
    ).toBeVisible();

    await user.click(
      screen.getByRole("button", { name: "Clear inbox filters" }),
    );
    await user.type(
      screen.getByRole("searchbox", { name: "Search pull requests" }),
      "payments/api #102 sonia",
    );
    expect(screen.getByText("Retry settlement webhooks")).toBeVisible();
    expect(
      screen.queryByText("Inventory improvements"),
    ).not.toBeInTheDocument();

    await user.click(
      screen.getByRole("button", { name: "Clear inbox filters" }),
    );
    await user.selectOptions(
      screen.getByRole("combobox", { name: "Filter by provider" }),
      "gitlab",
    );
    await user.click(
      screen.getByRole("button", { name: "Filter by repository" }),
    );
    await user.click(screen.getByRole("option", { name: "payments/api" }));
    view.rerender(
      <PullRequestsContent
        fetchedAt={Date.now()}
        initialClosedHistory={closedHistory()}
        initialPullRequests={items.filter(({ id }) => id !== "ready")}
      />,
    );
    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: "Filter by repository" }),
      ).toHaveTextContent("All repositories"),
    );
  });

  it("toggles closed history from My work without a side rail", async () => {
    queryState.activeSyncs = [];
    queryState.closed = [mergedSettlement()];
    const user = userEvent.setup();
    render(
      <PullRequestsContent
        fetchedAt={Date.now()}
        initialClosedHistory={closedHistory()}
        initialPullRequests={[
          pullRequest({ id: "open", title: "Inventory improvements" }),
        ]}
      />,
    );

    expect(screen.getByText("Inventory improvements")).toBeVisible();
    expect(screen.queryByText("Merged settlement")).not.toBeInTheDocument();
    expect(screen.queryByText("AI assistant")).not.toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Closed history, 1" }));
    expect(
      screen.getByRole("heading", { name: "Closed history" }),
    ).toBeVisible();
    expect(screen.getByText("Merged settlement")).toBeVisible();
    expect(
      screen.queryByText("Inventory improvements"),
    ).not.toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Needs review, 1" }));
    expect(screen.getByText("Inventory improvements")).toBeVisible();
    expect(screen.queryByText("Merged settlement")).not.toBeInTheDocument();
  });

  it("remembers inbox filters in localStorage and restores them on return", async () => {
    queryState.activeSyncs = [];
    const user = userEvent.setup();
    const items = [
      pullRequest({
        id: "ready",
        number: 102,
        title: "Retry settlement webhooks",
        authorLogin: "sonia",
        provider: "gitlab",
        repositoryOwner: "payments",
        repositoryName: "api",
      }),
      pullRequest({
        id: "continue",
        number: 101,
        title: "Inventory improvements",
        signedUnits: 2,
      }),
    ];
    const view = render(
      <PullRequestsContent
        initialPullRequests={items}
        fetchedAt={Date.now()}
        initialClosedHistory={closedHistory()}
      />,
    );

    await user.selectOptions(
      screen.getByRole("combobox", { name: "Filter by provider" }),
      "gitlab",
    );
    await user.click(
      screen.getByRole("button", { name: "Filter by repository" }),
    );
    await user.click(screen.getByRole("option", { name: "payments/api" }));
    await user.type(
      screen.getByRole("searchbox", { name: "Search pull requests" }),
      "sonia",
    );
    expect(dashboardFilters(localStorage)).toEqual({
      involvement: "all",
      provider: "gitlab",
      repositories: ["gitlab:payments/api"],
      search: "sonia",
      showDrafts: true,
    });

    view.unmount();
    render(
      <PullRequestsContent
        initialPullRequests={items}
        fetchedAt={Date.now()}
        initialClosedHistory={closedHistory()}
      />,
    );
    await waitFor(() => {
      expect(
        screen.getByRole("combobox", { name: "Filter by provider" }),
      ).toHaveValue("gitlab");
    });
    expect(
      screen.getByRole("button", { name: "Filter by repository" }),
    ).toHaveTextContent("payments/api");
    expect(
      screen.getByRole("searchbox", { name: "Search pull requests" }),
    ).toHaveValue("sonia");
    expect(screen.getByText("Retry settlement webhooks")).toBeVisible();
    expect(
      screen.queryByText("Inventory improvements"),
    ).not.toBeInTheDocument();
  });

  it("can keep more than one repository selected in the inbox filter", async () => {
    queryState.activeSyncs = [];
    const user = userEvent.setup();
    render(
      <PullRequestsContent
        fetchedAt={Date.now()}
        initialClosedHistory={closedHistory()}
        initialPullRequests={[
          pullRequest({
            id: "ready",
            number: 102,
            title: "Retry settlement webhooks",
            provider: "gitlab",
            repositoryOwner: "payments",
            repositoryName: "api",
          }),
          pullRequest({
            id: "continue",
            number: 101,
            title: "Inventory improvements",
            signedUnits: 2,
          }),
          pullRequest({
            id: "other",
            number: 88,
            title: "Azure handoff",
            provider: "azure_devops",
            repositoryOwner: "ops",
            repositoryName: "hub",
          }),
        ]}
      />,
    );

    await user.click(
      screen.getByRole("button", { name: "Filter by repository" }),
    );
    await user.click(
      screen.getByRole("option", { name: "payments/api · GitLab" }),
    );
    await user.click(screen.getByRole("option", { name: "acme/web · GitHub" }));

    expect(
      screen.getByRole("button", { name: "Filter by repository" }),
    ).toHaveTextContent("2 repositories");
    expect(screen.getByText("Retry settlement webhooks")).toBeVisible();
    expect(screen.getByText("Inventory improvements")).toBeVisible();
    expect(screen.queryByText("Azure handoff")).not.toBeInTheDocument();
    expect(dashboardFilters(localStorage).repositories).toEqual([
      "gitlab:payments/api",
      "github:acme/web",
    ]);
  });

  it("hides draft pull requests from the inbox when the drafts switch is off", async () => {
    queryState.activeSyncs = [];
    const user = userEvent.setup();
    render(
      <PullRequestsContent
        fetchedAt={Date.now()}
        initialClosedHistory={closedHistory()}
        initialPullRequests={[
          pullRequest({
            id: "open",
            title: "Inventory improvements",
          }),
          pullRequest({
            id: "draft",
            number: 1393,
            title: "Draft contribution flow",
            state: "draft",
          }),
        ]}
      />,
    );

    expect(screen.getByText("Inventory improvements")).toBeVisible();
    expect(screen.getByText("Draft contribution flow")).toBeVisible();
    expect(screen.getByText("Draft · Ready to start")).toBeVisible();
    const draftsSwitch = screen.getByRole("switch", {
      name: "Show draft pull requests",
    });
    expect(draftsSwitch).toHaveAttribute("aria-checked", "true");

    await user.click(draftsSwitch);
    expect(draftsSwitch).toHaveAttribute("aria-checked", "false");
    expect(screen.getByText("Inventory improvements")).toBeVisible();
    expect(
      screen.queryByText("Draft contribution flow"),
    ).not.toBeInTheDocument();
    expect(dashboardFilters(localStorage).showDrafts).toBe(false);
    expect(
      screen.getByRole("button", { name: "Ready to start, 1" }),
    ).toBeVisible();
  });

  it("only claims drafts are hidden when the filtered view still has them", async () => {
    queryState.activeSyncs = [];
    const user = userEvent.setup();
    render(
      <PullRequestsContent
        fetchedAt={Date.now()}
        initialClosedHistory={closedHistory()}
        initialPullRequests={[
          pullRequest({
            id: "open",
            title: "Inventory improvements",
            provider: "gitlab",
            repositoryOwner: "payments",
            repositoryName: "api",
          }),
          pullRequest({
            id: "draft",
            number: 1393,
            title: "Draft contribution flow",
            state: "draft",
          }),
        ]}
      />,
    );

    await user.click(
      screen.getByRole("switch", { name: "Show draft pull requests" }),
    );
    await user.selectOptions(
      screen.getByRole("combobox", { name: "Filter by provider" }),
      "gitlab",
    );
    expect(screen.getByText("Inventory improvements")).toBeVisible();
    expect(
      screen.queryByText("Draft pull requests are hidden"),
    ).not.toBeInTheDocument();

    await user.selectOptions(
      screen.getByRole("combobox", { name: "Filter by provider" }),
      "github",
    );
    expect(screen.getByText("Draft pull requests are hidden")).toBeVisible();
    expect(screen.getByRole("button", { name: "Show drafts" })).toBeVisible();
  });

  it("lists un-imported pull requests from connected repositories and can prepare them", async () => {
    queryState.activeSyncs = [];
    queryState.unimported = {
      repositoryCount: 1,
      mergeConflictKeys: [],
      errors: [],
      pullRequests: [
        {
          additions: 4,
          authorAvatarUrl: null,
          authorLogin: "mira",
          deletions: 1,
          externalId: "pr-77",
          number: 77,
          provider: "github",
          repositoryId: "repository-manual",
          repositoryName: "platform",
          repositoryOwner: "acme",
          sourceBranch: "metrics",
          state: "open",
          targetBranch: "main",
          title: "Add usage metrics",
          webUrl: "https://example.com/pull/77",
          labels: [{ name: "size:L", color: "d93f0b" }],
          hasMergeConflicts: true,
        },
      ],
    };
    const user = userEvent.setup();
    render(
      <PullRequestsContent
        fetchedAt={Date.now()}
        initialClosedHistory={closedHistory()}
        initialPullRequests={[
          pullRequest({ id: "ready", title: "Inventory improvements" }),
        ]}
      />,
    );

    expect(
      screen.getByRole("button", { name: "Un-imported, 1" }),
    ).toBeVisible();
    expect(
      screen.getByRole("heading", { name: "Un-imported PRs" }),
    ).toBeVisible();
    expect(
      screen.getByRole("heading", { name: "Your priority inbox" }),
    ).toBeVisible();
    expect(screen.getByText("Add usage metrics")).toBeVisible();
    expect(screen.getByText("size:L")).toBeVisible();
    expect(screen.getByText("Not in your queue")).toBeVisible();
    expect(
      screen.getByRole("button", { name: "Needs review, 1" }),
    ).toBeVisible();
    expect(
      screen.getByLabelText("Merge blocked: conflicts with the target branch"),
    ).toBeVisible();

    await user.click(screen.getByRole("button", { name: "Add for review" }));
    expect(queryState.syncMutate).toHaveBeenCalledWith({
      repositoryId: "repository-manual",
      number: 77,
    });

    await user.click(screen.getByRole("button", { name: "Un-imported, 1" }));
    expect(
      screen.getByRole("heading", { name: "Un-imported PRs" }),
    ).toBeVisible();
    expect(
      screen.queryByRole("heading", { name: "Your priority inbox" }),
    ).not.toBeInTheDocument();
    expect(
      screen.getAllByRole("heading", { name: "Un-imported PRs" }),
    ).toHaveLength(1);
    expect(screen.getByText("Add usage metrics")).toBeVisible();
    expect(
      screen.queryByText("Inventory improvements"),
    ).not.toBeInTheDocument();

    expect(screen.getByRole("button", { name: "Preparing…" })).toBeDisabled();
    expect(queryState.syncMutate).toHaveBeenCalledTimes(1);
  });

  it("shows confirmed conflicts on active and reviewed PRs and clears them on refresh", async () => {
    queryState.activeSyncs = [];
    queryState.unimported.mergeConflictKeys = [
      "github:acme/web:42",
      "github:acme/web:43",
    ];
    const rows = [
      pullRequest({ id: "blocked", number: 42, title: "Conflicting feature" }),
      pullRequest({
        id: "reviewed",
        number: 43,
        title: "Reviewed feature",
        signedUnits: 4,
      }),
      pullRequest({ id: "clean", number: 44, title: "Clean feature" }),
    ];
    const view = render(
      <PullRequestsContent
        initialPullRequests={rows}
        fetchedAt={Date.now()}
        initialClosedHistory={closedHistory()}
      />,
    );
    const user = userEvent.setup();
    expect(
      screen.getAllByLabelText(
        "Merge blocked: conflicts with the target branch",
      ),
    ).toHaveLength(1);
    expect(
      screen.getByRole("link", { name: /Clean feature/ }),
    ).not.toHaveTextContent("Blocked");
    await user.click(screen.getByRole("button", { name: "Reviewed, 1" }));
    expect(
      screen.getByRole("link", { name: /Reviewed feature/ }),
    ).toHaveTextContent("Conflicts");
    queryState.unimported.mergeConflictKeys = [];
    view.rerender(
      <PullRequestsContent
        initialPullRequests={rows}
        fetchedAt={Date.now()}
        initialClosedHistory={closedHistory()}
      />,
    );
    expect(
      screen.queryByLabelText(
        "Merge blocked: conflicts with the target branch",
      ),
    ).not.toBeInTheDocument();
  });

  it("refreshes the queue, discovery, and preparation status from the overview", async () => {
    render(
      <PullRequestsContent
        initialPullRequests={[]}
        fetchedAt={Date.now()}
        initialClosedHistory={closedHistory()}
      />,
    );
    await userEvent
      .setup()
      .click(screen.getByRole("button", { name: "Refresh pull requests" }));
    expect(queryState.dashboardRefetch).toHaveBeenCalledTimes(1);
    expect(queryState.unimportedRefetch).toHaveBeenCalledTimes(1);
    expect(queryState.activeSyncsRefetch).toHaveBeenCalledTimes(1);
    expect(queryState.failuresRefetch).toHaveBeenCalledTimes(1);
  });

  it("hides a cached unprepared listing once the PR appears in the reviewer's queue", () => {
    queryState.activeSyncs = [];
    const queued = pullRequest({ id: "prepared", title: "Prepared feature" });
    queryState.unimported = {
      repositoryCount: 1,
      errors: [],
      mergeConflictKeys: [],
      pullRequests: [
        {
          ...queued,
          externalId: "remote",
          repositoryId: "repo",
          sourceBranch: "feature",
          targetBranch: "main",
          title: "Stale cached listing",
        },
      ],
    };
    render(
      <PullRequestsContent
        initialPullRequests={[queued]}
        fetchedAt={Date.now()}
        initialClosedHistory={closedHistory()}
      />,
    );
    expect(screen.getByText("Prepared feature")).toBeVisible();
    expect(screen.queryByText("Stale cached listing")).not.toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Needs review, 1" }),
    ).toBeVisible();
    expect(
      screen.queryByRole("button", { name: "Add for review" }),
    ).not.toBeInTheDocument();
  });

  it("keeps the drafts switch available for un-imported pull requests", async () => {
    queryState.activeSyncs = [];
    queryState.unimported = {
      repositoryCount: 1,
      mergeConflictKeys: [],
      errors: [],
      pullRequests: [
        {
          additions: 2,
          authorAvatarUrl: null,
          authorLogin: "mira",
          deletions: 0,
          externalId: "pr-78",
          number: 78,
          provider: "github",
          repositoryId: "repository-manual",
          repositoryName: "platform",
          repositoryOwner: "acme",
          sourceBranch: "draft-metrics",
          state: "draft",
          targetBranch: "main",
          title: "Draft usage metrics",
          webUrl: "https://example.com/pull/78",
          labels: [],
        },
      ],
    };
    const user = userEvent.setup();
    render(
      <PullRequestsContent
        initialPullRequests={[]}
        fetchedAt={Date.now()}
        initialClosedHistory={closedHistory()}
      />,
    );

    expect(screen.getByText("Draft usage metrics")).toBeVisible();
    const draftsSwitch = screen.getByRole("switch", {
      name: "Show draft pull requests",
    });
    await user.click(draftsSwitch);
    expect(screen.queryByText("Draft usage metrics")).not.toBeInTheDocument();
    expect(screen.getByText("Draft pull requests are hidden")).toBeVisible();
  });

  it("keeps the un-imported retry path when the provider query fails alone", async () => {
    queryState.activeSyncs = [];
    queryState.unimportedError = {
      message: "GitHub rate limited the open pull request list.",
    };
    const user = userEvent.setup();
    render(
      <PullRequestsContent
        initialPullRequests={[]}
        fetchedAt={Date.now()}
        initialClosedHistory={closedHistory()}
      />,
    );

    expect(
      screen.getByText("Un-imported pull requests could not be loaded"),
    ).toBeVisible();
    expect(
      screen.getByText("GitHub rate limited the open pull request list."),
    ).toBeVisible();
    expect(
      screen.queryByRole("heading", { name: "Connect your first repository" }),
    ).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Retry" }));
    expect(queryState.unimportedRefetch).toHaveBeenCalled();
    await user.click(screen.getByRole("button", { name: "Un-imported, 0" }));
    expect(
      screen.getByRole("heading", { name: "Un-imported PRs" }),
    ).toBeVisible();
  });

  it("passes hydrated inbox query options from the server read time", () => {
    const fetchedAt = Date.parse("2026-08-21T12:20:00Z");

    render(
      <PullRequestsContent
        initialPullRequests={[]}
        fetchedAt={fetchedAt}
        initialClosedHistory={closedHistory()}
      />,
    );

    expect(api.review.dashboard.useQuery).toHaveBeenCalledWith(
      undefined,
      expect.objectContaining({
        enabled: true,
        initialDataUpdatedAt: fetchedAt,
        refetchOnMount: true,
        refetchOnWindowFocus: true,
      }),
    );
  });

  it("omits instructional inbox and section subtitles", () => {
    queryState.activeSyncs = [];
    render(
      <PullRequestsContent
        fetchedAt={Date.now()}
        initialClosedHistory={closedHistory()}
        initialPullRequests={[
          pullRequest({ id: "ready", title: "Inventory improvements" }),
        ]}
      />,
    );

    expect(
      screen.getByRole("heading", { name: "What needs your attention." }),
    ).toBeVisible();
    expect(
      screen.queryByText(/Continue an active review first/i),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByText(/Grouped by the next useful action/i),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByText(/Pick up where you left off/i),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByText(/Prepared changes waiting for a first pass/i),
    ).not.toBeInTheDocument();
  });

  it("removes a pull request straight away, leaving Undo as the safety net", async () => {
    queryState.activeSyncs = [];
    const user = userEvent.setup();
    render(
      <PullRequestsContent
        fetchedAt={Date.now()}
        initialClosedHistory={closedHistory()}
        initialPullRequests={[
          pullRequest({ id: "ready", title: "Inventory improvements" }),
        ]}
      />,
    );

    await user.click(
      screen.getByRole("button", {
        name: "Remove Inventory improvements from my queue",
      }),
    );

    expect(queryState.removeMutate).toHaveBeenCalledWith({
      pullRequestId: "ready",
    });
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("starts an AI review from the inbox only after confirming its token usage", async () => {
    const restore = withBrowserShowModal();
    try {
      queryState.activeSyncs = [];
      const user = userEvent.setup();
      render(
        <PullRequestsContent
          fetchedAt={Date.now()}
          initialClosedHistory={closedHistory()}
          initialPullRequests={[
            pullRequest({ id: "ready", title: "Inventory improvements" }),
          ]}
        />,
      );

      await user.click(
        screen.getByRole("button", {
          name: "Review with AI: Inventory improvements",
        }),
      );
      expect(screen.getByRole("heading", { name: "AI review" })).toBeVisible();
      expect(
        screen.getByText(/contributes to this pull request’s token usage/),
      ).toBeVisible();
      expect(queryState.startAiMutate).not.toHaveBeenCalled();
      await user.click(screen.getByRole("button", { name: "Start AI review" }));
      expect(queryState.startAiMutate).toHaveBeenCalledWith({
        pullRequestId: "ready",
        kind: "review",
      });
    } finally {
      restore();
    }
  });

  it("hides the inbox AI review action until a model is configured", () => {
    queryState.activeSyncs = [];
    queryState.aiConfiguration = {
      deepReviewAvailable: true,
      mode: "on_demand",
      ready: false,
      reviewPullRequests: false,
    };
    render(
      <PullRequestsContent
        fetchedAt={Date.now()}
        initialClosedHistory={closedHistory()}
        initialPullRequests={[
          pullRequest({ id: "ready", title: "Inventory improvements" }),
        ]}
      />,
    );
    expect(
      screen.queryByRole("button", {
        name: "Review with AI: Inventory improvements",
      }),
    ).toBeNull();
  });

  it("hides inbox AI review actions when deep review is unavailable", () => {
    queryState.activeSyncs = [];
    queryState.aiConfiguration = {
      deepReviewAvailable: false,
      mode: "on_demand",
      ready: true,
      reviewPullRequests: false,
    };
    render(
      <PullRequestsContent
        fetchedAt={Date.now()}
        initialClosedHistory={closedHistory()}
        initialPullRequests={[
          pullRequest({ id: "ready", title: "Inventory improvements" }),
        ]}
      />,
    );

    expect(
      screen.queryByRole("button", {
        name: "Review with AI: Inventory improvements",
      }),
    ).not.toBeInTheDocument();
  });

  it("filters the inbox by who opened or is assigned the pull request", async () => {
    queryState.activeSyncs = [];
    const user = userEvent.setup();
    render(
      <PullRequestsContent
        fetchedAt={Date.now()}
        initialClosedHistory={closedHistory()}
        initialPullRequests={[
          pullRequest({
            authoredByViewer: true,
            id: "mine",
            title: "My change",
          }),
          pullRequest({
            assignedToViewer: true,
            id: "review",
            number: 43,
            title: "Needs my review",
          }),
          pullRequest({
            assignedToViewer: true,
            authoredByViewer: true,
            id: "both",
            number: 44,
            title: "My assigned change",
          }),
          pullRequest({
            id: "other",
            number: 45,
            title: "Someone else's change",
          }),
        ]}
      />,
    );

    expect(screen.getByText("Someone else's change")).toBeVisible();
    await user.click(screen.getByRole("radio", { name: "Created by me" }));
    expect(screen.getByText("My change")).toBeVisible();
    expect(screen.getByText("My assigned change")).toBeVisible();
    expect(screen.queryByText("Needs my review")).not.toBeInTheDocument();
    expect(screen.queryByText("Someone else's change")).not.toBeInTheDocument();

    await user.click(screen.getByRole("radio", { name: "Both" }));
    expect(screen.getByText("My assigned change")).toBeVisible();
    expect(screen.queryByText("My change")).not.toBeInTheDocument();
    expect(dashboardFilters(localStorage).involvement).toBe("both");

    await user.click(screen.getByRole("radio", { name: "Assigned to me" }));
    expect(screen.getByText("Needs my review")).toBeVisible();
    expect(screen.queryByText("My change")).not.toBeInTheDocument();

    await user.click(screen.getByRole("radio", { name: "Anyone" }));
    expect(screen.getByText("Someone else's change")).toBeVisible();
  });

  it("counts and describes an empty view without offering to clear filters", async () => {
    queryState.activeSyncs = [];
    const user = userEvent.setup();
    render(
      <PullRequestsContent
        fetchedAt={Date.now()}
        initialClosedHistory={closedHistory()}
        initialPullRequests={[
          pullRequest({ id: "ready", title: "Inventory improvements" }),
        ]}
      />,
    );

    expect(screen.getByText("1 pull request")).toBeVisible();
    await user.click(screen.getByRole("button", { name: "In progress, 0" }));

    expect(
      screen.getByRole("heading", { name: "Nothing in progress" }),
    ).toBeVisible();
    expect(screen.getByText("0 pull requests")).toBeVisible();
    expect(
      screen.queryByRole("button", { name: "Clear filters" }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Clear inbox filters" }),
    ).not.toBeInTheDocument();

    await user.click(
      screen.getByRole("button", { name: "Back to Needs review" }),
    );
    expect(screen.getByText("Inventory improvements")).toBeVisible();
  });

  it("counts closed history without loading it until the closed view opens", async () => {
    queryState.activeSyncs = [];
    queryState.closed = Array.from({ length: 60 }, (_, index) =>
      closedPullRequest({
        id: `closed-${index}`,
        number: 1000 - index,
        title: `Archived change ${index}`,
      }),
    );
    const user = userEvent.setup();
    render(
      <PullRequestsContent
        fetchedAt={Date.now()}
        initialClosedHistory={closedHistory()}
        initialPullRequests={[
          pullRequest({ id: "open", title: "Inventory improvements" }),
        ]}
      />,
    );

    expect(
      screen.getByRole("button", { name: "Closed history, 60" }),
    ).toBeVisible();
    expect(screen.queryByText("Archived change 0")).not.toBeInTheDocument();
    expect(api.review.closedHistory.useInfiniteQuery).toHaveBeenLastCalledWith(
      expect.objectContaining({ limit: 50 }),
      expect.objectContaining({ enabled: false }),
    );

    await user.click(
      screen.getByRole("button", { name: "Closed history, 60" }),
    );

    expect(screen.getByText("Archived change 0")).toBeVisible();
    expect(screen.getByText("Archived change 49")).toBeVisible();
    expect(screen.queryByText("Archived change 50")).not.toBeInTheDocument();
    expect(screen.getByText("60 pull requests")).toBeVisible();
    expect(screen.getByText("Showing 50 of 60 pull requests")).toBeVisible();
    await user.click(screen.getByRole("button", { name: "Load more" }));
    expect(queryState.closedFetchNextPage).toHaveBeenCalled();
  });

  it("filters closed history counts on the server with the inbox filters", async () => {
    queryState.activeSyncs = [];
    queryState.closed = [
      closedPullRequest({ id: "settlement", title: "Settlement export" }),
      closedPullRequest({
        id: "cleanup",
        number: 7,
        title: "Inventory cleanup",
        authoredByViewer: true,
      }),
    ];
    const user = userEvent.setup();
    render(
      <PullRequestsContent
        fetchedAt={Date.now()}
        initialClosedHistory={closedHistory()}
        initialPullRequests={[
          pullRequest({ id: "open", title: "Inventory improvements" }),
        ]}
      />,
    );

    expect(
      screen.getByRole("button", { name: "Closed history, 2" }),
    ).toBeVisible();
    await user.click(screen.getByRole("radio", { name: "Created by me" }));
    expect(
      screen.getByRole("button", { name: "Closed history, 1" }),
    ).toBeVisible();
    await user.click(screen.getByRole("radio", { name: "Anyone" }));
    await user.type(screen.getByRole("searchbox"), "settlement");
    await waitFor(() =>
      expect(api.review.closedHistory.useQuery).toHaveBeenLastCalledWith(
        expect.objectContaining({ limit: 0, search: "settlement" }),
        expect.anything(),
      ),
    );
    expect(
      screen.getByRole("button", { name: "Closed history, 1" }),
    ).toBeVisible();
  });

  it("keeps the selected view in the address bar and follows Back", async () => {
    queryState.activeSyncs = [];
    queryState.closed = [mergedSettlement()];
    window.history.replaceState(null, "", "/pullrequests");
    const user = userEvent.setup();
    render(
      <PullRequestsContent
        fetchedAt={Date.now()}
        initialClosedHistory={closedHistory()}
        initialPullRequests={[
          pullRequest({ id: "open", title: "Inventory improvements" }),
        ]}
      />,
    );

    await user.click(screen.getByRole("button", { name: "Closed history, 1" }));
    expect(window.location.search).toBe("?view=closed");

    window.history.replaceState(null, "", "/pullrequests");
    window.dispatchEvent(new PopStateEvent("popstate"));
    expect(
      await screen.findByRole("heading", { name: "Your priority inbox" }),
    ).toBeVisible();
    expect(screen.getByText("Inventory improvements")).toBeVisible();
  });

  it("opens the view named in the address", () => {
    queryState.activeSyncs = [];
    queryState.closed = [mergedSettlement()];
    render(
      <PullRequestsContent
        fetchedAt={Date.now()}
        initialClosedHistory={closedHistory()}
        initialView="closed"
        initialPullRequests={[]}
      />,
    );

    expect(
      screen.getByRole("heading", { name: "Closed history" }),
    ).toBeVisible();
    expect(screen.getByText("Merged settlement")).toBeVisible();
  });

  it("applies the involvement filter to preparations it cannot attribute", async () => {
    const user = userEvent.setup();
    render(
      <PullRequestsContent
        fetchedAt={Date.now()}
        initialClosedHistory={closedHistory()}
        initialPullRequests={[
          pullRequest({
            authoredByViewer: true,
            id: "mine",
            title: "My change",
          }),
        ]}
      />,
    );

    expect(screen.getByText("Make synchronization visible")).toBeVisible();
    await user.click(screen.getByRole("radio", { name: "Created by me" }));

    expect(screen.getByText("My change")).toBeVisible();
    expect(
      screen.queryByText("Make synchronization visible"),
    ).not.toBeInTheDocument();
  });
});
