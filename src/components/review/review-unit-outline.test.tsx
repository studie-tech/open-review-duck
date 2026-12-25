// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { reviewFileEntries } from "~/lib/review-files";
import { ReviewFilesPanel } from "./review-files-panel";
import {
  type OutlineUnit,
  outlineRows,
  ReviewUnitOutline,
} from "./review-unit-outline";

afterEach(cleanup);

/** Builds one changed unit with the fields a case overrides. */
function unit(overrides: Partial<OutlineUnit> & { id: string }): OutlineUnit {
  return {
    name: overrides.id,
    kind: "function",
    language: "typescript",
    changeType: "modified",
    changedLineCount: 3,
    complexity: 1,
    startLine: 1,
    status: "pending",
    ...overrides,
  };
}

const units = [
  unit({ id: "refund", complexity: 4, startLine: 30, status: "signed_off" }),
  unit({ id: "Cart", kind: "class", changeType: "added" }),
  unit({ id: "total", kind: "method", startLine: 4 }),
];

describe("outlineRows", () => {
  it("follows the file and sets members in under their holder", () => {
    expect(
      outlineRows([
        ...units,
        unit({ id: "loose", kind: "method", startLine: 40 }),
      ]).map(({ nested, unit: { id } }) => [id, nested]),
    ).toEqual([
      ["Cart", false],
      ["total", true],
      ["refund", false],
      ["loose", false],
    ]);
  });
});

describe("ReviewUnitOutline", () => {
  it("says how each unit changed, branches and stands", async () => {
    const onSelect = vi.fn();
    render(
      <ReviewUnitOutline
        activeUnitId="total"
        indent={8}
        path="src/cart.ts"
        units={units}
        onSelect={onSelect}
      />,
    );
    const outline = screen.getByRole("list", {
      name: "Changed units in src/cart.ts",
    });
    expect(
      within(outline)
        .getAllByRole("button")
        .map((row) => row.getAttribute("aria-label")),
    ).toEqual(["Cart, added", "total", "refund, 3 branches, reviewed"]);
    expect(screen.getByRole("button", { name: "total" })).toHaveAttribute(
      "aria-current",
      "true",
    );
    await userEvent.click(screen.getByRole("button", { name: /^refund/ }));
    expect(onSelect).toHaveBeenCalledExactlyOnceWith("refund");
  });

  it("shortens a nested name and leaves out a change every unit shares", () => {
    render(
      <ReviewUnitOutline
        indent={8}
        path="a.test.ts"
        units={[
          unit({ id: "a", name: "prices › adds tax", changeType: "added" }),
          unit({ id: "b", name: "prices › rounds", changeType: "added" }),
        ]}
        onSelect={vi.fn()}
      />,
    );
    expect(screen.getByText("adds tax")).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "prices › adds tax" }),
    ).toBeInTheDocument();
  });

  it("holds back the end of a long outline until it is asked for", async () => {
    const many = Array.from({ length: 30 }, (_, index) =>
      unit({ id: `unit-${index}`, startLine: index + 1 }),
    );
    render(
      <ReviewUnitOutline
        indent={8}
        path="a.ts"
        units={many}
        onSelect={vi.fn()}
      />,
    );
    expect(screen.queryByText("unit-29")).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Show 10 more" }));
    expect(screen.getByText("unit-29")).toBeInTheDocument();
    cleanup();
    render(
      <ReviewUnitOutline
        activeUnitId="unit-25"
        indent={8}
        path="a.ts"
        units={many}
        onSelect={vi.fn()}
      />,
    );
    expect(screen.getByText("unit-25")).toBeInTheDocument();
  });

  it("is reached from its file with the arrow keys and left the same way", async () => {
    HTMLElement.prototype.scrollIntoView = vi.fn();
    const files = reviewFileEntries(
      ["src/cart.ts", "src/refund.ts"].map((path) => ({
        id: path,
        path,
        previousPath: null,
        changeType: "modified",
        additions: 1,
        deletions: 0,
        isBinary: false,
        skipReason: null,
      })),
      units.map(({ id, status }) => ({
        id,
        path: "src/cart.ts",
        status,
        revisionState: "initial" as const,
      })),
    );
    render(
      <ReviewFilesPanel
        files={files}
        search=""
        selectedPath="src/cart.ts"
        outline={{ activeUnitId: "Cart", onSelect: vi.fn(), units }}
        onSelect={vi.fn()}
        onToggle={vi.fn()}
      />,
    );
    const file = screen.getByTitle("src/cart.ts");
    file.focus();
    await userEvent.keyboard("{ArrowRight}");
    expect(screen.getByRole("button", { name: "Cart, added" })).toHaveFocus();
    await userEvent.keyboard("{ArrowDown}");
    expect(screen.getByRole("button", { name: "total" })).toHaveFocus();
    await userEvent.keyboard("{ArrowUp}{ArrowUp}");
    expect(file).toHaveFocus();
    await userEvent.keyboard("{ArrowRight}{ArrowDown}{ArrowDown}{ArrowDown}");
    expect(screen.getByTitle("src/refund.ts")).toHaveFocus();
  });
});
