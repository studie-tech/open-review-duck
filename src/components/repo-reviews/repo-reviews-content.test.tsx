// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
import { act, cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ComponentProps } from "react";
import { toast } from "sonner";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { CommandCenterItem } from "~/components/command-center";
import { PageCommandCenterProvider } from "~/components/page-command-center";
import { RepoReviewsContent } from "./repo-reviews-content";

type Rule = {
  id: string;
  monitorId: string;
  title: string;
  instruction: string;
  pathGlob: string;
  scope: string;
  severity: string;
  enabled: boolean;
  version: number;
};

type UpdateInput = {
  monitorId: string;
  ruleId: string;
  enabled?: boolean;
  title?: string;
};

const syncMutation = vi.hoisted(() => ({ mutate: vi.fn() }));

const ruleCache = vi.hoisted(() => ({
  aiMode: "on_demand" as "off" | "on_demand" | "automatic",
  branches: undefined as
    | Array<{ name: string; isDefault: boolean }>
    | undefined,
  removeMutate: vi.fn(),
  startRunMutate: vi.fn(),
  cancelMutate: vi.fn(),
  cancelResult: undefined as undefined | { status: string },
  history: [] as unknown[],
  findings: undefined as unknown,
  estimate: undefined as unknown,
  planUsage: null as unknown,
  aiReady: true,
  rules: [] as Rule[],
  listeners: new Set<() => void>(),
  invalidate: vi.fn(),
  invalidateEstimate: vi.fn(),
  updateOptions: undefined as
    | {
        onMutate?: (input: UpdateInput) => void;
        onSuccess?: (result: unknown, input: UpdateInput) => void;
      }
    | undefined,
}));

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), prefetch: vi.fn() }),
}));

vi.mock("sonner", () => ({
  toast: { error: vi.fn(), success: vi.fn(), info: vi.fn() },
}));

vi.mock("~/trpc/react", async () => {
  const { useSyncExternalStore } = await import("react");
  /** Subscribes a component to the fake rules cache. */
  const useRules = () =>
    useSyncExternalStore(
      (listener) => {
        ruleCache.listeners.add(listener);
        return () => {
          ruleCache.listeners.delete(listener);
        };
      },
      () => ruleCache.rules,
      () => ruleCache.rules,
    );
  /** Replays the tRPC cache writer the component uses for optimistic edits. */
  const setRules = (
    _input: { monitorId: string },
    updater: (current: Rule[]) => Rule[] | undefined,
  ) => {
    ruleCache.rules = updater(ruleCache.rules) ?? ruleCache.rules;
    for (const listener of ruleCache.listeners) listener();
  };
  /** Stands in for a mutation that never resolves on its own. */
  const idleMutation = () => ({
    isPending: false,
    mutate: vi.fn(),
    variables: undefined,
  });
  return {
    api: {
      useUtils: () => ({
        repoReviews: {
          list: { invalidate: vi.fn(), setData: vi.fn() },
          history: { invalidate: vi.fn(), setData: vi.fn() },
          findings: { invalidate: vi.fn() },
          rules: { invalidate: ruleCache.invalidate, setData: setRules },
          runEstimate: { invalidate: ruleCache.invalidateEstimate },
        },
        ai: { planUsage: { invalidate: vi.fn() } },
      }),
      ai: {
        configuration: {
          useQuery: () => ({
            data: { mode: ruleCache.aiMode, ready: ruleCache.aiReady },
          }),
        },
        planUsage: { useQuery: () => ({ data: ruleCache.planUsage }) },
        cancel: {
          useMutation: (options?: {
            onSuccess?: (result: { status: string }) => unknown;
          }) => ({
            isPending: false,
            mutate: (input: unknown) => {
              ruleCache.cancelMutate(input);
              if (ruleCache.cancelResult) {
                void options?.onSuccess?.(ruleCache.cancelResult);
              }
            },
          }),
        },
      },
      provider: {
        listImportedRepositories: {
          useQuery: (
            _input: undefined,
            options: { initialData: unknown[] },
          ) => ({ data: options.initialData }),
        },
      },
      repoReviews: {
        list: {
          useQuery: (
            _input: undefined,
            options: { initialData: unknown[] },
          ) => ({ data: options.initialData }),
        },
        runProgress: { useQuery: () => ({ data: undefined }) },
        history: {
          useQuery: () => ({ data: ruleCache.history, isLoading: false }),
        },
        findings: {
          useQuery: () => ({
            data: ruleCache.findings,
            error: null,
            isLoading: false,
          }),
        },
        runEstimate: {
          useQuery: () => ({
            data: ruleCache.estimate,
            error: null,
            isLoading: ruleCache.estimate === undefined,
          }),
        },
        listBranches: {
          useQuery: () => ({
            data: ruleCache.branches,
            error: null,
            isError: false,
            isLoading: ruleCache.branches === undefined,
          }),
        },
        rules: { useQuery: () => ({ data: useRules(), isLoading: false }) },
        sync: {
          useMutation: () => ({
            ...idleMutation(),
            mutate: syncMutation.mutate,
          }),
        },
        remove: {
          useMutation: () => ({
            isPending: false,
            mutate: ruleCache.removeMutate,
          }),
        },
        add: { useMutation: idleMutation },
        startRun: {
          useMutation: () => ({
            isPending: false,
            mutate: ruleCache.startRunMutate,
            variables: undefined,
          }),
        },
        addRule: { useMutation: idleMutation },
        archiveRule: { useMutation: idleMutation },
        deleteReport: { useMutation: idleMutation },
        updateRule: {
          useMutation: (
            options: NonNullable<typeof ruleCache.updateOptions>,
          ) => {
            ruleCache.updateOptions = options;
            return {
              isPending: false,
              mutate: (input: UpdateInput) => options.onMutate?.(input),
            };
          },
        },
      },
    },
  };
});

/** Builds one compliance rule for the fake cache. */
function buildRule(overrides: Partial<Rule> & { id: string }): Rule {
  return {
    monitorId: "monitor-1",
    title: "Utilities below routers",
    instruction: "Keep helpers out of routers.",
    pathGlob: "**/*",
    scope: "file",
    severity: "medium",
    enabled: true,
    version: 1,
    ...overrides,
  };
}

const monitor = {
  id: "monitor-1",
  branch: "main",
  currentHeadSha: "abc1234def",
  lastCheckedAt: new Date("2026-08-30T10:00:00Z"),
  lastSyncedAt: new Date("2026-08-30T10:00:00Z"),
  lastError: null,
  createdAt: new Date("2026-08-01T10:00:00Z"),
  pullRequestId: "pull-request-1",
  repositoryId: "repository-1",
  repositoryOwner: "reviewduck",
  repositoryName: "app",
  repositoryWebUrl: "https://example.test/reviewduck/app",
  provider: "github",
  snapshot: {
    id: "snapshot-1",
    version: 1,
    headSha: "abc1234def",
    createdAt: new Date("2026-08-30T10:00:00Z"),
  },
  progress: { total: 2, signed: 1, unseen: 1, changed: 0 },
  coverage: { files: 3, reviewableFiles: 2, nonReviewableFiles: 1 },
  activeSync: null,
  latestCodeRun: null,
  latestComplianceRun: null,
};

type ContentProps = ComponentProps<typeof RepoReviewsContent>;

/** Renders the cockpit with the rules section open. */
async function renderRulesSection() {
  const user = userEvent.setup();
  render(
    <RepoReviewsContent
      initialMonitors={[monitor] as unknown as ContentProps["initialMonitors"]}
      initialRepositories={[] as ContentProps["initialRepositories"]}
      fetchedAt={Date.now()}
    />,
  );
  const sections = screen.getByRole("navigation", {
    name: "Repository review sections",
  });
  await user.click(within(sections).getByRole("button", { name: /rules/i }));
  return user;
}

/** Renders the cockpit for the fixture monitor. */
function renderCockpit(props: Partial<ContentProps> = {}) {
  const user = userEvent.setup();
  render(
    <RepoReviewsContent
      initialMonitors={[monitor] as unknown as ContentProps["initialMonitors"]}
      initialRepositories={[] as ContentProps["initialRepositories"]}
      fetchedAt={Date.now()}
      {...props}
    />,
  );
  return user;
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
  window.history.replaceState(null, "", "/");
  ruleCache.aiMode = "on_demand";
  ruleCache.branches = undefined;
  ruleCache.removeMutate.mockReset();
  ruleCache.startRunMutate.mockReset();
  ruleCache.cancelMutate.mockReset();
  ruleCache.cancelResult = undefined;
  vi.mocked(toast.success).mockClear();
  vi.mocked(toast.info).mockClear();
  ruleCache.history = [];
  ruleCache.findings = undefined;
  ruleCache.estimate = undefined;
  ruleCache.planUsage = null;
  ruleCache.aiReady = true;
  ruleCache.rules = [];
  ruleCache.listeners.clear();
  ruleCache.updateOptions = undefined;
  ruleCache.invalidate.mockReset();
});

describe("repository revision labels", () => {
  it("shortens a loaded snapshot revision", () => {
    render(
      <RepoReviewsContent
        initialMonitors={
          [monitor] as unknown as ContentProps["initialMonitors"]
        }
        initialRepositories={[] as ContentProps["initialRepositories"]}
        fetchedAt={Date.now()}
      />,
    );

    expect(screen.getByText("abc1234")).toBeVisible();
  });

  it("shows the existing waiting label before a snapshot is available", () => {
    render(
      <RepoReviewsContent
        initialMonitors={
          [
            { ...monitor, snapshot: null },
          ] as unknown as ContentProps["initialMonitors"]
        }
        initialRepositories={[] as ContentProps["initialRepositories"]}
        fetchedAt={Date.now()}
      />,
    );

    expect(screen.getByText("Waiting")).toBeVisible();
  });
});

describe("failed synchronization", () => {
  it("shows why a stopped sync failed and retries it in place", async () => {
    const message =
      "Repository synchronization stopped before it finished. Check again to retry.";
    render(
      <RepoReviewsContent
        initialMonitors={
          [
            { ...monitor, snapshot: null, lastError: message },
          ] as unknown as ContentProps["initialMonitors"]
        }
        initialRepositories={[] as ContentProps["initialRepositories"]}
        fetchedAt={Date.now()}
      />,
    );

    const alert = screen.getByRole("alert");
    expect(within(alert).getByText(message)).toBeVisible();
    expect(screen.getByText("No snapshot")).toBeVisible();
    expect(screen.getByRole("button", { name: /^Check now/ })).toBeVisible();
    expect(screen.queryByText("Checking…")).not.toBeInTheDocument();

    await userEvent
      .setup()
      .click(within(alert).getByRole("button", { name: "Check again" }));
    expect(syncMutation.mutate).toHaveBeenCalledWith({
      monitorId: monitor.id,
    });
  });
});

describe("AI-backed repository runs", () => {
  it("points to AI settings instead of a code audit that would be refused", () => {
    ruleCache.aiReady = false;
    renderCockpit();

    expect(
      screen.getAllByRole("link", { name: /Set up AI/ })[0],
    ).toHaveAttribute("href", "/settings/ai");
    expect(
      screen.queryByRole("button", { name: /Run code audit/i }),
    ).not.toBeInTheDocument();
  });
});

describe("compliance rules", () => {
  it("flips the toggle label before the mutation settles", async () => {
    ruleCache.rules = [buildRule({ id: "rule-1" })];
    const user = await renderRulesSection();

    await user.click(screen.getByRole("button", { name: "Pause rule" }));

    expect(
      screen.getByRole("button", { name: "Enable rule" }),
    ).toBeInTheDocument();
    expect(screen.getByText("paused")).toBeInTheDocument();
  });

  it("keeps the open editor when another rule is toggled", async () => {
    ruleCache.rules = [
      buildRule({ id: "rule-1", title: "Utilities below routers" }),
      buildRule({ id: "rule-2", title: "No secrets in fixtures" }),
    ];
    const user = await renderRulesSection();

    const editors = screen.getAllByRole("button", { name: "Edit" });
    await user.click(editors[0] as HTMLElement);
    const toggles = screen.getAllByRole("button", { name: "Pause rule" });
    await user.click(toggles[1] as HTMLElement);
    act(() =>
      ruleCache.updateOptions?.onSuccess?.(undefined, {
        monitorId: "monitor-1",
        ruleId: "rule-2",
      }),
    );

    expect(screen.getByLabelText("Rule name")).toHaveValue(
      "Utilities below routers",
    );
    expect(ruleCache.invalidate).toHaveBeenCalledWith({
      monitorId: "monitor-1",
    });
    // A changed rule changes what a compliance check would review.
    expect(ruleCache.invalidateEstimate).toHaveBeenCalled();
  });
});

describe("cockpit address", () => {
  it("opens the section named in the address", () => {
    renderCockpit({ initialSection: "history" });

    expect(
      screen.getByRole("button", { name: /history/i, current: "page" }),
    ).toBeVisible();
    expect(
      screen.getByRole("heading", { name: "No review runs yet" }),
    ).toBeVisible();
  });

  it("records the open section and follows Back", async () => {
    window.history.replaceState(null, "", "/repo-reviews?monitor=monitor-1");
    const user = renderCockpit({ initialMonitorId: "monitor-1" });
    const sections = screen.getByRole("navigation", {
      name: "Repository review sections",
    });

    await user.click(
      within(sections).getByRole("button", { name: /findings/i }),
    );
    expect(window.location.search).toBe("?monitor=monitor-1&section=findings");

    window.history.replaceState(null, "", "/repo-reviews?monitor=monitor-1");
    act(() => {
      window.dispatchEvent(new PopStateEvent("popstate"));
    });
    expect(
      within(sections).getByRole("button", { name: /overview/i }),
    ).toHaveAttribute("aria-current", "page");
  });
});

describe("removing a monitor", () => {
  it("asks in the app before deleting the branch's review data", async () => {
    const restore = withBrowserShowModal();
    try {
      const user = renderCockpit();

      await user.click(
        screen.getByRole("button", { name: "Remove repository monitor" }),
      );
      expect(
        screen.getByRole("heading", {
          name: "Stop monitoring reviewduck/app · main?",
        }),
      ).toBeVisible();
      await user.keyboard("{Escape}");
      expect(ruleCache.removeMutate).not.toHaveBeenCalled();
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument();

      await user.click(
        screen.getByRole("button", { name: "Remove repository monitor" }),
      );
      await user.click(screen.getByRole("button", { name: /Stop monitoring/ }));
      expect(ruleCache.removeMutate).toHaveBeenCalledWith({
        monitorId: "monitor-1",
      });
    } finally {
      restore();
    }
  });
});

describe("AI-backed runs", () => {
  it("offers the first run from an empty Findings section", async () => {
    ruleCache.estimate = estimate();
    const restore = withBrowserShowModal();
    try {
      const user = renderCockpit({ initialSection: "findings" });

      expect(
        screen.getByRole("heading", { name: "No findings yet" }),
      ).toBeVisible();
      await user.click(screen.getByRole("button", { name: "Run code audit" }));
      expect(ruleCache.startRunMutate).not.toHaveBeenCalled();
      await user.click(screen.getByRole("button", { name: /Start audit/ }));
      expect(ruleCache.startRunMutate).toHaveBeenCalledWith({
        monitorId: "monitor-1",
        purpose: "code",
      });
    } finally {
      restore();
    }
  });

  it("disables audits and points to Settings while AI assistance is off", () => {
    ruleCache.aiMode = "off";
    ruleCache.rules = [buildRule({ id: "rule-1" })];
    renderCockpit();

    expect(
      screen.getByRole("button", { name: /Run code audit/ }),
    ).toBeDisabled();
    expect(screen.getByRole("button", { name: /Check rules/ })).toBeDisabled();
    expect(
      screen.getByRole("link", { name: /Turn on AI in Settings/ }),
    ).toHaveAttribute("href", "/settings/ai");
  });

  it("explains instead of offering runs on empty sections while AI is off", () => {
    ruleCache.aiMode = "off";
    renderCockpit({ initialSection: "history" });

    expect(
      screen.queryByRole("button", { name: /Run code audit/ }),
    ).not.toBeInTheDocument();
    expect(
      screen.getByRole("link", { name: /Turn on AI in Settings/ }),
    ).toBeVisible();
  });
});

describe("adding a repository", () => {
  const repository = {
    id: "repository-1",
    owner: "reviewduck",
    name: "app",
    provider: "github",
  };

  /** Opens the add dialog with the fixture repository selected. */
  async function openAddDialog() {
    const restore = withBrowserShowModal();
    const user = renderCockpit({
      initialRepositories: [
        repository,
      ] as unknown as ContentProps["initialRepositories"],
    });
    await user.click(screen.getByRole("button", { name: /Add repository/ }));
    return restore;
  }

  it("says nothing about monitored branches while branches load", async () => {
    const restore = await openAddDialog();
    try {
      expect(screen.queryByText(/already monitored\./)).not.toBeInTheDocument();
    } finally {
      restore();
    }
  });

  it("only says every branch is monitored when that is true", async () => {
    ruleCache.branches = [
      { name: "main", isDefault: true },
      { name: "release", isDefault: false },
    ];
    const restore = await openAddDialog();
    try {
      expect(screen.queryByText(/already monitored\./)).not.toBeInTheDocument();
      cleanup();

      ruleCache.branches = [{ name: "main", isDefault: true }];
      await openAddDialog();
      expect(
        screen.getByText(
          "Every branch in this repository is already monitored.",
        ),
      ).toBeInTheDocument();
    } finally {
      restore();
    }
  });

  it("preselects the default branch when it is not monitored yet", async () => {
    ruleCache.branches = [
      { name: "feature", isDefault: false },
      { name: "develop", isDefault: true },
    ];
    const restore = await openAddDialog();
    try {
      expect(screen.getByRole("combobox", { name: "Branch" })).toHaveValue(
        "develop",
      );
    } finally {
      restore();
    }
  });
});

/** Builds a launch estimate shaped like `repoReviews.runEstimate`. */
function estimate(overrides: Record<string, unknown> = {}) {
  return {
    files: {
      selected: 970,
      waived: 120,
      sourceBytes: 12_600_000,
      survey: true,
    },
    tokens: {
      low: 21_000_000,
      expected: 30_000_000,
      high: 42_000_000,
      basis: "history",
      sampleCount: 214,
      perFileTokens: 20_000,
      tokensPerByte: 0.8,
    },
    duration: {
      expectedSeconds: 2_700,
      perFileSeconds: 45,
      slots: 16,
      limitSeconds: 1_800,
      filesWithinLimit: 640,
      tokensWithinLimit: 22_000_000,
    },
    allowance: {
      remainingTokens: 100_000_000,
      expectedShare: 0.3,
      exceeds: false,
    },
    planUsage: {
      usedTokens: 100_000_000,
      runningTokens: 0,
      limitTokens: 200_000_000,
      remainingTokens: 100_000_000,
      resetsAt: new Date("2027-01-01T00:00:00Z"),
    },
    waivedByReason: [
      { reason: "unsupported_extension", count: 100 },
      { reason: "binary", count: 20 },
    ],
    ruleCount: 0,
    ...overrides,
  };
}

/** Builds one history row shaped like `repoReviews.history`. */
function historyRun(overrides: Record<string, unknown> = {}) {
  return {
    id: "6d1f8c8e-4c1a-4c39-9a0e-0f6f2b5d1a11",
    status: "running",
    progress: 6,
    reviewPurpose: "code",
    ruleConfigDigest: null,
    createdAt: new Date("2026-12-15T10:00:00Z"),
    completedAt: null,
    error: null,
    tokensUsed: 7_300_000,
    filesReviewed: 59,
    filesPlanned: 970,
    stopPending: false,
    ...overrides,
  };
}

/** Builds a findings payload shaped like `repoReviews.findings`. */
function findingsPayload(overrides: Record<string, unknown> = {}) {
  return {
    jobId: "6d1f8c8e-4c1a-4c39-9a0e-0f6f2b5d1a11",
    status: "cancelled",
    coverage: {
      total: 1_090,
      completed: 59,
      reused: 0,
      waived: 120,
      failed: 2,
      notReviewed: 909,
    },
    items: [],
    findings: [
      {
        id: "finding-1",
        severity: "high",
        category: "bug",
        path: "src/server/ai/service.ts",
        startLine: 12,
        title: "Settlement double counts a cancelled run",
        body: "The parent is settled twice.",
        existingCode: "",
      },
    ],
    publishedFindingIds: [],
    ...overrides,
  };
}

describe("launching a repository run", () => {
  it("shows what the run will review, cost and take before it starts", async () => {
    ruleCache.estimate = estimate();
    const restore = withBrowserShowModal();
    try {
      const user = renderCockpit();
      await user.click(screen.getByRole("button", { name: /Run code audit/ }));

      const dialog = screen.getByRole("dialog", {
        name: "Start a code audit?",
      });
      expect(within(dialog).getByText("970")).toBeVisible();
      expect(within(dialog).getByText("120 waived")).toBeVisible();
      expect(within(dialog).getByText("21–42m")).toBeVisible();
      expect(within(dialog).getByText("45 min")).toBeVisible();
      expect(
        within(dialog).getByText(/30% of the 100m tokens you have left/),
      ).toBeVisible();
      expect(
        within(dialog).getByText(/roughly 640 of 970 files fit/),
      ).toBeVisible();
      expect(
        within(dialog).getByText(/Estimated from 214 files this workspace/),
      ).toBeVisible();

      await user.keyboard("{Escape}");
      expect(ruleCache.startRunMutate).not.toHaveBeenCalled();
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    } finally {
      restore();
    }
  });

  it("warns when every file fits but the survey after them may not", async () => {
    ruleCache.estimate = estimate({
      duration: {
        expectedSeconds: 150,
        perFileSeconds: 30,
        slots: 4,
        limitSeconds: 60,
        filesWithinLimit: 970,
        tokensWithinLimit: 30_000_000,
      },
    });
    const restore = withBrowserShowModal();
    try {
      const user = renderCockpit();
      await user.click(screen.getByRole("button", { name: /Run code audit/ }));

      const dialog = screen.getByRole("dialog", {
        name: "Start a code audit?",
      });
      expect(
        within(dialog).getByText(
          /Every file should fit, but the cross-file survey that follows them may not finish/,
        ),
      ).toBeVisible();
      expect(within(dialog).queryByText(/files fit \(≈/)).toBeNull();
    } finally {
      restore();
    }
  });

  it("says plainly when the run would exceed the allowance left", async () => {
    ruleCache.estimate = estimate({
      allowance: {
        remainingTokens: 12_600_000,
        expectedShare: 2.4,
        exceeds: true,
      },
    });
    const restore = withBrowserShowModal();
    try {
      const user = renderCockpit();
      await user.click(screen.getByRole("button", { name: /Run code audit/ }));

      expect(screen.getByRole("alert")).toHaveTextContent(
        "This likely needs more than the 12.6m tokens you have left this month",
      );
      expect(screen.getByRole("button", { name: /Start audit/ })).toBeEnabled();
    } finally {
      restore();
    }
  });

  it("refuses to start once the allowance is used up", async () => {
    ruleCache.estimate = estimate({
      allowance: { remainingTokens: 0, expectedShare: null, exceeds: true },
    });
    const restore = withBrowserShowModal();
    try {
      const user = renderCockpit();
      await user.click(screen.getByRole("button", { name: /Run code audit/ }));
      expect(screen.getByRole("alert")).toHaveTextContent(
        "Your monthly allowance is used up",
      );
      expect(
        screen.getByRole("button", { name: /Start audit/ }),
      ).toBeDisabled();
    } finally {
      restore();
    }
  });

  it("asks first when the run is started from the command center or R", () => {
    ruleCache.estimate = estimate();
    const restore = withBrowserShowModal();
    let registered: CommandCenterItem[] = [];
    try {
      render(
        <PageCommandCenterProvider
          register={(commands) => {
            registered = [...registered, ...commands];
            return () => undefined;
          }}
        >
          <RepoReviewsContent
            initialMonitors={
              [monitor] as unknown as ContentProps["initialMonitors"]
            }
            initialRepositories={[] as ContentProps["initialRepositories"]}
            fetchedAt={Date.now()}
          />
        </PageCommandCenterProvider>,
      );
      const command = registered.find(
        ({ id }) => id === "cockpit-run-code-audit",
      );
      expect(command?.shortcut).toEqual([{ key: "r" }]);
      act(() => command?.onSelect());
      expect(
        screen.getByRole("heading", { name: "Start a code audit?" }),
      ).toBeVisible();
      expect(ruleCache.startRunMutate).not.toHaveBeenCalled();
    } finally {
      restore();
    }
  });

  it("runs the enabled rules from the Rules section", async () => {
    ruleCache.rules = [buildRule({ id: "rule-1" })];
    ruleCache.estimate = estimate({ ruleCount: 1 });
    const restore = withBrowserShowModal();
    try {
      const user = await renderRulesSection();
      await user.click(screen.getByRole("button", { name: /Check 1 rule/ }));
      const dialog = screen.getByRole("dialog", {
        name: "Start a compliance check?",
      });
      expect(
        within(dialog).getByText(/Checks 1 enabled rule against/),
      ).toBeVisible();
      await user.click(
        within(dialog).getByRole("button", { name: /Start check/ }),
      );
      expect(ruleCache.startRunMutate).toHaveBeenCalledWith({
        monitorId: "monitor-1",
        purpose: "compliance",
      });
    } finally {
      restore();
    }
  });

  it("disables the Rules section's check while no rule is enabled", async () => {
    ruleCache.rules = [buildRule({ id: "rule-1", enabled: false })];
    await renderRulesSection();
    expect(
      screen.getByRole("button", { name: /Check 0 rules/ }),
    ).toBeDisabled();
  });
});

describe("a running repository run", () => {
  const running = {
    ...monitor,
    latestCodeRun: {
      id: "6d1f8c8e-4c1a-4c39-9a0e-0f6f2b5d1a11",
      pullRequestId: "pull-request-1",
      status: "running",
      progress: 6,
      reviewPurpose: "code",
      createdAt: new Date("2026-12-15T10:00:00Z"),
      completedAt: null,
    },
  };

  /** Renders the cockpit with the running fixture run. */
  function renderRunning(section: ContentProps["initialSection"]) {
    const user = userEvent.setup();
    render(
      <RepoReviewsContent
        initialMonitors={
          [running] as unknown as ContentProps["initialMonitors"]
        }
        initialRepositories={[] as ContentProps["initialRepositories"]}
        initialSection={section}
        fetchedAt={Date.now()}
      />,
    );
    return user;
  }

  it("shows tokens spent so far and stops the run after confirming", async () => {
    ruleCache.history = [historyRun()];
    ruleCache.planUsage = { usedTokens: 7_300_000, runningTokens: 7_300_000 };
    ruleCache.findings = findingsPayload({
      status: "running",
      coverage: {
        total: 1_090,
        completed: 59,
        reused: 0,
        waived: 120,
        failed: 0,
        notReviewed: 911,
      },
    });
    const restore = withBrowserShowModal();
    try {
      const user = renderRunning("findings");
      const progress = screen.getByRole("status", { name: "Run progress" });
      expect(progress).toHaveTextContent(
        "59 of 970 files reviewed · 7.3m tokens used so far",
      );

      await user.click(within(progress).getByRole("button", { name: /Stop/ }));
      const dialog = screen.getByRole("dialog", {
        name: "Stop this code audit?",
      });
      expect(dialog).toHaveTextContent(
        "So far it has reviewed 59 of 970 files and used 7.3m tokens.",
      );
      expect(dialog).toHaveTextContent(
        "Findings from the files it already reviewed stay in this report, and files it has not reached are recorded as not reviewed. The tokens already used still count toward your monthly allowance.",
      );
      await user.click(
        within(dialog).getByRole("button", { name: /Stop audit/ }),
      );
      expect(ruleCache.cancelMutate).toHaveBeenCalledWith({
        jobId: "6d1f8c8e-4c1a-4c39-9a0e-0f6f2b5d1a11",
      });
    } finally {
      restore();
    }
  });

  it("says so when the run finished before the stop reached it", async () => {
    ruleCache.history = [historyRun()];
    ruleCache.cancelResult = { status: "completed" };
    const restore = withBrowserShowModal();
    try {
      const user = renderRunning("findings");
      const progress = screen.getByRole("status", { name: "Run progress" });
      await user.click(within(progress).getByRole("button", { name: /Stop/ }));
      await user.click(screen.getByRole("button", { name: /Stop audit/ }));

      expect(toast.info).toHaveBeenCalledWith(
        "Code audit had already finished",
        expect.objectContaining({
          description:
            "It completed before it could be stopped; its report is unchanged.",
        }),
      );
      expect(toast.success).not.toHaveBeenCalled();
    } finally {
      restore();
    }
  });

  it("offers progress and Stop on the Overview card", async () => {
    ruleCache.history = [historyRun()];
    const restore = withBrowserShowModal();
    try {
      const user = renderRunning("overview");
      expect(
        screen.getByRole("button", { name: /View progress/ }),
      ).toBeVisible();
      await user.click(screen.getByRole("button", { name: "Stop code audit" }));
      expect(
        screen.getByRole("heading", { name: "Stop this code audit?" }),
      ).toBeVisible();
    } finally {
      restore();
    }
  });

  it("offers Stop on a running History row", async () => {
    ruleCache.history = [historyRun()];
    const restore = withBrowserShowModal();
    try {
      const user = renderRunning("history");
      expect(
        screen.getByText(/59 of 970 files · 7.3m tokens so far/),
      ).toBeVisible();
      await user.click(screen.getByRole("button", { name: "Stop code audit" }));
      expect(
        screen.getByRole("heading", { name: "Stop this code audit?" }),
      ).toBeVisible();
    } finally {
      restore();
    }
  });
});

describe("a stopped repository run", () => {
  it("keeps offering to finish a stop that did not complete", async () => {
    ruleCache.history = [
      historyRun({ status: "cancelled", stopPending: true }),
    ];
    ruleCache.findings = findingsPayload();
    const restore = withBrowserShowModal();
    try {
      const user = renderCockpit({ initialSection: "findings" });
      expect(screen.getByRole("alert")).toHaveTextContent(
        "The stop did not finish.",
      );
      await user.click(screen.getByRole("button", { name: /Finish stopping/ }));
      const dialog = screen.getByRole("dialog", {
        name: "Finish stopping this code audit?",
      });
      await user.click(within(dialog).getByRole("button", { name: /Stop/ }));
      expect(ruleCache.cancelMutate).toHaveBeenCalledWith({
        jobId: "6d1f8c8e-4c1a-4c39-9a0e-0f6f2b5d1a11",
      });
    } finally {
      restore();
    }
  });

  it("offers finishing a pending stop from its History row", () => {
    ruleCache.history = [
      historyRun({ status: "cancelled", stopPending: true }),
      historyRun({
        id: "2c3c6a0e-8f7b-4a8e-9b7e-3d0c4c1f0a22",
        status: "cancelled",
        stopPending: false,
      }),
    ];
    renderCockpit({ initialSection: "history" });
    expect(
      screen.getAllByRole("button", { name: "Finish stopping code audit" }),
    ).toHaveLength(1);
  });

  it("keeps its findings and separates unreached files from failures", () => {
    ruleCache.history = [historyRun({ status: "cancelled", progress: 6 })];
    ruleCache.findings = findingsPayload();
    renderCockpit({ initialSection: "findings" });

    expect(
      screen.getByText("Settlement double counts a cancelled run"),
    ).toBeVisible();
    expect(
      screen.getByText(/was stopped after reviewing 59 files/),
    ).toBeVisible();
    const notReviewed = screen.getByText("Not reviewed").parentElement;
    expect(notReviewed).toHaveTextContent("909");
    expect(notReviewed).toHaveTextContent("Run stopped before these");
    const failed = screen.getByText("Failed").parentElement;
    expect(failed).toHaveTextContent("2");
    expect(
      screen.queryByRole("button", { name: /^Stop/ }),
    ).not.toBeInTheDocument();
    expect(
      screen.getByRole("combobox", { name: "Review run" }),
    ).toHaveTextContent("Code audit · stopped");
  });
});
