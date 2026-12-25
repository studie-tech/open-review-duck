// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AppShell } from "./app-shell";

const shellState = vi.hoisted(() => ({
  pathname: "/dashboard",
  reconcileIntake: vi.fn(),
  reconcileRepositories: vi.fn(),
  navigate: vi.fn(),
  jumpTargets: {
    monitors: [
      { id: "monitor-hub", owner: "DSAIE", name: "hub-app", branch: "main" },
    ],
    pullRequests: [
      {
        id: "pr-2910",
        number: 2910,
        title: "Explain private spars on the battle log",
        state: "open",
        owner: "studie-tech",
        name: "TheNinjaRPG",
      },
      {
        id: "pr-17",
        number: 17,
        title: "Add hub status page",
        state: "draft",
        owner: "DSAIE",
        name: "hub-app",
      },
    ],
  },
}));

vi.mock("next/navigation", () => ({
  usePathname: () => shellState.pathname,
}));

vi.mock("@clerk/nextjs", () => ({ UserButton: () => null }));

vi.mock("~/components/theme-toggle", () => ({ ThemeToggle: () => null }));

vi.mock("~/components/navigation-progress", () => ({
  usePendingNavigation: () => ({ navigate: shellState.navigate }),
}));

vi.mock("~/trpc/react", () => {
  const invalidate = { invalidate: vi.fn() };
  return {
    api: {
      useUtils: () => ({
        review: { activeSyncs: invalidate, dashboard: invalidate },
        provider: {
          listImportedRepositories: invalidate,
          listOpenPullRequests: invalidate,
          listUnimportedPullRequests: invalidate,
        },
        repoReviews: { list: invalidate },
      }),
      provider: {
        reconcileWorkspaceIntake: {
          useMutation: () => ({
            isPending: false,
            mutate: shellState.reconcileIntake,
          }),
        },
      },
      repoReviews: {
        reconcile: {
          useMutation: () => ({
            isPending: false,
            mutate: shellState.reconcileRepositories,
          }),
        },
      },
      workspace: {
        guidance: {
          useQuery: (_input: unknown, options: { initialData: unknown }) => ({
            data: options.initialData,
          }),
        },
        jumpTargets: {
          useQuery: (_input: unknown, options: { enabled: boolean }) => ({
            data: options.enabled ? shellState.jumpTargets : undefined,
          }),
        },
      },
      ai: {
        configuration: { useQuery: () => ({ data: null }) },
        planUsage: { useQuery: () => ({ data: null }) },
      },
    },
  };
});

let visibility: DocumentVisibilityState = "visible";

beforeEach(() => {
  visibility = "visible";
  vi.spyOn(document, "visibilityState", "get").mockImplementation(
    () => visibility,
  );
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.useRealTimers();
  shellState.pathname = "/dashboard";
  shellState.reconcileIntake.mockReset();
  shellState.reconcileRepositories.mockReset();
  shellState.navigate.mockReset();
});

/** Renders the shell around a placeholder page. */
function renderShell() {
  return render(
    <AppShell
      deploymentMode="local"
      initialGuidance={{
        administrator: true,
        hasProviderConnection: false,
        hasAiConfiguration: false,
        reviewedToday: false,
        currentStreak: 0,
        localMode: true,
      }}
    >
      <p>Page content</p>
    </AppShell>,
  );
}

describe("AppShell", () => {
  it("offers a skip link to the page content and names its navigation", () => {
    renderShell();

    const skip = screen.getByRole("link", { name: "Skip to content" });
    expect(skip).toHaveAttribute("href", "#main-content");
    expect(document.getElementById("main-content")).toContainElement(
      screen.getByText("Page content"),
    );
    for (const navigation of screen.getAllByRole("navigation")) {
      expect(navigation).toHaveAccessibleName("Workspace");
    }
  });

  it("returns focus to More on Escape and closes the menu when focus leaves it", async () => {
    const user = userEvent.setup();
    renderShell();
    const more = screen.getByRole("button", { name: "More navigation" });

    await user.click(more);
    expect(more).toHaveAttribute("aria-expanded", "true");
    const menu = document.getElementById(
      more.getAttribute("aria-controls") ?? "",
    );
    expect(menu).toBeVisible();
    const achievements = screen
      .getAllByRole("link", { name: /Achievements/ })
      .find((link) => menu?.contains(link));
    achievements?.focus();
    await user.keyboard("{Escape}");
    expect(more).toHaveAttribute("aria-expanded", "false");
    expect(more).toHaveFocus();

    await user.click(more);
    act(() => {
      screen.getByRole("button", { name: "Open quick actions" }).focus();
    });
    expect(more).toHaveAttribute("aria-expanded", "false");
    expect(menu).not.toBeVisible();
  });

  it("lists the global shortcuts first in the shortcut help", () => {
    renderShell();

    fireEvent.keyDown(document, { key: "?", shiftKey: true });

    const options = screen.getAllByRole("option");
    expect(options[0]).toHaveAccessibleName(/Open quick actions/);
    expect(options[1]).toHaveAccessibleName(/Show keyboard shortcuts/);
  });

  it("offers one AI destination that knows when you are on it", async () => {
    shellState.pathname = "/settings/ai";
    const user = userEvent.setup();
    renderShell();

    fireEvent.keyDown(document, { key: "q" });
    await user.type(
      screen.getByRole("combobox", { name: "Search commands" }),
      "models",
    );

    const options = screen.getAllByRole("option");
    expect(options).toHaveLength(1);
    expect(options[0]).toHaveAccessibleName(/Go to AI assistant/);
    expect(options[0]).toBeDisabled();
  });

  it("jumps to a repository or pull request from quick actions", async () => {
    const user = userEvent.setup();
    renderShell();

    fireEvent.keyDown(document, { key: "q" });
    expect(
      screen.queryByRole("option", { name: /hub-app/ }),
    ).not.toBeInTheDocument();
    const search = screen.getByRole("combobox", { name: "Search commands" });
    await user.type(search, "hub");

    expect(
      screen.getByRole("option", {
        name: /DSAIE\/hub-app.*Repo review · main/,
      }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("option", { name: /Add hub status page.*#17 · draft/ }),
    ).toBeInTheDocument();

    await user.clear(search);
    await user.type(search, "ninja 2910{Enter}");
    expect(shellState.navigate).toHaveBeenCalledWith("/review/pr-2910");
  });

  it("does not reconcile providers from a hidden tab", () => {
    vi.useFakeTimers();
    renderShell();
    expect(shellState.reconcileIntake).toHaveBeenCalledTimes(1);

    visibility = "hidden";
    act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
      vi.advanceTimersByTime(30 * 60_000);
    });
    expect(shellState.reconcileIntake).toHaveBeenCalledTimes(1);
    expect(shellState.reconcileRepositories).toHaveBeenCalledTimes(1);

    visibility = "visible";
    act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(shellState.reconcileIntake).toHaveBeenCalledTimes(2);
  });
});
