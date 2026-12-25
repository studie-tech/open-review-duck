// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen } from "@testing-library/react";
import type { ComponentProps } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { api } from "~/trpc/react";
import { DashboardOverview } from "./dashboard-overview";

const guidanceState = vi.hoisted(() => ({
  data: {
    administrator: true,
    hasProviderConnection: true,
    hasAiConfiguration: true,
    reviewedToday: true,
    currentStreak: 1,
    localMode: true,
  },
}));

vi.mock("~/trpc/react", () => ({
  api: {
    workspace: {
      guidance: {
        useQuery: vi.fn(() => ({ data: guidanceState.data })),
      },
    },
    review: {
      dashboard: {
        useQuery: vi.fn((_input, options) => ({ data: options.initialData })),
      },
      recentPullRequests: {
        useQuery: vi.fn((_input, options) => ({ data: options.initialData })),
      },
      activeSyncs: {
        useQuery: vi.fn(() => ({ data: [] })),
      },
    },
    repoReviews: {
      list: {
        useQuery: vi.fn((_input, options) => ({ data: options.initialData })),
      },
      runProgress: {
        useQuery: vi.fn(() => ({ data: undefined })),
      },
    },
    useUtils: vi.fn(() => ({})),
  },
}));

afterEach(() => {
  cleanup();
  guidanceState.data = {
    administrator: true,
    hasProviderConnection: true,
    hasAiConfiguration: true,
    reviewedToday: true,
    currentStreak: 1,
    localMode: true,
  };
});

describe("DashboardOverview", () => {
  it("guides attention into the next pull request and repository review", () => {
    const pullRequests: ComponentProps<
      typeof DashboardOverview
    >["initialPullRequests"] = [
      {
        id: "pull-request-1",
        number: 42,
        title: "Make review modes easier to find",
        authorLogin: "mira",
        state: "open",
        sourceBranch: "feature/review-modes",
        targetBranch: "main",
        lastSyncedAt: new Date("2026-08-21T12:00:00Z"),
        updatedAt: new Date("2026-08-21T12:00:00Z"),
        additions: 24,
        deletions: 3,
        repositoryOwner: "acme",
        repositoryName: "web",
        provider: "github",
        assignedToViewer: false,
        authoredByViewer: false,
        queueState: "active",
        queuedAt: new Date("2026-08-20T12:00:00Z"),
        changedUnits: 0,
        openFindings: { critical: 0, high: 0 },
        totalUnits: 5,
        signedUnits: 2,
        labels: [],
      },
    ];
    const monitors: ComponentProps<
      typeof DashboardOverview
    >["initialMonitors"] = [
      {
        id: "monitor-1",
        branch: "main",
        currentHeadSha: "1234567890abcdef",
        lastCheckedAt: new Date("2026-08-21T12:10:00Z"),
        lastSyncedAt: new Date("2026-08-21T12:10:00Z"),
        lastError: null,
        createdAt: new Date("2026-08-20T12:00:00Z"),
        pullRequestId: "repository-review-1",
        repositoryId: "repository-1",
        repositoryOwner: "acme",
        repositoryName: "platform",
        repositoryWebUrl: "https://example.com/acme/platform",
        provider: "github",
        snapshot: {
          id: "snapshot-1",
          version: 2,
          headSha: "1234567890abcdef",
          createdAt: new Date("2026-08-21T12:10:00Z"),
        },
        progress: { total: 12, signed: 8, unseen: 4, changed: 2 },
        coverage: { files: 10, reviewableFiles: 8, nonReviewableFiles: 2 },
        activeSync: null,
        latestCodeRun: null,
        latestComplianceRun: null,
      },
    ];

    render(
      <DashboardOverview
        initialPullRequests={pullRequests}
        initialRecentPullRequests={pullRequests}
        initialMonitors={monitors}
        fetchedAt={Date.now()}
      />,
    );

    expect(
      screen.getByRole("heading", { name: "Choose where to focus." }),
    ).toBeVisible();
    expect(screen.getByText("2 items need your attention")).toBeVisible();
    expect(
      screen.getByText("1 pull request and 1 monitored repository."),
    ).toBeVisible();
    expect(screen.getByRole("link", { name: "1 Need review" })).toHaveAttribute(
      "href",
      "/pullrequests",
    );
    expect(screen.getByRole("link", { name: "1 In progress" })).toHaveAttribute(
      "href",
      "/pullrequests?view=continue",
    );
    expect(
      screen.getByRole("link", { name: "0 Awaiting merge" }),
    ).toHaveAttribute("href", "/pullrequests?view=reviewed");
    expect(
      screen.getByRole("link", { name: /Next pull request/i }),
    ).toHaveAttribute("href", "/review/pull-request-1");
    expect(
      screen.getByRole("link", { name: /Changed since your review/i }),
    ).toHaveAttribute("href", "/repo-reviews?monitor=monitor-1");
    expect(
      screen.getByRole("link", { name: /Open pull request inbox/i }),
    ).toHaveAttribute("href", "/pullrequests");
    expect(screen.getByText("Latest updates")).toBeVisible();
    expect(screen.getByRole("main")).toHaveClass("w-full");
    expect(screen.getByRole("main").className).not.toMatch(/max-w-/);
  });

  it("passes hydrated query options from the server read time", () => {
    const fetchedAt = Date.parse("2026-08-21T12:20:00Z");

    render(
      <DashboardOverview
        initialPullRequests={[]}
        initialRecentPullRequests={[]}
        initialMonitors={[]}
        fetchedAt={fetchedAt}
      />,
    );

    for (const useQuery of [
      api.review.dashboard.useQuery,
      api.review.recentPullRequests.useQuery,
      api.repoReviews.list.useQuery,
    ]) {
      expect(useQuery).toHaveBeenCalledWith(
        undefined,
        expect.objectContaining({
          initialDataUpdatedAt: fetchedAt,
          refetchOnMount: true,
          refetchOnWindowFocus: true,
        }),
      );
    }
    expect(api.repoReviews.list.useQuery).not.toHaveBeenCalledWith(
      undefined,
      expect.objectContaining({ refetchInterval: expect.anything() }),
    );
    expect(api.repoReviews.runProgress.useQuery).toHaveBeenLastCalledWith(
      undefined,
      expect.objectContaining({ enabled: false, refetchInterval: false }),
    );
  });

  it("leads an unconnected workspace to a provider instead of calling it caught up", () => {
    guidanceState.data = {
      ...guidanceState.data,
      administrator: true,
      hasProviderConnection: false,
      hasAiConfiguration: false,
    };

    render(
      <DashboardOverview
        initialPullRequests={[]}
        initialRecentPullRequests={[]}
        initialMonitors={[]}
        fetchedAt={Date.now()}
      />,
    );

    expect(
      screen.queryByText("Your workspace is caught up"),
    ).not.toBeInTheDocument();
    expect(screen.getByText("Connect your code")).toBeVisible();
    const providerLinks = screen.getAllByRole("link", {
      name: /Connect provider/,
    });
    expect(providerLinks).toHaveLength(3);
    for (const link of providerLinks) {
      expect(link).toHaveAttribute("href", "/settings/providers");
    }
    expect(screen.queryByText("Need review")).not.toBeInTheDocument();
    expect(screen.queryByText("Monitored")).not.toBeInTheDocument();
  });

  it("offers local AI setup once there is no review work waiting", () => {
    guidanceState.data = { ...guidanceState.data, hasAiConfiguration: false };

    render(
      <DashboardOverview
        initialPullRequests={[]}
        initialRecentPullRequests={[]}
        initialMonitors={[]}
        fetchedAt={Date.now()}
      />,
    );

    expect(screen.getByText("Configure AI assistance")).toBeVisible();
    expect(screen.getByRole("link", { name: /Set up AI/ })).toHaveAttribute(
      "href",
      "/settings/ai",
    );
    expect(
      screen.getByRole("link", { name: /Open pull request inbox/ }),
    ).toHaveAttribute("href", "/pullrequests");
  });

  it("reports a configured, empty workspace as caught up", () => {
    render(
      <DashboardOverview
        initialPullRequests={[]}
        initialRecentPullRequests={[]}
        initialMonitors={[]}
        fetchedAt={Date.now()}
      />,
    );

    expect(screen.getByText("Your workspace is caught up")).toBeVisible();
  });

  it("reads finished pull requests from recent activity, not the queue", () => {
    render(
      <DashboardOverview
        initialPullRequests={[]}
        initialRecentPullRequests={[
          {
            id: "merged-1",
            number: 7,
            title: "Ship the settlement export",
            repositoryOwner: "acme",
            repositoryName: "billing",
            updatedAt: new Date("2026-08-21T12:00:00Z"),
          },
        ]}
        initialMonitors={[]}
        fetchedAt={Date.now()}
      />,
    );

    expect(screen.getByText("Pull requests caught up")).toBeVisible();
    expect(
      screen.getByRole("link", { name: /Ship the settlement export/ }),
    ).toHaveAttribute("href", "/review/merged-1");
    expect(screen.queryByText("No activity yet")).not.toBeInTheDocument();
  });
});
