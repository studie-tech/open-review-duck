// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ReviewHeaderMenu } from "./review-header-menu";

afterEach(cleanup);

/** Renders the menu with one link, one disabled and two enabled actions. */
function renderMenu() {
  const onUndo = vi.fn();
  const onSync = vi.fn();
  const onTheme = vi.fn();
  render(
    <ReviewHeaderMenu
      summary="3/9 units reviewed"
      items={[
        {
          id: "undo",
          label: "Undo",
          icon: null,
          disabled: true,
          onSelect: onUndo,
        },
        {
          id: "sync",
          label: "Check GitHub for new commits",
          icon: null,
          onSelect: onSync,
        },
        {
          id: "open",
          label: "Open pull request",
          icon: null,
          href: "https://example.test/pr/1",
        },
        { id: "theme", label: "Use dark theme", icon: null, onSelect: onTheme },
      ]}
    />,
  );
  return { onSync, onTheme, onUndo };
}

describe("ReviewHeaderMenu", () => {
  it("names every action in words and runs the chosen one", async () => {
    const user = userEvent.setup();
    const { onSync } = renderMenu();
    const trigger = screen.getByRole("button", { name: "More review actions" });
    expect(trigger).toHaveAttribute("aria-expanded", "false");

    await user.click(trigger);
    expect(trigger).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByRole("menu")).toHaveTextContent("3/9 units reviewed");
    expect(screen.getByRole("menuitem", { name: "Undo" })).toBeDisabled();
    expect(
      screen.getByRole("menuitem", { name: "Open pull request" }),
    ).toHaveAttribute("href", "https://example.test/pr/1");
    expect(
      screen.getByRole("menuitem", { name: "Check GitHub for new commits" }),
    ).toHaveFocus();

    await user.click(
      screen.getByRole("menuitem", { name: "Check GitHub for new commits" }),
    );
    expect(onSync).toHaveBeenCalledOnce();
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
  });

  it("moves with the arrow keys and closes on Escape without leaking the key", async () => {
    const user = userEvent.setup();
    const outer = vi.fn();
    document.addEventListener("keydown", outer);
    try {
      renderMenu();
      const trigger = screen.getByRole("button", {
        name: "More review actions",
      });
      await user.click(trigger);

      await user.keyboard("{ArrowDown}");
      expect(
        screen.getByRole("menuitem", { name: "Open pull request" }),
      ).toHaveFocus();
      await user.keyboard("{End}");
      expect(
        screen.getByRole("menuitem", { name: "Use dark theme" }),
      ).toHaveFocus();
      await user.keyboard("{Home}");
      expect(
        screen.getByRole("menuitem", { name: "Check GitHub for new commits" }),
      ).toHaveFocus();

      outer.mockClear();
      await user.keyboard("{Escape}");
      expect(screen.queryByRole("menu")).not.toBeInTheDocument();
      expect(trigger).toHaveFocus();
      expect(outer.mock.calls.some(([event]) => event.key === "Escape")).toBe(
        false,
      );
    } finally {
      document.removeEventListener("keydown", outer);
    }
  });

  it("keeps its navigation and activation keys from the workspace", async () => {
    const user = userEvent.setup();
    const outer = vi.fn();
    document.addEventListener("keydown", outer);
    try {
      const { onTheme } = renderMenu();
      await user.click(
        screen.getByRole("button", { name: "More review actions" }),
      );

      outer.mockClear();
      await user.keyboard("{ArrowDown}{ArrowUp}{End}{Home}{End}{Enter}");
      expect(onTheme).toHaveBeenCalledOnce();
      expect(outer).not.toHaveBeenCalled();
    } finally {
      document.removeEventListener("keydown", outer);
    }
  });

  it("returns focus to the trigger after opening a link", async () => {
    const user = userEvent.setup();
    renderMenu();
    const trigger = screen.getByRole("button", { name: "More review actions" });
    await user.click(trigger);
    const link = screen.getByRole("menuitem", { name: "Open pull request" });
    link.addEventListener("click", (event) => event.preventDefault());

    await user.click(link);

    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
    expect(trigger).toHaveFocus();
  });

  it("closes when a pointer lands outside it", async () => {
    const user = userEvent.setup();
    renderMenu();
    await user.click(
      screen.getByRole("button", { name: "More review actions" }),
    );
    await user.click(document.body);
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
  });
});
