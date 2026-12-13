// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
import { act, cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ComponentProps } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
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
  aiReady: true,
  rules: [] as Rule[],
  listeners: new Set<() => void>(),
  invalidate: vi.fn(),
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
  toast: { error: vi.fn(), success: vi.fn() },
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
  /** Reports an empty list for the reads the rules section does not use. */
  const emptyQuery = () => ({ data: [], isLoading: false });
  return {
    api: {
      useUtils: () => ({
        repoReviews: {
          list: { invalidate: vi.fn(), setData: vi.fn() },
          history: { invalidate: vi.fn(), setData: vi.fn() },
          findings: { invalidate: vi.fn() },
          rules: { invalidate: ruleCache.invalidate, setData: setRules },
        },
      }),
      ai: {
        configuration: {
          useQuery: () => ({
            data: { mode: ruleCache.aiMode, ready: ruleCache.aiReady },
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
        history: { useQuery: emptyQuery },
        findings: {
          useQuery: () => ({ data: undefined, error: null, isLoading: false }),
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
    const user = renderCockpit({ initialSection: "findings" });

    expect(
      screen.getByRole("heading", { name: "No findings yet" }),
    ).toBeVisible();
    await user.click(screen.getByRole("button", { name: "Run code audit" }));
    expect(ruleCache.startRunMutate).toHaveBeenCalledWith({
      monitorId: "monitor-1",
      purpose: "code",
    });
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
