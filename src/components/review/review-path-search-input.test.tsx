// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
import { act, cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { createRef, startTransition } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ReviewPathSearchInput,
  useReviewPathSearch,
} from "./review-path-search-input";

afterEach(cleanup);

let workspace: ReturnType<typeof useReviewPathSearch>;

/** Mirrors how the review workspace wires the field to its query state. */
function Workspace() {
  workspace = useReviewPathSearch();
  return (
    <>
      <ReviewPathSearchInput
        inputRef={createRef()}
        mode="files"
        revision={workspace.pathSearchRevision}
        value={workspace.pathSearch}
        onSearch={(value) =>
          startTransition(() => workspace.setTypedPathSearch(value))
        }
      />
      <output aria-label="Applied query">{workspace.pathSearch}</output>
    </>
  );
}

describe("ReviewPathSearchInput", () => {
  it("shows every keystroke and hands the query to the workspace", async () => {
    const onSearch = vi.fn();
    render(
      <ReviewPathSearchInput
        inputRef={createRef()}
        mode="files"
        revision={0}
        value=""
        onSearch={onSearch}
      />,
    );
    const input = screen.getByRole("searchbox", {
      name: "Filter changed files",
    });

    await userEvent.type(input, "widget");

    expect(input).toHaveValue("widget");
    expect(onSearch).toHaveBeenLastCalledWith("widget");
    expect(onSearch).toHaveBeenCalledTimes(6);
  });

  it("applies typed queries without echoing them back into the field", async () => {
    render(<Workspace />);
    const input = screen.getByRole("searchbox");

    await userEvent.type(input, "cart");

    expect(input).toHaveValue("cart");
    expect(screen.getByLabelText("Applied query")).toHaveTextContent("cart");
    expect(workspace.pathSearchRevision).toBe(0);
  });

  it("shows queries the workspace clears or restores itself", async () => {
    render(<Workspace />);
    const input = screen.getByRole("searchbox");
    await userEvent.type(input, "cart");

    act(() => workspace.setPathSearch(""));
    expect(input).toHaveValue("");

    act(() => workspace.setPathSearch((current) => current || "useCart"));
    expect(input).toHaveValue("useCart");
  });

  it("clears and leaves the field on Escape", async () => {
    const onSearch = vi.fn();
    render(
      <ReviewPathSearchInput
        inputRef={createRef()}
        mode="path"
        revision={0}
        value="cart"
        onSearch={onSearch}
      />,
    );
    const input = screen.getByRole("searchbox", { name: "Filter review path" });
    input.focus();

    await userEvent.keyboard("{Escape}");

    expect(input).toHaveValue("");
    expect(input).not.toHaveFocus();
    expect(onSearch).toHaveBeenCalledWith("");
  });
});
