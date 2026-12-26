// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it } from "vitest";
import { PageHeader } from "./page-header";

afterEach(cleanup);

/** Renders a header with an explanation and an action. */
function renderHeader() {
  render(
    <PageHeader title="Repo reviews" about="Read a branch part by part.">
      <button type="button">Add repository</button>
    </PageHeader>,
  );
  return {
    user: userEvent.setup(),
    about: screen.getByRole("button", { name: "About Repo reviews" }),
  };
}

/** Finds the explanation, if it is showing. */
function explanation() {
  return screen.queryByText("Read a branch part by part.");
}

describe("PageHeader", () => {
  it("shows only the title until the explanation is asked for", () => {
    const { about } = renderHeader();

    expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent(
      /^Repo reviews$/,
    );
    expect(about).toHaveAttribute("aria-expanded", "false");
    expect(explanation()).not.toBeInTheDocument();
  });

  it("shows the explanation while the mouse is over the button", async () => {
    const { user, about } = renderHeader();

    await user.hover(about);
    expect(explanation()).toBeVisible();

    await user.unhover(about);
    expect(explanation()).not.toBeInTheDocument();
  });

  it("keeps the explanation open after a click, until the next press elsewhere", async () => {
    const { user, about } = renderHeader();

    await user.click(about);
    await user.unhover(about);
    expect(explanation()).toBeVisible();
    expect(about).toHaveAttribute("aria-expanded", "true");

    await user.click(document.body);
    expect(explanation()).not.toBeInTheDocument();
  });

  it("opens and closes with a tap", async () => {
    const { user, about } = renderHeader();

    await user.pointer({ keys: "[TouchA]", target: about });
    expect(explanation()).toBeVisible();

    await user.pointer({ keys: "[TouchA]", target: about });
    expect(explanation()).not.toBeInTheDocument();
  });

  it("opens from the keyboard and closes on Escape or when the focus moves on", async () => {
    const { user } = renderHeader();

    await user.tab();
    await user.keyboard("{Enter}");
    expect(explanation()).toBeVisible();
    await user.keyboard("{Escape}");
    expect(explanation()).not.toBeInTheDocument();

    await user.keyboard("{Enter}");
    expect(explanation()).toBeVisible();
    await user.tab();
    expect(explanation()).not.toBeInTheDocument();
  });
});
