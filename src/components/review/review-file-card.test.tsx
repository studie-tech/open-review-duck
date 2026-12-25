// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { toast } from "sonner";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  actionableReviewCardMember,
  CopyReviewPathButton,
  coveredLineCount,
  ReviewFileCardHeader,
  ReviewFileUnitMarker,
  reviewCardRanges,
  reviewedFileCard,
  reviewUnitIsCollapsed,
  reviewUnitStartsCollapsed,
} from "./review-file-card";

afterEach(cleanup);

const units = [
  {
    id: "configuration",
    path: "src/preview.ts",
    name: "configuration",
    changedLineCount: 1,
    changeType: "added",
    previousSource: null,
    source: "const configuration = true;",
    startLine: 2,
    endLine: 2,
    language: "typescript",
    kind: "constant",
    status: "pending",
  },
  {
    id: "main",
    path: "src/preview.ts",
    name: "main",
    changedLineCount: 1,
    changeType: "added",
    previousSource: null,
    source: "const main = true;",
    startLine: 5,
    endLine: 5,
    language: "typescript",
    kind: "constant",
    status: "pending",
  },
] as const;

describe("file card review state", () => {
  it.each([0, 120_000_000, 2_147_483_648])(
    "shows provider size for a binary file (%i bytes)",
    (bytes) => {
      render(
        <ReviewFileCardHeader
          members={
            [{ ...units[0], kind: "binary", path: "blocks.parquet" }] as never
          }
          index={0}
          count={1}
          selected
          itemLabel="File"
          fileSizeBytes={bytes}
        />,
      );
      expect(
        screen.getByTitle(`File size: ${bytes.toLocaleString("en-US")} bytes`),
      ).toHaveTextContent(
        bytes === 0 ? "0 B" : bytes === 120_000_000 ? "114.4 MB" : "2.0 GB",
      );
    },
  );

  it("keeps unknown binary sizes distinct from empty files", () => {
    render(
      <ReviewFileCardHeader
        members={[{ ...units[0], kind: "binary" }] as never}
        index={0}
        count={1}
        selected={false}
        itemLabel="File"
        fileSizeBytes={null}
        sourceBytes={37}
      />,
    );
    expect(screen.getByText("Size unknown")).toBeInTheDocument();
  });

  it("labels source estimates and explains the size of a deleted file", () => {
    const { rerender } = render(
      <ReviewFileCardHeader
        members={units as never}
        index={0}
        count={1}
        selected
        itemLabel="File"
        sourceBytes={2048}
      />,
    );
    expect(screen.getByText("~2 KB")).toHaveAttribute(
      "title",
      "Estimated file size from review source",
    );
    rerender(
      <ReviewFileCardHeader
        members={[{ ...units[0], changeType: "deleted" }] as never}
        index={0}
        count={1}
        selected
        itemLabel="File"
        fileSizeBytes={4096}
        deleted
      />,
    );
    expect(
      screen.getByTitle("Last version before removal: 4,096 bytes"),
    ).toHaveTextContent("4 KB");
  });

  it("opens the first actionable member in a partially reviewed card", () => {
    expect(
      actionableReviewCardMember([
        { id: "done", status: "signed_off" },
        { id: "held", status: "waiting" },
        { id: "next", status: "pending" },
      ])?.id,
    ).toBe("next");
  });

  it("opens a new unit added after a revision in a partially reviewed card", () => {
    const members = [
      { id: "old", status: "signed_off", revisionState: "unchanged" },
      { id: "added", status: "pending", revisionState: "new" },
    ];

    expect(actionableReviewCardMember(members)?.id).toBe("added");
    expect(reviewedFileCard(members)).toBe(false);
  });

  it("opens an updated unit that needs re-review before signed-off siblings", () => {
    expect(
      actionableReviewCardMember([
        { id: "old", status: "signed_off", revisionState: "unchanged" },
        { id: "rewritten", status: "changed", revisionState: "updated" },
      ])?.id,
    ).toBe("rewritten");
    expect(
      reviewedFileCard([
        { status: "signed_off", revisionState: "unchanged" },
        { status: "changed", revisionState: "updated" },
      ]),
    ).toBe(false);
  });

  it("does not treat a signed-off new unit as still outstanding", () => {
    expect(
      reviewedFileCard([
        { status: "signed_off", revisionState: "unchanged" },
        { status: "signed_off", revisionState: "new" },
      ]),
    ).toBe(true);
    expect(
      actionableReviewCardMember([
        { id: "old", status: "signed_off", revisionState: "unchanged" },
        { id: "added", status: "signed_off", revisionState: "new" },
      ])?.id,
    ).toBe("old");
  });
});

describe("reviewCardRanges", () => {
  it("preserves all deleted-unit lines when only file-level source is available", () => {
    const member = {
      ...units[0],
      changeType: "deleted",
      startLine: 2,
      endLine: 5,
      previousSource: null,
    } as never;
    expect(reviewCardRanges([member], "previous")).toEqual([
      { startLine: 2, endLine: 5 },
    ]);
    expect(reviewCardRanges([member], "current")).toEqual([]);
  });

  it("keeps the gap between two members outside both atomic ranges", () => {
    expect(reviewCardRanges([units[0], units[1]] as never)).toEqual([
      { startLine: 2, endLine: 2 },
      { startLine: 5, endLine: 5 },
    ]);
  });

  it("maps modified members to their shifted base-side lines", () => {
    const member = {
      ...units[0],
      changeType: "modified",
      previousSource: "const configuration = false;",
      previousStartByte: 12,
      startLine: 3,
      endLine: 3,
    } as never;

    expect(
      reviewCardRanges(
        [member],
        "previous",
        "// removed\nconst configuration = false;",
      ),
    ).toEqual([{ startLine: 2, endLine: 2 }]);
  });
});

describe("coveredLineCount", () => {
  it("counts nested and overlapping unit ranges once", () => {
    expect(
      coveredLineCount([
        { startLine: 1, endLine: 16 },
        { startLine: 5, endLine: 10 },
        { startLine: 10, endLine: 16 },
      ]),
    ).toBe(16);
    expect(
      coveredLineCount([
        { startLine: 20, endLine: 24 },
        { startLine: 1, endLine: 3 },
      ]),
    ).toBe(8);
  });
});

describe("ReviewFileCardHeader", () => {
  it("sizes a whole-file read by its source lines rather than changed lines", () => {
    render(
      <ReviewFileCardHeader
        members={units as never}
        index={0}
        count={1}
        selected
        itemLabel="File"
        sourceMode="snapshot"
      />,
    );

    expect(
      screen.getByText("Reviewing 2 individual units in this file · 2 lines"),
    ).toBeInTheDocument();
  });

  it("makes a deleted file card unmistakable", () => {
    render(
      <ReviewFileCardHeader
        deleted
        members={
          [
            {
              ...units[0],
              path: "app/src/app/welcome/page.tsx",
              changeType: "deleted",
            },
          ] as never
        }
        index={0}
        count={1}
        selected
        itemLabel="File"
        sourceBytes={247}
      />,
    );

    expect(screen.getByText("This file is deleted")).toBeInTheDocument();
    expect(
      screen.getByText(
        "You are reviewing the last version on the base branch. It will not be in the merge.",
      ),
    ).toBeInTheDocument();
    expect(screen.getByText("Deleted")).toBeInTheDocument();
    expect(
      screen.getByText("Last version before removal · 1 unit · 1 changed line"),
    ).toBeInTheDocument();
    expect(screen.getByText("~247 B")).toBeInTheDocument();
    expect(screen.getByText("app/src/app/welcome/page.tsx")).toHaveClass(
      "line-through",
    );
  });

  it("does not label a surviving file deleted when every changed unit was removed", () => {
    render(
      <ReviewFileCardHeader
        members={
          units.map((unit) => ({ ...unit, changeType: "deleted" })) as never
        }
        index={0}
        count={1}
        selected
        itemLabel="File"
      />,
    );

    expect(screen.queryByText("This file is deleted")).not.toBeInTheDocument();
    expect(screen.queryByText("Deleted")).not.toBeInTheDocument();
    expect(screen.getByText("src/preview.ts")).not.toHaveClass("line-through");
  });

  it("does not call a waiting-only card reviewed", () => {
    render(
      <ReviewFileCardHeader
        members={[{ ...units[0], status: "waiting" }] as never}
        index={0}
        count={1}
        selected
        onResumeWaiting={vi.fn()}
      />,
    );

    expect(screen.queryByText("Reviewed")).not.toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Resume waiting on this file" }),
    ).toBeInTheDocument();
  });

  it("excludes waiting members from the card action count", () => {
    render(
      <ReviewFileCardHeader
        members={[units[0], { ...units[1], status: "waiting" }] as never}
        index={0}
        count={1}
        selected
      />,
    );

    expect(screen.getByText("1 remaining")).toBeInTheDocument();
    expect(screen.queryByText("Reviewed")).not.toBeInTheDocument();
  });

  it("does not show Reviewed when a new-since-sync unit is still outstanding", () => {
    render(
      <ReviewFileCardHeader
        members={
          [
            { ...units[0], status: "signed_off", revisionState: "unchanged" },
            { ...units[1], status: "pending", revisionState: "new" },
          ] as never
        }
        index={0}
        count={1}
        selected
      />,
    );

    expect(screen.queryByText("Reviewed")).not.toBeInTheDocument();
    expect(screen.getByText("1 remaining")).toBeInTheDocument();
  });

  it("can label a files-mode card as a file in the stack", () => {
    render(
      <ReviewFileCardHeader
        members={[units[0]] as never}
        index={3}
        count={12}
        selected={false}
        itemLabel="File"
        sourceBytes={2_048}
      />,
    );

    expect(screen.getByText("File 4/12")).toBeInTheDocument();
    expect(screen.queryByText("Card 4/12")).not.toBeInTheDocument();
    expect(screen.getByText(/in this file/)).toBeInTheDocument();
    expect(screen.queryByText(/in this card/)).not.toBeInTheDocument();
    expect(
      screen.getByText(
        "Reviewing 1 individual unit in this file · 1 changed line",
      ),
    ).toBeInTheDocument();
    expect(screen.getByText("~2 KB")).toBeInTheDocument();
    expect(
      screen.getByRole("button", {
        name: "Select review file for src/preview.ts",
      }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Copy file path" }),
    ).toBeInTheDocument();
  });

  it("shows the file size on a binary file card header", () => {
    render(
      <ReviewFileCardHeader
        members={
          [
            {
              ...units[0],
              path: "assets/farming/farm-background-v2.png",
              name: "farm-background-v2.png",
              kind: "binary",
              language: "text",
              source: "Binary file — content is not displayed.",
            },
          ] as never
        }
        index={0}
        count={4}
        selected
        itemLabel="File"
        fileSizeBytes={1_200_000}
      />,
    );

    expect(
      screen.getByText(
        "Reviewing 1 individual unit in this file · 1 changed line",
      ),
    ).toBeInTheDocument();
    expect(screen.getByTitle("File size: 1,200,000 bytes")).toHaveTextContent(
      "1.1 MB",
    );
  });

  it("omits file size from the card subtitle when the size is unknown", () => {
    render(
      <ReviewFileCardHeader
        members={[units[0]] as never}
        index={0}
        count={1}
        selected={false}
        itemLabel="File"
      />,
    );

    expect(
      screen.getByText(
        "Reviewing 1 individual unit in this file · 1 changed line",
      ),
    ).toBeInTheDocument();
  });

  it("copies the card path without selecting the card", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });
    const onSelect = vi.fn();
    render(
      <ReviewFileCardHeader
        members={[units[0]] as never}
        index={0}
        count={1}
        selected={false}
        itemLabel="File"
        onSelect={onSelect}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Copy file path" }));

    await waitFor(() => {
      expect(writeText).toHaveBeenCalledWith("src/preview.ts");
    });
    expect(
      screen.getByRole("button", { name: "File path copied" }),
    ).toBeInTheDocument();
    expect(onSelect).not.toHaveBeenCalled();
  });

  it("turns a waiting card pill into a resume control", () => {
    const onResumeWaiting = vi.fn();
    render(
      <ReviewFileCardHeader
        members={[{ ...units[0], status: "waiting" }] as never}
        index={0}
        count={1}
        selected
        onResumeWaiting={onResumeWaiting}
      />,
    );

    fireEvent.click(
      screen.getByRole("button", { name: "Resume waiting on this file" }),
    );
    expect(onResumeWaiting).toHaveBeenCalledTimes(1);
  });
});

describe("CopyReviewPathButton", () => {
  /** Installs a clipboard the jsdom navigator does not expose. */
  function mockClipboard(writeText: ReturnType<typeof vi.fn>) {
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });
  }

  it("puts the file path on the clipboard", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    mockClipboard(writeText);
    render(
      <CopyReviewPathButton path="app/public/layouts/farming/farm-background-v2.png" />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Copy file path" }));

    await waitFor(() => {
      expect(writeText).toHaveBeenCalledWith(
        "app/public/layouts/farming/farm-background-v2.png",
      );
    });
    expect(
      screen.getByRole("button", { name: "File path copied" }),
    ).toBeInTheDocument();
  });

  it("says so when the clipboard refuses the path", async () => {
    const writeText = vi.fn().mockRejectedValue(new Error("denied"));
    const error = vi.spyOn(toast, "error").mockImplementation(() => "toast");
    mockClipboard(writeText);
    render(<CopyReviewPathButton path="src/preview.ts" />);

    fireEvent.click(screen.getByRole("button", { name: "Copy file path" }));

    await waitFor(() => {
      expect(error).toHaveBeenCalledWith("Could not copy the file path");
    });
    expect(
      screen.getByRole("button", { name: "Copy file path" }),
    ).toBeInTheDocument();
  });
});

describe("ReviewFileUnitMarker", () => {
  it("starts signed-off units collapsed but leaves outstanding units open", () => {
    expect(reviewUnitStartsCollapsed({ status: "signed_off" })).toBe(true);
    expect(reviewUnitStartsCollapsed({ status: "pending" })).toBe(false);
    expect(reviewUnitStartsCollapsed({ status: "waiting" })).toBe(false);
  });

  it("opens inspected or discussed units unless the reviewer folded them", () => {
    expect(
      reviewUnitIsCollapsed({
        hasVisibleConversation: false,
        inspected: true,
        simpleFolded: true,
        startsCollapsed: false,
      }),
    ).toBe(true);
    expect(
      reviewUnitIsCollapsed({
        hasVisibleConversation: true,
        inspected: false,
        simpleFolded: true,
        startsCollapsed: false,
      }),
    ).toBe(false);
    expect(
      reviewUnitIsCollapsed({
        hasVisibleConversation: false,
        inspected: true,
        startsCollapsed: true,
      }),
    ).toBe(false);
    expect(
      reviewUnitIsCollapsed({
        hasVisibleConversation: true,
        inspected: false,
        startsCollapsed: true,
      }),
    ).toBe(false);
    expect(
      reviewUnitIsCollapsed({
        hasVisibleConversation: true,
        inspected: true,
        override: true,
        startsCollapsed: true,
      }),
    ).toBe(true);
    expect(
      reviewUnitIsCollapsed({
        hasVisibleConversation: false,
        inspected: false,
        startsCollapsed: true,
      }),
    ).toBe(true);
  });

  it("keeps preserved sign-offs folded when their file is inspected", () => {
    const preserved = {
      hasVisibleConversation: false,
      inspected: true,
      startsCollapsed: true,
      signOffOrigin: "preserved",
    };
    expect(reviewUnitIsCollapsed(preserved)).toBe(true);
    expect(reviewUnitIsCollapsed({ ...preserved, override: false })).toBe(
      false,
    );
    expect(
      reviewUnitIsCollapsed({ ...preserved, hasVisibleConversation: true }),
    ).toBe(false);
    expect(
      reviewUnitIsCollapsed({
        ...preserved,
        startsCollapsed: false,
        signOffOrigin: "none",
      }),
    ).toBe(false);
  });

  it("shows changes owned by a unit even when its visible header is unchanged", () => {
    render(
      <ReviewFileUnitMarker
        member={
          {
            id: "component",
            name: "KageChallenge",
            startLine: 727,
            endLine: 1066,
            changedLineCount: 5,
            status: "pending",
          } as never
        }
      />,
    );
    expect(screen.getByText("5 changed lines")).toHaveAttribute(
      "title",
      "Changes owned by this unit, including changes further down in its body",
    );
    expect(screen.getByText("Not reviewed")).toBeInTheDocument();
  });

  it("only calls code changed in a whole-file read when it was updated", () => {
    const member = {
      id: "orders",
      name: "orders",
      startLine: 1,
      endLine: 8,
      changedLineCount: 8,
      status: "pending",
      revisionState: "unchanged",
    };
    const { rerender } = render(
      <ReviewFileUnitMarker member={member as never} sourceMode="snapshot" />,
    );
    expect(screen.queryByText(/changed line/)).not.toBeInTheDocument();

    rerender(
      <ReviewFileUnitMarker
        member={
          { ...member, changedLineCount: 3, revisionState: "updated" } as never
        }
        sourceMode="snapshot"
      />,
    );
    expect(screen.getByText("3 changed lines")).toBeInTheDocument();
  });

  it("labels the unit as a section with its line span instead of a card title", () => {
    render(
      <ReviewFileUnitMarker
        member={
          {
            id: "type-plot",
            name: "TypePlot",
            startLine: 9908,
            endLine: 9936,
            status: "pending",
            revisionState: "unchanged",
          } as never
        }
      />,
    );

    expect(screen.queryByText("Review unit")).not.toBeInTheDocument();
    expect(screen.getByText("TypePlot")).toBeInTheDocument();
    expect(screen.getByText("L9908–9936")).toBeInTheDocument();
    expect(screen.getByText("Not reviewed")).toBeInTheDocument();
    expect(
      screen.getByText("TypePlot").closest("[data-review-unit-start]"),
    ).toHaveAttribute("data-review-unit-start", "type-plot");
  });

  it("lets a waiting unit marker take the wait back", () => {
    const onStopWaiting = vi.fn();
    render(
      <ReviewFileUnitMarker
        member={
          {
            id: "held",
            name: "STORE_FEDERAL_PRODUCTS",
            startLine: 12,
            endLine: 18,
            status: "waiting",
            revisionState: "unchanged",
          } as never
        }
        onStopWaiting={onStopWaiting}
      />,
    );

    fireEvent.click(
      screen.getByRole("button", {
        name: "Resume waiting on STORE_FEDERAL_PRODUCTS",
      }),
    );
    expect(onStopWaiting).toHaveBeenCalledTimes(1);
  });

  it("exposes an independent fold control for the unit", () => {
    const onToggleCollapsed = vi.fn();
    const { rerender } = render(
      <ReviewFileUnitMarker
        collapsed
        member={
          {
            id: "reviewed-unit",
            name: "ReviewedUnit",
            startLine: 4,
            endLine: 8,
            status: "signed_off",
            signOffOrigin: "preserved",
            revisionState: "unchanged",
          } as never
        }
        onToggleCollapsed={onToggleCollapsed}
      />,
    );

    const expand = screen.getByRole("button", { name: "Expand ReviewedUnit" });
    expect(expand).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(expand);
    expect(onToggleCollapsed).toHaveBeenCalledTimes(1);

    rerender(
      <ReviewFileUnitMarker
        collapsed={false}
        member={
          {
            id: "reviewed-unit",
            name: "ReviewedUnit",
            startLine: 4,
            endLine: 8,
            status: "signed_off",
            signOffOrigin: "preserved",
            revisionState: "unchanged",
          } as never
        }
        onToggleCollapsed={onToggleCollapsed}
      />,
    );
    expect(
      screen.getByRole("button", { name: "Collapse ReviewedUnit" }),
    ).toHaveAttribute("aria-expanded", "true");
  });

  it("toggles the individual unit review from a compact icon", () => {
    const onToggleReview = vi.fn();
    const member = {
      id: "review-unit",
      name: "ReviewUnit",
      startLine: 10,
      endLine: 12,
      status: "pending",
      revisionState: "unchanged",
    };
    const { rerender } = render(
      <ReviewFileUnitMarker
        member={member as never}
        onToggleReview={onToggleReview}
      />,
    );

    fireEvent.click(
      screen.getByRole("button", { name: "Sign off ReviewUnit" }),
    );
    expect(onToggleReview).toHaveBeenCalledTimes(1);

    rerender(
      <ReviewFileUnitMarker
        member={{ ...member, status: "signed_off" } as never}
        onToggleReview={onToggleReview}
      />,
    );
    fireEvent.click(
      screen.getByRole("button", {
        name: "Mark ReviewUnit as not reviewed",
      }),
    );
    expect(onToggleReview).toHaveBeenCalledTimes(2);
  });

  it("locks the unit review icon while its ledger update is saving", () => {
    render(
      <ReviewFileUnitMarker
        member={
          {
            id: "saving-unit",
            name: "SavingUnit",
            startLine: 10,
            endLine: 12,
            status: "signed_off",
            revisionState: "unchanged",
          } as never
        }
        onToggleReview={vi.fn()}
        reviewActionPending
      />,
    );

    expect(
      screen.getByRole("button", { name: "Saving review for SavingUnit" }),
    ).toBeDisabled();
  });
});

describe("file contents clipboard action", () => {
  it.each([
    "// Whole file\r\nconst configuration = true;\r\n\r\nconst main = true;\r\n",
    "",
  ])(
    "copies exact whole-file text even when the card is folded (%j)",
    async (source) => {
      const writeText = vi.fn().mockResolvedValue(undefined);
      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: { writeText },
      });
      const onSelect = vi.fn();
      const onToggleExpanded = vi.fn();
      render(
        <ReviewFileCardHeader
          members={units as never}
          index={0}
          count={1}
          selected={false}
          expanded={false}
          onSelect={onSelect}
          onToggleExpanded={onToggleExpanded}
          fileContents={source}
        />,
      );
      fireEvent.click(
        screen.getByRole("button", { name: "Copy file contents" }),
      );
      await waitFor(() =>
        expect(
          screen.getByRole("button", { name: "File contents copied" }),
        ).toBeInTheDocument(),
      );
      expect(writeText).toHaveBeenCalledWith(source);
      expect(onSelect).not.toHaveBeenCalled();
      expect(onToggleExpanded).not.toHaveBeenCalled();
    },
  );

  it.each([undefined, "binary"])(
    "disables copying unavailable or binary source (%s)",
    (kind) => {
      render(
        <ReviewFileCardHeader
          members={[{ ...units[0], kind: kind ?? "constant" }] as never}
          index={0}
          count={1}
          selected
          fileContents={kind ? "binary placeholder" : undefined}
        />,
      );
      expect(
        screen.getByRole("button", { name: "Copy file contents" }),
      ).toBeDisabled();
    },
  );

  it("reports clipboard failure without claiming success", async () => {
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText: vi.fn().mockRejectedValue(new Error("denied")) },
    });
    const error = vi.spyOn(toast, "error").mockImplementation(() => "toast");
    render(
      <ReviewFileCardHeader
        members={units as never}
        index={0}
        count={1}
        selected
        fileContents="const main = true;"
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Copy file contents" }));
    await waitFor(() =>
      expect(error).toHaveBeenCalledWith("Could not copy the file contents"),
    );
    expect(
      screen.getByRole("button", { name: "Copy file contents" }),
    ).toBeInTheDocument();
  });
});
