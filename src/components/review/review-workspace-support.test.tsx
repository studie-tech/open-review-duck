// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { createRef, StrictMode } from "react";
import { toast } from "sonner";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import type { AiFixPromptPullRequest } from "~/lib/ai-fix-prompt";
import { sortByReviewFileTreeOrder } from "~/lib/review-files";
import { reviewShortcuts } from "~/lib/review-shortcuts";
import { HEAVY_DATA_SOURCE_BYTES } from "~/lib/review-source-display";
import { useHighlightedSource } from "~/lib/syntax-highlighting";
import type { RouterOutputs } from "~/trpc/react";
import { ReviewFileUnitMarker } from "./review-file-card";
import { ReviewHeaderMenu } from "./review-header-menu";
import { ReviewWhitespaceToggle } from "./review-whitespace-toggle";
import {
  AI_QUICK_QUESTIONS,
  aiConversationVisibility,
  InlineAiQuestion,
  InlineCommentComposer,
  InlineLineActionChooser,
  InlineLineActionSurface,
  rememberAiConversationVisibility,
  withoutDeletedAiQuestions,
  withoutDeletedLiveAiQuestions,
} from "./review-workspace-ai-conversation";
import {
  ConceptMoveDialog,
  PullRequestDetailsDialog,
} from "./review-workspace-dialogs";
import {
  SideBySideUnitDiff,
  type SideBySideUnitDiffHandle,
} from "./review-workspace-diff";
import {
  CopyRepositoryUrlButton,
  ProviderConversation,
  type ProviderConversationActions,
  reviewProviderWebUrl,
} from "./review-workspace-provider-conversation";
import {
  conceptFileCardsInReadingOrder,
  conceptMembersInReadingOrder,
  nextAnchorableLine,
  REVISION_NOTICE_DISMISS_MS,
  ReviewCodeViewSwitch,
  ReviewConceptFileCardPreview,
  ReviewFileCardSourcePlaceholder,
  ReviewRevisionLoadedNotice,
  ReviewUnitViewOptions,
  reviewCardMemberForLine,
  reviewCardUnitMarkerLines,
  reviewCardUnitMarkers,
  SplitActionButton,
} from "./review-workspace-source";

vi.mock("~/lib/syntax-highlighting", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("~/lib/syntax-highlighting")>();
  return {
    ...actual,
    // Counting the calls is the only way to see that a collapsed card never
    // asks for highlighting; the lines it returns still carry the real text so
    // every other assertion in this file reads the same source it did before.
    useHighlightedSource: vi.fn((source: string) =>
      source
        .split("\n")
        .map((text) => ({ text, tokens: [{ text, className: "" }] })),
    ),
  };
});

type WorkspacePullRequest = RouterOutputs["review"]["workspace"]["pullRequest"];
type WorkspaceConcept =
  RouterOutputs["review"]["workspace"]["concepts"][number];

let viewportIsWide = true;
const viewportListeners = new Set<() => void>();

// jsdom answers no media queries, so the diff's breakpoint store reads this
// stub and a case can move the viewport across Tailwind's `sm` edge.
Object.defineProperty(window, "matchMedia", {
  configurable: true,
  value: (media: string) => ({
    get matches() {
      return viewportIsWide;
    },
    media,
    onchange: null,
    addEventListener: (_event: string, listener: () => void) =>
      viewportListeners.add(listener),
    removeEventListener: (_event: string, listener: () => void) =>
      viewportListeners.delete(listener),
    dispatchEvent: () => true,
  }),
});

/** Moves the emulated viewport across the side-by-side breakpoint. */
function setViewportWide(wide: boolean) {
  viewportIsWide = wide;
  for (const listener of viewportListeners) listener();
}

afterEach(() => {
  cleanup();
  viewportIsWide = true;
});

describe("review shortcuts", () => {
  it("provides editor-style sidebar shortcuts", () => {
    expect(reviewShortcuts.togglePathPanel).toEqual([{ key: "b", mod: true }]);
    expect(reviewShortcuts.toggleInsightsPanel).toEqual([
      { key: "g", mod: true },
    ]);
    expect(reviewShortcuts.search).toEqual([{ key: "f" }]);
    expect(reviewShortcuts.nextReview).toEqual([{ key: "n", shift: true }]);
    expect(reviewShortcuts.signOffDeletions).toEqual([
      { key: "d", shift: true },
    ]);
    expect(reviewShortcuts.undoReview).toEqual([{ key: "u" }]);
    expect(reviewShortcuts.nextUnit).toEqual([{ key: "ArrowDown", mod: true }]);
    expect(reviewShortcuts.previousUnit).toEqual([
      { key: "ArrowUp", mod: true },
    ]);
    expect(reviewShortcuts.nextConcept).toEqual([{ key: "ArrowRight" }]);
    expect(reviewShortcuts.previousConcept).toEqual([{ key: "ArrowLeft" }]);
    const bareKeys = Object.values(reviewShortcuts)
      .flat()
      .filter((stroke) => !("mod" in stroke && stroke.mod))
      .map((stroke) => stroke.key);
    expect(bareKeys).not.toContain("j");
    expect(bareKeys).not.toContain("k");
  });

  it("puts the concept variant of an action behind shift", () => {
    // Not the command key: the browser keeps it for closing the tab and never
    // hands the chord to the page, so a concept chord built on it would shut
    // the review down instead of recording it.
    expect(reviewShortcuts.signOffConcept).toEqual([{ key: "s", shift: true }]);
    expect(JSON.stringify(reviewShortcuts)).not.toMatch(/"[sw]","mod"/);
  });

  it("steps through review findings on the bracket keys", () => {
    expect(reviewShortcuts.nextFinding).toEqual([{ key: "]" }]);
    expect(reviewShortcuts.previousFinding).toEqual([{ key: "[" }]);
  });

  it("posts a resolved reply with the same chord, and keeps it resolved behind shift", () => {
    expect(reviewShortcuts.postComment).toEqual([{ key: "Enter", mod: true }]);
    expect(reviewShortcuts.postCommentKeepResolved).toEqual([
      { key: "Enter", mod: true, shift: true },
    ]);
  });
});

describe("ReviewCodeViewSwitch", () => {
  it("names both representations and reports the selected one", async () => {
    const onChange = vi.fn();
    render(<ReviewCodeViewSwitch diffVisible onChange={onChange} />);

    expect(screen.getByRole("button", { name: "Focus view" })).toHaveAttribute(
      "aria-pressed",
      "false",
    );
    expect(screen.getByRole("button", { name: "Diff view" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );

    await userEvent.click(screen.getByRole("button", { name: "Focus view" }));
    expect(onChange).toHaveBeenCalledWith(false);
  });
});

describe("revision toasts", () => {
  it("does not render a banner or repeat a loaded-revision toast on rerender", () => {
    const info = vi.spyOn(toast, "info").mockReturnValue("revision-toast");
    const dismiss = vi
      .spyOn(toast, "dismiss")
      .mockReturnValue("revision-toast");
    onTestFinished(() => {
      info.mockRestore();
      dismiss.mockRestore();
    });
    const acknowledged = vi.fn();
    const { container, rerender, unmount } = render(
      <ReviewRevisionLoadedNotice onAcknowledge={acknowledged}>
        Revision changed.
      </ReviewRevisionLoadedNotice>,
    );
    expect(container).toBeEmptyDOMElement();
    expect(info).toHaveBeenCalledWith(
      "Pull request updated",
      expect.objectContaining({
        duration: REVISION_NOTICE_DISMISS_MS,
        closeButton: true,
        description: "Revision changed.",
      }),
    );
    expect(info.mock.calls[0]?.[1]).not.toHaveProperty("action");
    rerender(
      <ReviewRevisionLoadedNotice onAcknowledge={acknowledged}>
        Revision changed.
      </ReviewRevisionLoadedNotice>,
    );
    expect(info).toHaveBeenCalledOnce();
    const options = info.mock.calls[0]?.[1];
    options?.onAutoClose?.({} as never);
    options?.onDismiss?.({} as never);
    expect(acknowledged).toHaveBeenCalledOnce();
    unmount();
    expect(dismiss).toHaveBeenCalledWith("revision-toast");
  });

  it("does not acknowledge a notice that a newer revision replaces", () => {
    const options: { onDismiss?: () => void }[] = [];
    const info = vi.spyOn(toast, "info").mockImplementation((_, settings) => {
      options.push(settings as { onDismiss?: () => void });
      return `revision-toast-${options.length}`;
    });
    // Sonner reports programmatic dismissals through `onDismiss` too.
    const dismiss = vi.spyOn(toast, "dismiss").mockImplementation((id) => {
      const index = Number(String(id).split("-").at(-1)) - 1;
      options[index]?.onDismiss?.();
      return id ?? "";
    });
    onTestFinished(() => {
      info.mockRestore();
      dismiss.mockRestore();
    });
    const acknowledged = vi.fn();
    const { rerender } = render(
      <ReviewRevisionLoadedNotice key="snapshot-1" onAcknowledge={acknowledged}>
        First revision.
      </ReviewRevisionLoadedNotice>,
    );
    rerender(
      <ReviewRevisionLoadedNotice key="snapshot-2" onAcknowledge={acknowledged}>
        Second revision.
      </ReviewRevisionLoadedNotice>,
    );

    expect(info).toHaveBeenCalledTimes(2);
    expect(acknowledged).not.toHaveBeenCalled();
    options[1]?.onDismiss?.();
    expect(acknowledged).toHaveBeenCalledOnce();
  });

  it("keeps a notice through a development double mount", () => {
    const options: { onDismiss?: () => void }[] = [];
    const info = vi.spyOn(toast, "info").mockImplementation((_, settings) => {
      options.push(settings as { onDismiss?: () => void });
      return `revision-toast-${options.length}`;
    });
    const dismiss = vi.spyOn(toast, "dismiss").mockImplementation((id) => {
      const index = Number(String(id).split("-").at(-1)) - 1;
      options[index]?.onDismiss?.();
      return id ?? "";
    });
    onTestFinished(() => {
      info.mockRestore();
      dismiss.mockRestore();
    });
    const acknowledged = vi.fn();
    render(
      <StrictMode>
        <ReviewRevisionLoadedNotice onAcknowledge={acknowledged}>
          New revision.
        </ReviewRevisionLoadedNotice>
      </StrictMode>,
    );
    expect(acknowledged).not.toHaveBeenCalled();
  });
});

describe("ReviewUnitViewOptions", () => {
  it("keeps both unit context options off until explicitly enabled", async () => {
    const onToggleImports = vi.fn();
    const onToggleFullFile = vi.fn();
    render(
      <ReviewUnitViewOptions
        importsVisible={false}
        fullFileVisible={false}
        onToggleImports={onToggleImports}
        onToggleFullFile={onToggleFullFile}
      />,
    );

    const imports = screen.getByRole("button", {
      name: "Show imports for this unit",
    });
    const fullFile = screen.getByRole("button", {
      name: "Show the full file for this unit",
    });
    expect(imports).toHaveAttribute("aria-pressed", "false");
    expect(fullFile).toHaveAttribute("aria-pressed", "false");

    await userEvent.click(imports);
    await userEvent.click(fullFile);
    expect(onToggleImports).toHaveBeenCalledOnce();
    expect(onToggleFullFile).toHaveBeenCalledOnce();
  });
});

describe("same-file concept cards", () => {
  const units = [
    {
      id: "configuration",
      stableKey: "configuration",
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
      id: "other-file",
      stableKey: "other-file",
      path: "src/other.ts",
      name: "other",
      changedLineCount: 1,
      changeType: "added",
      previousSource: null,
      source: "export const other = true;",
      startLine: 1,
      endLine: 1,
      language: "typescript",
      kind: "constant",
      status: "pending",
    },
    {
      id: "main",
      stableKey: "main",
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

  it.each([false, true])(
    "uses whole-file deletion status (%s) even when every review unit is deleted",
    (deleted) => {
      render(
        <ReviewConceptFileCardPreview
          members={
            [
              {
                ...units[0],
                changeType: "deleted",
                source: "const removed = true;",
                startLine: 1,
                endLine: 1,
              },
            ] as never
          }
          deleted={deleted}
          index={0}
          count={1}
          fileSource={deleted ? "" : "const surviving = true;"}
          previousFileSource={"const removed = true;\nconst surviving = true;"}
          onSelect={vi.fn()}
        />,
      );

      expect(Boolean(screen.queryByText("This file is deleted"))).toBe(deleted);
      if (!deleted) {
        // Keeping the current revision makes the surviving line context,
        // rather than incorrectly showing it as another removed line.
        expect(screen.queryByText("Deleted")).not.toBeInTheDocument();
        fireEvent.click(
          screen.getByRole("button", { name: /Show 1 line below/ }),
        );
        expect(screen.getAllByText("const surviving = true;")).toHaveLength(2);
      }
    },
  );

  it("preserves an expanded preview when background review status changes", () => {
    const props = {
      members: [units[0]] as never,
      index: 0,
      count: 1,
      fileSource: "const configuration = true;",
      onSelect: vi.fn(),
    };
    const { rerender } = render(<ReviewConceptFileCardPreview {...props} />);
    expect(screen.getByText("const configuration = true;")).toBeInTheDocument();
    rerender(
      <ReviewConceptFileCardPreview
        {...props}
        members={[{ ...units[0], status: "signed_off" }] as never}
      />,
    );
    expect(screen.getByText("const configuration = true;")).toBeInTheDocument();
  });

  it("keeps removed lines in a modified preview read-only instead of publishing to the head", () => {
    const onCommentLine = vi.fn();
    render(
      <ReviewConceptFileCardPreview
        members={
          [
            {
              ...units[0],
              changeType: "modified",
              startLine: 1,
              endLine: 1,
              source: "const kept = true;",
              previousSource: "const removed = true;\nconst kept = true;",
            },
          ] as never
        }
        index={0}
        count={1}
        previousFileSource={"const removed = true;\nconst kept = true;"}
        fileSource="const kept = true;"
        onSelect={vi.fn()}
        onCommentLine={onCommentLine}
      />,
    );
    expect(screen.getByText("const removed = true;")).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Open actions for deleted line 1" }),
    ).toBeNull();
    fireEvent.click(
      screen.getByRole("button", { name: "Open actions for current line 1" }),
    );
    expect(onCommentLine).toHaveBeenCalledWith("configuration", 1);
  });

  it("keeps a deleted member actionable when a modified member has the same fallback line", () => {
    const context = Array.from(
      { length: 19 },
      (_, index) => `// context ${index}`,
    );
    const onCommentLine = vi.fn();
    render(
      <ReviewConceptFileCardPreview
        members={
          [
            {
              ...units[0],
              id: "modified",
              stableKey: "a",
              changeType: "modified",
              startLine: 20,
              endLine: 20,
              source: "const kept = true;",
              previousSource: "const kept = true;",
            },
            {
              ...units[0],
              id: "removed",
              stableKey: "z",
              changeType: "deleted",
              startLine: 20,
              endLine: 20,
              source: "const removed = true;",
              previousSource: "const removed = true;",
            },
          ] as never
        }
        index={0}
        count={1}
        previousFileSource={[
          ...context,
          "const removed = true;",
          "const kept = true;",
        ].join("\n")}
        fileSource={[...context, "const kept = true;"].join("\n")}
        onSelect={vi.fn()}
        onCommentLine={onCommentLine}
      />,
    );
    fireEvent.click(
      screen.getByRole("button", { name: "Open actions for deleted line 20" }),
    );
    expect(onCommentLine).toHaveBeenCalledWith("removed", 20);
  });

  it("folds a SQL preview when its size arrives after the first paint", () => {
    const props = {
      members: [
        {
          ...units[0],
          path: "app/data/assets.sql",
          language: "sql",
          source: "",
        },
      ] as never,
      index: 0,
      count: 1,
      fileSource: "",
      onSelect: vi.fn(),
    };
    const { rerender } = render(<ReviewConceptFileCardPreview {...props} />);
    expect(screen.queryByRole("button", { name: "Show card" })).toBeNull();
    rerender(
      <ReviewConceptFileCardPreview {...props} fileSizeBytes={633 * 1024} />,
    );
    expect(
      screen.getByRole("button", { name: "Show card" }),
    ).toBeInTheDocument();
  });

  it("keeps an explicitly opened SQL preview open as metadata changes", async () => {
    const props = {
      members: [
        {
          ...units[0],
          path: "app/data/assets.sql",
          language: "sql",
          source: "",
        },
      ] as never,
      index: 0,
      count: 1,
      fileSource: "",
      onSelect: vi.fn(),
    };
    const { rerender } = render(
      <ReviewConceptFileCardPreview {...props} fileSizeBytes={633 * 1024} />,
    );
    await userEvent.click(screen.getByRole("button", { name: "Show card" }));
    rerender(
      <ReviewConceptFileCardPreview {...props} fileSizeBytes={634 * 1024} />,
    );
    expect(screen.queryByRole("button", { name: "Show card" })).toBeNull();
  });

  it("keeps one card per file without disturbing first-seen reading order", () => {
    const cards = conceptFileCardsInReadingOrder(units);

    expect(cards.map(({ path }) => path)).toEqual([
      "src/preview.ts",
      "src/other.ts",
    ]);
    expect(cards[0]?.members.map(({ id }) => id)).toEqual([
      "configuration",
      "main",
    ]);
  });

  it("can reorder concept cards to match the Files sidebar", () => {
    const cards = conceptFileCardsInReadingOrder([
      {
        path: "app/src/server/api/validators/user.ts",
        id: "schema",
      },
      {
        path: "app/src/server/api/routers/profile.ts",
        id: "router",
      },
    ]);

    expect(cards.map(({ path }) => path)).toEqual([
      "app/src/server/api/validators/user.ts",
      "app/src/server/api/routers/profile.ts",
    ]);
    expect(sortByReviewFileTreeOrder(cards).map(({ path }) => path)).toEqual([
      "app/src/server/api/routers/profile.ts",
      "app/src/server/api/validators/user.ts",
    ]);
  });

  it("gives nested units their own lines regardless of review order", () => {
    const parent = {
      id: "parent",
      stableKey: "parent",
      startLine: 727,
      endLine: 1066,
      previousSource: "header\nbody",
      previousStartByte: 0,
      status: "pending",
      changeType: "modified",
      relatedRanges: [
        {
          startLine: 727,
          endLine: 1066,
          previousStartLine: 727,
          previousEndLine: 1065,
        },
      ],
    };
    const child = {
      id: "child",
      stableKey: "child",
      startLine: 733,
      endLine: 740,
      status: "signed_off",
      signOffOrigin: "preserved",
      changeType: "modified",
      relatedRanges: [
        {
          startLine: 733,
          endLine: 740,
          previousStartLine: 733,
          previousEndLine: 739,
        },
      ],
    };
    for (const members of [
      [parent, child],
      [child, parent],
    ]) {
      expect(reviewCardMemberForLine(members as never, 735)?.id).toBe("child");
      expect(
        reviewCardMemberForLine(members as never, 735, "previous")?.id,
      ).toBe("child");
      expect(reviewCardMemberForLine(members as never, 845)?.id).toBe("parent");
    }
  });

  it("anchors the parent label to its own change after a reviewed nested hook", () => {
    const members = [
      {
        id: "parent",
        stableKey: "parent",
        startLine: 727,
        endLine: 1066,
        changeType: "modified",
      },
      {
        id: "hook",
        stableKey: "hook",
        startLine: 733,
        endLine: 733,
        changeType: "added",
      },
    ];
    const markers = reviewCardUnitMarkerLines(
      members as never,
      new Set([733, 845, 846, 847, 848]),
    );
    expect(markers.get("parent")).toBe(845);
    expect(markers.get("hook")).toBe(733);
    expect(markers.get("parent")).not.toBe(727);
  });

  it("keeps a parent marker on its own earlier change when it precedes the child", () => {
    const members = [
      {
        id: "parent",
        stableKey: "parent",
        startLine: 10,
        endLine: 100,
        changeType: "modified",
      },
      {
        id: "child",
        stableKey: "child",
        startLine: 30,
        endLine: 40,
        changeType: "modified",
      },
    ];
    expect(
      reviewCardUnitMarkerLines(members as never, new Set([35, 15])).get(
        "parent",
      ),
    ).toBe(15);
  });

  it("labels related import ranges without duplicating shared ownership", () => {
    const relatedRanges = [
      { startLine: 24, endLine: 24 },
      { startLine: 50, endLine: 110 },
      { startLine: 300, endLine: 320 },
    ];
    const first = {
      id: "a",
      stableKey: "a",
      startLine: 300,
      endLine: 320,
      changeType: "modified",
      relatedRanges,
    };
    const second = {
      id: "b",
      stableKey: "b",
      startLine: 400,
      endLine: 420,
      changeType: "modified",
      relatedRanges: [
        ...relatedRanges.slice(0, 2),
        { startLine: 400, endLine: 420 },
      ],
    };
    for (const members of [
      [first, second],
      [second, first],
    ]) {
      const markers = reviewCardUnitMarkers(
        members as never,
        new Set([24, 63, 101, 310, 410]),
      );
      expect(markers.get(24)?.map(({ member }) => member.id)).toEqual(["a"]);
      expect(markers.get(50)?.map(({ member }) => member.id)).toEqual(["a"]);
      expect(markers.get(300)?.map(({ member }) => member.id)).toEqual(["a"]);
      expect(markers.get(400)?.map(({ member }) => member.id)).toEqual(["b"]);
      expect(markers.get(50)?.[0]?.relatedRange).toEqual({
        startLine: 50,
        endLine: 110,
      });
    }
  });

  it.each([true, false])(
    "keeps import and declaration markers visible through folded context (wide=%s)",
    (wide) => {
      setViewportWide(wide);
      const previousLines = Array.from(
        { length: 80 },
        (_, index) => `// unchanged line ${index + 1}`,
      );
      previousLines[0] = 'import type { CombatStatName } from "./constants";';
      previousLines[24] = "import {";
      previousLines[41] = "  UserItem,";
      previousLines[44] = '} from "./schema";';
      previousLines[64] = "export function refreshProfile() {";
      previousLines[74] = "  return previousProfile;";
      previousLines[79] = "}";
      const currentLines = [...previousLines];
      currentLines[0] =
        'import type { CombatStatName, MasteryName } from "./constants";';
      currentLines[41] = "  UserQueue,";
      currentLines[74] = "  return queuedProfile;";
      const member = {
        id: "profile",
        stableKey: "profile",
        name: "refreshProfile",
        path: "profile.ts",
        kind: "function",
        language: "typescript",
        startLine: 65,
        endLine: 80,
        changeType: "modified",
        changedLineCount: 6,
        status: "changed",
        revisionState: "updated",
        relatedRanges: [
          {
            startLine: 1,
            endLine: 1,
            previousStartLine: 1,
            previousEndLine: 1,
          },
          {
            startLine: 25,
            endLine: 45,
            previousStartLine: 25,
            previousEndLine: 45,
          },
          {
            startLine: 65,
            endLine: 80,
            previousStartLine: 65,
            previousEndLine: 80,
          },
        ],
      };
      render(
        <ReviewConceptFileCardPreview
          members={[member] as never}
          index={0}
          count={1}
          fileSource={currentLines.join("\n")}
          previousFileSource={previousLines.join("\n")}
          onSelect={vi.fn()}
        />,
      );
      expect(screen.getAllByText("refreshProfile")).toHaveLength(3);
      expect(screen.getAllByText("Related changes")).toHaveLength(2);
      expect(screen.getByText("L25–45")).toBeInTheDocument();
      expect(screen.getByText("L65–80")).toBeInTheDocument();
      expect(screen.getAllByText("Not reviewed")).toHaveLength(3);
      expect(
        screen.getAllByText(/unchanged lines hidden/).length,
      ).toBeGreaterThan(0);
    },
  );

  it("leaves the gap between two atomic members unowned", () => {
    const sameFile = [units[0], units[2]] as never;

    expect(reviewCardMemberForLine(sameFile, 3)).toBeUndefined();
    expect(reviewCardMemberForLine(sameFile, 5)?.id).toBe("main");
  });

  it("renders one card, dims intervening context, and routes comments to its owner", async () => {
    const onCommentLine = vi.fn();
    render(
      <ReviewConceptFileCardPreview
        members={[units[0], units[2]] as never}
        index={0}
        count={2}
        diffVisible={false}
        fileSource={[
          "// setup",
          "const configuration = true;",
          "const contextA = true;",
          "const contextB = true;",
          "const main = true;",
        ].join("\n")}
        onSelect={vi.fn()}
        onCommentLine={onCommentLine}
      />,
    );

    expect(screen.getByRole("article")).toHaveTextContent(
      "Reviewing 2 individual units in this card",
    );
    expect(screen.getByRole("article")).toHaveTextContent(
      "const contextA = true;",
    );
    expect(
      screen.getByText("const contextA = true;").closest("div"),
    ).toHaveClass("opacity-45");
    expect(
      screen.queryByRole("button", {
        name: "Open actions for line 3 of configuration",
      }),
    ).not.toBeInTheDocument();

    await userEvent.click(
      screen.getByRole("button", {
        name: "Open actions for line 5 of main",
      }),
    );
    expect(onCommentLine).toHaveBeenCalledWith("main", 5);
  });

  it("shows the same side-by-side diff the selected card uses", async () => {
    const onCommentLine = vi.fn();
    render(
      <ReviewConceptFileCardPreview
        members={
          [
            {
              ...units[0],
              changeType: "modified",
              previousSource: "const configuration = false;",
              source: "const configuration = true;",
            },
          ] as never
        }
        index={0}
        count={2}
        previousFileSource={["// setup", "const configuration = false;"].join(
          "\n",
        )}
        fileSource={["// setup", "const configuration = true;"].join("\n")}
        onSelect={vi.fn()}
        onCommentLine={onCommentLine}
      />,
    );

    const diff = screen.getByRole("region", { name: "Side-by-side code diff" });
    expect(diff).toHaveTextContent("const configuration = false;");
    expect(diff).toHaveTextContent("const configuration = true;");
    expect(
      screen.queryByRole("button", {
        name: "Open actions for line 2 of configuration",
      }),
    ).not.toBeInTheDocument();

    const [commentButton] = screen.getAllByRole("button", {
      name: "Open actions for current line 2",
    });
    if (!commentButton) throw new Error("Expected a current-line action");
    await userEvent.click(commentButton);
    expect(onCommentLine).toHaveBeenCalledWith("configuration", 2);
    expect(document.getElementById("review-line-2")).toBeNull();
  });

  it("marks a commented neighbor line with the poster's avatar", async () => {
    const onOpenLineComment = vi.fn();
    render(
      <ReviewConceptFileCardPreview
        members={
          [
            {
              ...units[0],
              changeType: "modified",
              previousSource: "const configuration = false;",
              source: "const configuration = true;",
            },
          ] as never
        }
        index={0}
        count={2}
        previousFileSource={["// setup", "const configuration = false;"].join(
          "\n",
        )}
        fileSource={["// setup", "const configuration = true;"].join("\n")}
        onSelect={vi.fn()}
        onOpenLineComment={onOpenLineComment}
        commentThreads={[
          {
            comments: [
              {
                author: "ada",
                authorAvatarUrl: "https://avatars.example/ada.png",
              },
            ],
            externalId: "thread-ada",
            line: 2,
            side: "right",
            status: "resolved",
          },
        ]}
      />,
    );

    await userEvent.click(
      screen.getByRole("button", {
        name: "Open resolved comment by ada",
      }),
    );
    expect(onOpenLineComment).toHaveBeenCalledWith("thread-ada");
  });

  it("requests and mounts a file preview only when it approaches the viewport", () => {
    let report: IntersectionObserverCallback | undefined;
    vi.stubGlobal(
      "IntersectionObserver",
      class {
        /** Captures visibility transitions for this preview. */
        constructor(callback: IntersectionObserverCallback) {
          report = callback;
        }
        /** Waits for the test to report visibility. */
        observe() {}
        /** Releases the observer at unmount. */
        disconnect() {}
      },
    );
    onTestFinished(() => {
      vi.unstubAllGlobals();
    });
    const onSourceNeeded = vi.fn().mockResolvedValue(undefined);
    render(
      <ReviewConceptFileCardPreview
        members={[{ ...units[0], startLine: 1, endLine: 1 }] as never}
        index={0}
        count={1}
        diffVisible={false}
        fileSource="const visiblePreview = true;"
        onSelect={vi.fn()}
        onSourceNeeded={onSourceNeeded}
      />,
    );
    expect(onSourceNeeded).not.toHaveBeenCalled();
    expect(
      screen.queryByText("const visiblePreview = true;"),
    ).not.toBeInTheDocument();
    act(() =>
      report?.(
        [{ isIntersecting: true } as IntersectionObserverEntry],
        {} as IntersectionObserver,
      ),
    );
    expect(onSourceNeeded).toHaveBeenCalledWith(units[0]?.path, "preview");
    expect(
      screen.getByText("const visiblePreview = true;"),
    ).toBeInTheDocument();
    const height = vi
      .spyOn(HTMLElement.prototype, "getBoundingClientRect")
      .mockReturnValue({ height: 1200 } as DOMRect);
    act(() =>
      report?.(
        [{ isIntersecting: false } as IntersectionObserverEntry],
        {} as IntersectionObserver,
      ),
    );
    expect(
      screen.queryByText("const visiblePreview = true;"),
    ).not.toBeInTheDocument();
    expect(
      document.querySelector('[aria-hidden="true"][style*="1200px"]'),
    ).not.toBeNull();
    height.mockRestore();
  });

  it("mounts only the leading rows of a file card longer than a window", () => {
    vi.stubGlobal(
      "IntersectionObserver",
      class {
        /** Retains the observer callback for the article entering the viewport. */
        constructor(private callback: IntersectionObserverCallback) {}
        /** Exposes the card while leaving its later row windows unmounted. */
        observe(element: Element) {
          if (element.tagName === "ARTICLE")
            this.callback(
              [
                {
                  isIntersecting: true,
                  target: element,
                } as IntersectionObserverEntry,
              ],
              this as unknown as IntersectionObserver,
            );
        }

        /** Ignores teardown: nothing was ever reported. */
        disconnect() {}
      },
    );
    onTestFinished(() => {
      vi.unstubAllGlobals();
    });
    const member = {
      ...units[0],
      id: "long",
      name: "long",
      startLine: 1,
      endLine: 600,
    };
    render(
      <ReviewConceptFileCardPreview
        members={[member] as never}
        index={0}
        count={1}
        diffVisible={false}
        fileSource={Array.from(
          { length: 600 },
          (_, index) => `const line${index + 1} = true;`,
        ).join("\n")}
        onSelect={vi.fn()}
      />,
    );

    expect(screen.getByText("const line1 = true;")).toBeInTheDocument();
    expect(screen.getByText("const line200 = true;")).toBeInTheDocument();
    expect(screen.queryByText("const line201 = true;")).not.toBeInTheDocument();
  });

  it("keeps member line numbers accurate without hydrated file context", async () => {
    const onCommentLine = vi.fn();
    render(
      <ReviewConceptFileCardPreview
        members={[units[0], units[2]] as never}
        index={0}
        count={1}
        fileSource=""
        onSelect={vi.fn()}
        onCommentLine={onCommentLine}
      />,
    );

    expect(
      screen.getByRole("button", {
        name: "Open actions for line 2 of configuration",
      }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", {
        name: "Open actions for line 5 of main",
      }),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole("button", {
        name: "Open actions for line 3 of configuration",
      }),
    ).not.toBeInTheDocument();

    await userEvent.click(
      screen.getByRole("button", {
        name: "Open actions for line 5 of main",
      }),
    );
    expect(onCommentLine).toHaveBeenCalledWith("main", 5);
  });

  it("opens a signed-off file card closed and leaves an unreviewed one open", () => {
    const highlight = vi.mocked(useHighlightedSource);
    highlight.mockClear();
    render(
      <ReviewConceptFileCardPreview
        members={[{ ...units[0], status: "signed_off" }] as never}
        index={0}
        count={1}
        fileSource={["// setup", "const configuration = true;"].join("\n")}
        onSelect={vi.fn()}
      />,
    );

    expect(screen.getByText("Reviewed")).toBeInTheDocument();
    expect(screen.getByRole("article")).not.toHaveTextContent(
      "const configuration = true;",
    );
    expect(screen.getByText(/Folded after review/)).toBeInTheDocument();
    expect(highlight).not.toHaveBeenCalled();

    cleanup();
    highlight.mockClear();
    render(
      <ReviewConceptFileCardPreview
        members={[units[0]] as never}
        index={0}
        count={1}
        fileSource={["// setup", "const configuration = true;"].join("\n")}
        onSelect={vi.fn()}
      />,
    );

    expect(screen.getByRole("article")).toHaveTextContent(
      "const configuration = true;",
    );
    expect(highlight).toHaveBeenCalled();
  });

  it("keeps the selected card frame around a hidden source notice", () => {
    render(
      <ReviewFileCardSourcePlaceholder
        framed
        language="json"
        lineCount={812}
        onShow={vi.fn()}
        path="values.schema.json"
        reviewed={false}
      />,
    );

    const frame = screen
      .getByRole("button", { name: "Show file" })
      .closest("div");
    expect(frame).toHaveClass(
      "rounded-b-xl",
      "border-x",
      "border-b",
      "border-line",
    );
    expect(frame).toHaveTextContent("812 lines of json hidden");
  });

  it("keeps a card open when a new unit arrives after older units were signed off", () => {
    render(
      <ReviewConceptFileCardPreview
        members={
          [
            { ...units[0], status: "signed_off", revisionState: "unchanged" },
            { ...units[2], status: "pending", revisionState: "new" },
          ] as never
        }
        index={0}
        count={1}
        fileSource={[
          "// setup",
          "const configuration = true;",
          "const contextA = true;",
          "const contextB = true;",
          "const main = true;",
        ].join("\n")}
        onSelect={vi.fn()}
      />,
    );

    expect(
      screen.getByText("Reviewed").closest("[data-review-unit-start]"),
    ).not.toBeNull();
    expect(
      screen.getByText("Not reviewed").closest("[data-review-unit-start]"),
    ).not.toBeNull();
    expect(screen.getByRole("article")).toHaveTextContent("const main = true;");
    expect(screen.queryByText(/Folded after review/)).not.toBeInTheDocument();
  });

  it("shows a small JSON change even when its review unit spans a large file", () => {
    const fileSource = [
      "{",
      ...Array.from(
        { length: 78 },
        (_, index) => `  "row_${index}": ${index},`,
      ),
      '  "changed": true',
      "}",
    ].join("\n");
    render(
      <ReviewConceptFileCardPreview
        members={
          [
            {
              id: "config",
              path: "package.json",
              name: "package.json",
              changedLineCount: 1,
              changeType: "modified",
              previousSource: fileSource.replace("true", "false"),
              source: fileSource,
              startLine: 1,
              endLine: 81,
              language: "json",
              kind: "module",
              status: "pending",
            },
          ] as never
        }
        index={0}
        count={1}
        fileSource={fileSource}
        itemLabel="File"
        onSelect={vi.fn()}
      />,
    );

    expect(screen.getByRole("article")).toHaveTextContent('"changed": true');
    expect(screen.queryByText(/lines of json hidden/)).not.toBeInTheDocument();
  });

  it("hides a large JSON card until the reviewer asks to see it", async () => {
    const highlight = vi.mocked(useHighlightedSource);
    highlight.mockClear();
    const jsonLines = Array.from(
      { length: 80 },
      (_, index) => `  "row_${index}": ${index},`,
    );
    const fileSource = ["{", ...jsonLines, "}"].join("\n");
    render(
      <ReviewConceptFileCardPreview
        members={
          [
            {
              id: "snapshot",
              path: "app/drizzle/migrations/meta/0039_snapshot.json",
              name: "0039_snapshot.json",
              changedLineCount: 82,
              changeType: "added",
              previousSource: null,
              source: fileSource,
              startLine: 1,
              endLine: 82,
              language: "json",
              kind: "module",
              status: "pending",
            },
          ] as never
        }
        index={0}
        count={1}
        fileSource={fileSource}
        itemLabel="File"
        onSelect={vi.fn()}
      />,
    );

    expect(screen.getByText("82 lines of json hidden")).toBeInTheDocument();
    expect(
      screen.getByText(/Hidden so the review stays responsive/),
    ).toBeInTheDocument();
    expect(
      screen.getByText(
        /Reviewing 1 individual unit in this file · 82 changed lines/,
      ),
    ).toBeInTheDocument();
    expect(
      screen.getByTitle("Estimated file size from review source"),
    ).toHaveTextContent(/~\d+ KB/);
    expect(highlight).not.toHaveBeenCalled();

    await userEvent.click(screen.getByRole("button", { name: "Show file" }));
    expect(screen.getByRole("article")).toHaveTextContent('"row_0": 0');
    expect(highlight).toHaveBeenCalled();
  });

  it("hides a large one-line JSON file until the reviewer asks to see it", () => {
    const highlight = vi.mocked(useHighlightedSource);
    highlight.mockClear();
    const fileSource = `{"blob":"${"x".repeat(HEAVY_DATA_SOURCE_BYTES)}"}`;
    render(
      <ReviewConceptFileCardPreview
        members={
          [
            {
              id: "blob",
              path: "generated/blob.json",
              name: "blob.json",
              changedLineCount: 1,
              changeType: "added",
              previousSource: null,
              source: fileSource,
              startLine: 1,
              endLine: 1,
              language: "json",
              kind: "module",
              status: "pending",
            },
          ] as never
        }
        index={0}
        count={1}
        fileSource={fileSource}
        itemLabel="File"
        onSelect={vi.fn()}
      />,
    );

    expect(screen.getByText("1 line of json hidden")).toBeInTheDocument();
    expect(
      screen.getByText(/Hidden so the review stays responsive/),
    ).toBeInTheDocument();
    expect(highlight).not.toHaveBeenCalled();
  });

  it("renders notebook cards and restores JSON diffs in Raw", async () => {
    const fileSource = JSON.stringify({
      nbformat: 4,
      cells: [{ cell_type: "markdown", source: "# Notebook result" }],
    });
    const members = [
      {
        id: "notebook",
        path: "analysis.ipynb",
        name: "analysis.ipynb",
        changedLineCount: 1,
        changeType: "added",
        source: fileSource,
        startLine: 1,
        endLine: 1,
        language: "json",
        kind: "module",
        status: "pending",
      },
    ] as never;
    const { rerender } = render(
      <ReviewConceptFileCardPreview
        members={members}
        index={0}
        count={1}
        fileSource={fileSource}
        itemLabel="File"
        onSelect={vi.fn()}
      />,
    );
    await waitFor(
      () =>
        expect(
          screen.getByRole("heading", { name: "Notebook result" }),
        ).toBeVisible(),
      { timeout: 5_000 },
    );
    expect(
      screen.queryByRole("region", { name: "Added code diff" }),
    ).toBeNull();
    rerender(
      <ReviewConceptFileCardPreview
        members={members}
        index={0}
        count={1}
        fileSource={fileSource}
        markdownView="raw"
        itemLabel="File"
        onSelect={vi.fn()}
      />,
    );
    expect(
      screen.queryByRole("heading", { name: "Notebook result" }),
    ).toBeNull();
    expect(
      screen.getByRole("region", { name: "Added code diff" }),
    ).toBeVisible();
  });

  it.each(["# Surviving content", ""])(
    "keeps the current Markdown revision %j when its only reviewed unit was deleted",
    async (fileSource) => {
      render(
        <ReviewConceptFileCardPreview
          members={
            [
              {
                ...units[0],
                path: "README.md",
                language: "markdown",
                changeType: "deleted",
                source: "# Removed content",
                previousSource: "# Removed content",
                startLine: 1,
                endLine: 1,
              },
            ] as never
          }
          index={0}
          count={1}
          fileSource={fileSource}
          previousFileSource="# Removed content"
          onSelect={vi.fn()}
        />,
      );

      await waitFor(
        () => {
          if (fileSource) {
            expect(
              screen.getByRole("button", { name: "Compare Markdown" }),
            ).toHaveAttribute("aria-pressed", "true");
            expect(
              screen.getByRole("heading", { name: "Surviving content" }),
            ).toBeVisible();
          } else {
            expect(
              screen.getByRole("button", { name: "Previous Markdown" }),
            ).toHaveAttribute("aria-pressed", "true");
            expect(
              screen.queryByRole("button", { name: "Current Markdown" }),
            ).not.toBeInTheDocument();
          }
        },
        { timeout: 5_000 },
      );
      expect(
        screen.queryByText("This file is deleted"),
      ).not.toBeInTheDocument();
    },
  );

  it("renders Markdown neighbor cards as a document until Raw is chosen", async () => {
    const highlight = vi.mocked(useHighlightedSource);
    highlight.mockClear();
    render(
      <ReviewConceptFileCardPreview
        members={
          [
            {
              id: "readme",
              path: "README.md",
              name: "README.md",
              changedLineCount: 2,
              changeType: "modified",
              previousSource: ["# Old pond", "", "Ducks."].join("\n"),
              source: ["# ReviewDuck", "", "Read the **docs**."].join("\n"),
              startLine: 1,
              endLine: 3,
              language: "markdown",
              kind: "module",
              status: "pending",
            },
          ] as never
        }
        index={0}
        count={1}
        previousFileSource={["# Old pond", "", "Ducks."].join("\n")}
        fileSource={["# ReviewDuck", "", "Read the **docs**."].join("\n")}
        itemLabel="File"
        onSelect={vi.fn()}
      />,
    );

    // The Markdown preview loads dynamically; parallel suite runs can need
    // longer than Testing Library's default one-second import window.
    await waitFor(
      () => {
        expect(
          screen.getByRole("button", { name: "Compare Markdown" }),
        ).toHaveAttribute("aria-pressed", "true");
      },
      { timeout: 5_000 },
    );
    await waitFor(() => {
      expect(
        screen.getAllByRole("heading", { name: "ReviewDuck" }),
      ).not.toHaveLength(0);
    });
    expect(highlight).not.toHaveBeenCalled();
    expect(
      screen.queryByRole("region", { name: "Side-by-side code diff" }),
    ).not.toBeInTheDocument();

    cleanup();
    highlight.mockClear();
    render(
      <ReviewConceptFileCardPreview
        members={
          [
            {
              id: "readme",
              path: "README.md",
              name: "README.md",
              changedLineCount: 2,
              changeType: "modified",
              previousSource: ["# Old pond", "", "Ducks."].join("\n"),
              source: ["# ReviewDuck", "", "Read the **docs**."].join("\n"),
              startLine: 1,
              endLine: 3,
              language: "markdown",
              kind: "module",
              status: "pending",
            },
          ] as never
        }
        index={0}
        count={1}
        previousFileSource={["# Old pond", "", "Ducks."].join("\n")}
        fileSource={["# ReviewDuck", "", "Read the **docs**."].join("\n")}
        markdownView="raw"
        itemLabel="File"
        onSelect={vi.fn()}
      />,
    );

    expect(
      screen.getByRole("region", { name: "Side-by-side code diff" }),
    ).toBeVisible();
    expect(
      screen.queryByRole("heading", { name: "ReviewDuck" }),
    ).not.toBeInTheDocument();
  });

  it("lets the reviewer fold a file card back up after opening it", async () => {
    render(
      <ReviewConceptFileCardPreview
        members={[{ ...units[0], status: "signed_off" }] as never}
        index={0}
        count={1}
        fileSource={["// setup", "const configuration = true;"].join("\n")}
        onSelect={vi.fn()}
      />,
    );

    await userEvent.click(
      screen.getByRole("button", { name: "Expand preview.ts" }),
    );
    expect(screen.getByRole("article")).toHaveTextContent(
      "const configuration = true;",
    );

    await userEvent.click(
      screen.getByRole("button", { name: "Collapse preview.ts" }),
    );
    expect(screen.getByRole("article")).not.toHaveTextContent(
      "const configuration = true;",
    );
  });
});

describe("conceptMembersInReadingOrder", () => {
  it("sinks the signed-off members below the work that remains", () => {
    const members = [
      { id: "a", status: "signed_off" },
      { id: "b", status: "pending" },
      { id: "c", status: "signed_off" },
      { id: "d", status: "changed" },
    ];

    expect(conceptMembersInReadingOrder(members).map(({ id }) => id)).toEqual([
      "b",
      "d",
      "a",
      "c",
    ]);
  });

  it("keeps dependency order inside each group", () => {
    // Members arrive in the order they must be read, and a reviewer follows a
    // dependency before its caller, so reordering within a group would break
    // the reading the concept was built to give.
    const members = [
      { id: "a", status: "pending" },
      { id: "b", status: "waiting" },
      { id: "c", status: "partial" },
    ];

    expect(conceptMembersInReadingOrder(members).map(({ id }) => id)).toEqual([
      "a",
      "b",
      "c",
    ]);
  });

  it("leaves the caller's array untouched", () => {
    const members = [
      { id: "a", status: "signed_off" },
      { id: "b", status: "pending" },
    ];

    conceptMembersInReadingOrder(members);

    expect(members.map(({ id }) => id)).toEqual(["a", "b"]);
  });
});

/** Places measurable review line anchors for the drag gesture tests. */
function renderDraggableReviewLines(
  placements: readonly { line: number; top: number }[],
) {
  let measureCount = 0;
  const elements = placements.map(({ line, top }) => {
    const element = document.createElement("span");
    element.id = `review-line-${line}`;
    element.getBoundingClientRect = () => {
      measureCount += 1;
      return { top, height: 20 } as DOMRect;
    };
    document.body.append(element);
    return element;
  });
  return {
    cleanup: () => {
      for (const element of elements) element.remove();
    },
    measureCount: () => measureCount,
  };
}

/** Runs the animation frame the drag preview coalesces its updates into. */
async function flushAnimationFrame() {
  await act(
    () =>
      new Promise<void>((resolve) => requestAnimationFrame(() => resolve())),
  );
}

describe("InlineLineActionChooser", () => {
  it("makes the provider boundary explicit before opening either composer", async () => {
    const comment = vi.fn();
    const ask = vi.fn();
    const user = userEvent.setup();
    render(
      <InlineLineActionChooser
        canAsk
        line={42}
        path="src/server/queue.ts"
        provider="github"
        onAskAi={ask}
        onCancel={vi.fn()}
        onComment={comment}
      />,
    );

    expect(screen.getByText(/Published immediately to GitHub/)).toBeVisible();
    expect(screen.getByText(/conversation stays in ReviewDuck/i)).toBeVisible();
    expect(
      screen.getByRole("button", { name: /Post review comment/ }),
    ).toHaveFocus();

    await user.click(
      screen.getByRole("button", { name: /Post review comment/ }),
    );
    expect(comment).toHaveBeenCalledOnce();
    expect(ask).not.toHaveBeenCalled();

    await user.click(screen.getByRole("button", { name: /Ask AI/ }));
    expect(ask).toHaveBeenCalledOnce();
  });

  it("explains why AI is unavailable without hiding the provider option", () => {
    render(
      <InlineLineActionChooser
        canAsk={false}
        line={9}
        path="src/index.ts"
        provider="gitlab"
        onAskAi={vi.fn()}
        onCancel={vi.fn()}
        onComment={vi.fn()}
      />,
    );

    expect(
      screen.getByRole("button", { name: /Post review comment/ }),
    ).toBeEnabled();
    expect(screen.getByRole("button", { name: /Ask AI/ })).toBeDisabled();
    expect(screen.getByText(/Enable AI assistance/)).toBeVisible();
  });

  it("selects either destination with the modified number shortcuts", () => {
    const comment = vi.fn();
    const ask = vi.fn();
    render(
      <InlineLineActionChooser
        canAsk
        line={42}
        path="src/server/queue.ts"
        provider="github"
        onAskAi={ask}
        onCancel={vi.fn()}
        onComment={comment}
      />,
    );

    fireEvent.keyDown(window, {
      code: "Digit1",
      key: "1",
      metaKey: true,
    });
    fireEvent.keyDown(window, {
      code: "Digit2",
      ctrlKey: true,
      key: "2",
    });

    expect(comment).toHaveBeenCalledOnce();
    expect(ask).toHaveBeenCalledOnce();
  });

  it("cancels on Escape without also reaching the workspace", async () => {
    const cancel = vi.fn();
    const workspaceEscape = vi.fn();
    const user = userEvent.setup();
    document.addEventListener("keydown", workspaceEscape);
    try {
      render(
        <InlineLineActionChooser
          canAsk
          line={42}
          path="src/server/queue.ts"
          provider="github"
          onAskAi={vi.fn()}
          onCancel={cancel}
          onComment={vi.fn()}
        />,
      );

      await user.keyboard("{Escape}");

      expect(cancel).toHaveBeenCalledOnce();
      expect(workspaceEscape).not.toHaveBeenCalled();
    } finally {
      document.removeEventListener("keydown", workspaceEscape);
    }
  });

  it("cancels on Escape when the originating line kept focus", () => {
    const cancel = vi.fn();
    const workspaceEscape = vi.fn();
    render(
      <div>
        <button type="button" id="review-line-42">
          42
        </button>
        <InlineLineActionChooser
          canAsk
          line={42}
          path="src/server/queue.ts"
          provider="github"
          onAskAi={vi.fn()}
          onCancel={cancel}
          onComment={vi.fn()}
        />
      </div>,
    );
    screen.getByRole("button", { name: "42" }).focus();
    document.addEventListener("keydown", workspaceEscape);
    try {
      fireEvent.keyDown(document.activeElement as HTMLElement, {
        key: "Escape",
      });

      expect(cancel).toHaveBeenCalledOnce();
      expect(workspaceEscape).not.toHaveBeenCalled();
    } finally {
      document.removeEventListener("keydown", workspaceEscape);
    }
  });

  it("cancels on Escape after focus returns to the page", () => {
    const cancel = vi.fn();
    const workspaceEscape = vi.fn();
    render(
      <InlineLineActionChooser
        canAsk
        line={42}
        path="src/server/queue.ts"
        provider="github"
        onAskAi={vi.fn()}
        onCancel={cancel}
        onComment={vi.fn()}
      />,
    );
    (document.activeElement as HTMLElement).blur();
    document.addEventListener("keydown", workspaceEscape);
    try {
      fireEvent.keyDown(document.body, { key: "Escape" });

      expect(cancel).toHaveBeenCalledOnce();
      expect(workspaceEscape).not.toHaveBeenCalled();
    } finally {
      document.removeEventListener("keydown", workspaceEscape);
    }
  });

  it("leaves Escape to an open menu that holds focus", async () => {
    const cancel = vi.fn();
    const user = userEvent.setup();
    render(
      <div>
        <ReviewHeaderMenu
          items={[
            {
              id: "theme",
              label: "Use dark theme",
              icon: null,
              onSelect: vi.fn(),
            },
          ]}
        />
        <InlineLineActionChooser
          canAsk
          line={42}
          path="src/server/queue.ts"
          provider="github"
          onAskAi={vi.fn()}
          onCancel={cancel}
          onComment={vi.fn()}
        />
      </div>,
    );
    await user.click(
      screen.getByRole("button", { name: "More review actions" }),
    );
    expect(
      screen.getByRole("menuitem", { name: "Use dark theme" }),
    ).toHaveFocus();

    await user.keyboard("{Escape}");

    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
    expect(cancel).not.toHaveBeenCalled();
  });

  it("leaves Escape to an unrelated input the reviewer is editing", () => {
    const cancel = vi.fn();
    render(
      <div>
        <input aria-label="Filter review path" />
        <InlineLineActionChooser
          canAsk
          line={42}
          path="src/server/queue.ts"
          provider="github"
          onAskAi={vi.fn()}
          onCancel={cancel}
          onComment={vi.fn()}
        />
      </div>,
    );
    const filter = screen.getByRole("textbox", { name: "Filter review path" });
    filter.focus();
    fireEvent.keyDown(filter, { key: "Escape" });

    expect(cancel).not.toHaveBeenCalled();
  });

  it("does not invoke the disabled AI option from its shortcut", () => {
    const ask = vi.fn();
    render(
      <InlineLineActionChooser
        canAsk={false}
        line={9}
        path="src/index.ts"
        provider="gitlab"
        onAskAi={ask}
        onCancel={vi.fn()}
        onComment={vi.fn()}
      />,
    );

    fireEvent.keyDown(window, { code: "Digit2", key: "2", metaKey: true });

    expect(ask).not.toHaveBeenCalled();
  });
});

describe("InlineCommentComposer", () => {
  it("keeps typing inside the composer and reports the draft upward", async () => {
    const change = vi.fn();
    const post = vi.fn();
    const user = userEvent.setup();
    render(
      <InlineCommentComposer
        initialDraft=""
        line={42}
        path="src/server/queue.ts"
        pending={false}
        posting={false}
        provider="github"
        onCancel={vi.fn()}
        onDraftChange={change}
        onPost={post}
      />,
    );

    const input = screen.getByPlaceholderText(
      "Write an inline GitHub comment\u2026",
    );
    expect(input).toHaveFocus();
    await user.type(input, "Guard");

    expect(input).toHaveValue("Guard");
    expect(change).toHaveBeenLastCalledWith("Guard");
    await user.click(screen.getByRole("button", { name: /Post to GitHub/ }));
    expect(post).toHaveBeenCalledWith("Guard");
  });

  it("reveals the whole composer again once its size settles", () => {
    const scrollIntoView = vi.fn();
    const original = HTMLElement.prototype.scrollIntoView;
    HTMLElement.prototype.scrollIntoView = scrollIntoView;
    let resized: ResizeObserverCallback | undefined;
    vi.stubGlobal(
      "ResizeObserver",
      class {
        /** Keeps the callback so the test can report a settled size. */
        constructor(callback: ResizeObserverCallback) {
          resized = callback;
        }

        /** Ignores observation; the test reports sizes by hand. */
        observe() {}

        /** Ignores teardown; the test reports sizes by hand. */
        disconnect() {}
      },
    );
    onTestFinished(() => {
      HTMLElement.prototype.scrollIntoView = original;
      vi.unstubAllGlobals();
    });
    render(
      <InlineCommentComposer
        initialDraft=""
        line={42}
        path="src/server/queue.ts"
        pending={false}
        posting={false}
        provider="github"
        onCancel={vi.fn()}
        onDraftChange={vi.fn()}
        onPost={vi.fn()}
      />,
    );
    const card = screen
      .getByPlaceholderText("Write an inline GitHub comment\u2026")
      .closest(".rounded-xl");

    expect(scrollIntoView).toHaveBeenCalledWith({ block: "nearest" });
    expect(scrollIntoView.mock.instances[0]).toBe(card);
    resized?.([], {} as ResizeObserver);
    expect(scrollIntoView).toHaveBeenCalledTimes(2);
  });

  it("starts from the draft it was handed and posts it with the shortcut", async () => {
    const post = vi.fn();
    const user = userEvent.setup();
    render(
      <InlineCommentComposer
        initialDraft="**Unbounded retry**"
        line={42}
        path="src/server/queue.ts"
        pending={false}
        posting={false}
        provider="gitlab"
        onCancel={vi.fn()}
        onDraftChange={vi.fn()}
        onPost={post}
      />,
    );

    const input = screen.getByPlaceholderText(
      "Write an inline GitLab comment\u2026",
    );
    expect(input).toHaveValue("**Unbounded retry**");
    await user.keyboard("{Meta>}{Enter}{/Meta}");

    expect(post).toHaveBeenCalledWith("**Unbounded retry**");
  });

  it("cancels on Escape and blocks posting while a comment is in flight", async () => {
    const cancel = vi.fn();
    const post = vi.fn();
    const user = userEvent.setup();
    render(
      <InlineCommentComposer
        initialDraft="Guard"
        line={42}
        path="src/server/queue.ts"
        pending
        posting
        provider="azure_devops"
        onCancel={cancel}
        onDraftChange={vi.fn()}
        onPost={post}
      />,
    );

    expect(
      screen.getByRole("button", { name: /Posting\u2026/ }),
    ).toBeDisabled();
    await user.keyboard("{Meta>}{Enter}{/Meta}");
    expect(post).not.toHaveBeenCalled();

    screen.getByRole("button", { name: "Close" }).focus();
    await user.keyboard("{Escape}");
    expect(cancel).toHaveBeenCalledOnce();
  });

  it("keeps a closed draft and discards it only on request", async () => {
    const cancel = vi.fn();
    const discard = vi.fn();
    const user = userEvent.setup();
    const { rerender } = render(
      <InlineCommentComposer
        initialDraft=""
        line={42}
        path="src/server/queue.ts"
        pending={false}
        posting={false}
        provider="github"
        onCancel={cancel}
        onDiscard={discard}
        onDraftChange={vi.fn()}
        onPost={vi.fn()}
      />,
    );
    expect(screen.getByRole("button", { name: "Cancel" })).toBeVisible();
    expect(screen.queryByRole("button", { name: "Discard" })).toBeNull();
    expect(
      screen.getByText(/Attach images on GitHub and paste their link\./),
    ).toBeVisible();

    rerender(
      <InlineCommentComposer
        key="draft"
        initialDraft="Guard the retry"
        line={42}
        path="src/server/queue.ts"
        pending={false}
        posting={false}
        provider="github"
        onCancel={cancel}
        onDiscard={discard}
        onDraftChange={vi.fn()}
        onPost={vi.fn()}
      />,
    );
    expect(screen.getByText(/Esc closes and keeps the draft/)).toBeVisible();
    await user.click(screen.getByRole("button", { name: "Discard" }));
    expect(discard).toHaveBeenCalledOnce();
    expect(cancel).not.toHaveBeenCalled();
  });

  it("cancels on Escape after focus returns to the page", () => {
    const cancel = vi.fn();
    const workspaceEscape = vi.fn();
    render(
      <InlineCommentComposer
        initialDraft="Guard"
        line={42}
        path="src/server/queue.ts"
        pending={false}
        posting={false}
        provider="github"
        onCancel={cancel}
        onDraftChange={vi.fn()}
        onPost={vi.fn()}
      />,
    );
    (document.activeElement as HTMLElement).blur();
    document.addEventListener("keydown", workspaceEscape);
    try {
      fireEvent.keyDown(document.body, { key: "Escape" });

      expect(cancel).toHaveBeenCalledOnce();
      expect(workspaceEscape).not.toHaveBeenCalled();
    } finally {
      document.removeEventListener("keydown", workspaceEscape);
    }
  });
});

describe("InlineLineActionSurface", () => {
  it("opens the provider composer without asking the parent to remount", async () => {
    const user = userEvent.setup();
    const parentRender = vi.fn();
    /** Counts parent renders so the line-action composer must stay local. */
    function Harness() {
      parentRender();
      return (
        <InlineLineActionSurface
          canAsk
          initialDraft=""
          line={42}
          path="src/server/queue.ts"
          pending={false}
          posting={false}
          provider="github"
          onAskAi={vi.fn()}
          onCancel={vi.fn()}
          onDraftChange={vi.fn()}
          onPost={vi.fn()}
        />
      );
    }

    render(<Harness />);
    expect(parentRender).toHaveBeenCalledTimes(1);

    await user.click(
      screen.getByRole("button", { name: /Post review comment/ }),
    );

    expect(
      screen.getByPlaceholderText("Write an inline GitHub comment\u2026"),
    ).toBeVisible();
    expect(parentRender).toHaveBeenCalledTimes(1);
  });

  it("switches to the provider composer when AI turns out unavailable", () => {
    /** Renders the surface for one AI readiness answer. */
    const surface = (aiAvailable: boolean) => (
      <InlineLineActionSurface
        aiAvailable={aiAvailable}
        canAsk
        initialDraft=""
        line={42}
        path="src/server/queue.ts"
        pending={false}
        posting={false}
        provider="github"
        onAskAi={vi.fn()}
        onCancel={vi.fn()}
        onDraftChange={vi.fn()}
        onPost={vi.fn()}
      />
    );
    const { rerender } = render(surface(true));
    expect(
      screen.getByRole("button", { name: /Post review comment/ }),
    ).toBeVisible();

    rerender(surface(false));

    expect(
      screen.getByPlaceholderText("Write an inline GitHub comment\u2026"),
    ).toBeVisible();
  });
});

describe("InlineAiQuestion", () => {
  it("can restore a saved conversation without stealing keyboard focus", async () => {
    const priorControl = document.createElement("button");
    document.body.append(priorControl);
    priorControl.focus();
    render(
      <InlineAiQuestion
        autoFocus={false}
        canAsk
        initialDraft=""
        entries={[
          {
            id: "question-1",
            question: "Why did this change?",
            status: "completed",
            error: null,
            result: { summary: "It narrows the retry boundary." },
          },
        ]}
        line={17}
        minimumLine={10}
        maximumLine={30}
        onAsk={vi.fn()}
        onDraftChange={vi.fn()}
        onClose={vi.fn()}
        onMove={vi.fn()}
        onPreview={vi.fn()}
        onStep={vi.fn()}
      />,
    );

    expect(
      await screen.findByText("It narrows the retry boundary.", undefined, {
        timeout: 5_000,
      }),
    ).toBeVisible();
    expect(priorControl).toHaveFocus();
    priorControl.remove();
  });

  it("closes a restored conversation with Escape after its opener unmounts", () => {
    const close = vi.fn();
    const workspaceEscape = vi.fn();
    const priorControl = document.createElement("button");
    document.body.append(priorControl);
    priorControl.focus();
    render(
      <InlineAiQuestion
        autoFocus={false}
        canAsk
        initialDraft=""
        entries={[]}
        line={17}
        minimumLine={10}
        maximumLine={30}
        onAsk={vi.fn()}
        onDraftChange={vi.fn()}
        onClose={close}
        onMove={vi.fn()}
        onPreview={vi.fn()}
        onStep={vi.fn()}
      />,
    );
    priorControl.remove();
    document.addEventListener("keydown", workspaceEscape);
    try {
      fireEvent.keyDown(document.body, { key: "Escape" });

      expect(close).toHaveBeenCalledOnce();
      expect(workspaceEscape).not.toHaveBeenCalled();
    } finally {
      document.removeEventListener("keydown", workspaceEscape);
    }
  });

  it("shows the focused conversation and submits with Enter", async () => {
    const ask = vi.fn(() => true);
    const change = vi.fn();
    const user = userEvent.setup();
    render(
      <InlineAiQuestion
        canAsk
        initialDraft="Why is this guard needed?"
        entries={[
          {
            id: "question-1",
            question: "What changed here?",
            status: "completed",
            error: null,
            result: { summary: "The PR adds a bounded retry guard." },
          },
        ]}
        line={17}
        minimumLine={10}
        maximumLine={30}
        onAsk={ask}
        onDraftChange={change}
        onClose={vi.fn()}
        onMove={vi.fn()}
        onPreview={vi.fn()}
        onStep={vi.fn()}
      />,
    );

    expect(screen.getByText("Ask AI about line 17")).toBeInTheDocument();
    expect(
      await screen.findByText("The PR adds a bounded retry guard."),
    ).toBeInTheDocument();
    const input = screen.getByRole("textbox", {
      name: "Ask AI about line 17",
    });
    await user.type(input, "x{Enter}");
    expect(ask).toHaveBeenCalledOnce();
    expect(ask).toHaveBeenCalledWith("Why is this guard needed?x");
    expect(change).toHaveBeenCalledWith("Why is this guard needed?x");
  });

  it("keeps the typed question local and clears it once submitted", async () => {
    const ask = vi.fn(() => true);
    const draftChange = vi.fn();
    const user = userEvent.setup();
    render(
      <InlineAiQuestion
        canAsk
        initialDraft=""
        entries={[]}
        line={17}
        minimumLine={10}
        maximumLine={30}
        onAsk={ask}
        onClose={vi.fn()}
        onDraftChange={draftChange}
        onMove={vi.fn()}
        onPreview={vi.fn()}
        onStep={vi.fn()}
      />,
    );

    const input = screen.getByRole("textbox", {
      name: "Ask AI about line 17",
    });
    await user.type(input, "Why retry twice");
    expect(input).toHaveValue("Why retry twice");
    expect(draftChange).toHaveBeenLastCalledWith("Why retry twice");

    await user.type(input, "{Enter}");
    expect(ask).toHaveBeenCalledExactlyOnceWith("Why retry twice");
    expect(input).toHaveValue("");
    expect(draftChange).toHaveBeenLastCalledWith("");
  });

  it("preserves a draft when the question is rejected upstream", async () => {
    const ask = vi.fn(() => false);
    const draftChange = vi.fn();
    const user = userEvent.setup();
    render(
      <InlineAiQuestion
        canAsk
        initialDraft="Another question"
        entries={[]}
        line={17}
        minimumLine={10}
        maximumLine={30}
        onAsk={ask}
        onClose={vi.fn()}
        onDraftChange={draftChange}
        onMove={vi.fn()}
        onPreview={vi.fn()}
        onStep={vi.fn()}
      />,
    );

    const input = screen.getByRole("textbox", {
      name: "Ask AI about line 17",
    });
    await user.type(input, "{Enter}");

    expect(ask).toHaveBeenCalledExactlyOnceWith("Another question");
    expect(input).toHaveValue("Another question");
    expect(draftChange).not.toHaveBeenCalledWith("");
  });

  it("moves the focus with the line controls", async () => {
    const step = vi.fn();
    const user = userEvent.setup();
    render(
      <InlineAiQuestion
        canAsk
        initialDraft=""
        entries={[]}
        line={17}
        minimumLine={10}
        maximumLine={30}
        onAsk={vi.fn()}
        onDraftChange={vi.fn()}
        onClose={vi.fn()}
        onMove={vi.fn()}
        onPreview={vi.fn()}
        onStep={step}
      />,
    );

    await user.click(
      screen.getByRole("button", {
        name: "Move AI question one line down",
      }),
    );
    expect(step).toHaveBeenCalledWith(1);
  });

  it("submits quick questions with modified number shortcuts", () => {
    const ask = vi.fn();
    render(
      <InlineAiQuestion
        canAsk
        initialDraft=""
        entries={[]}
        line={17}
        minimumLine={10}
        maximumLine={30}
        onAsk={ask}
        onDraftChange={vi.fn()}
        onClose={vi.fn()}
        onMove={vi.fn()}
        onPreview={vi.fn()}
        onStep={vi.fn()}
      />,
    );

    fireEvent.keyDown(screen.getByRole("textbox"), {
      code: "Digit2",
      key: "@",
      metaKey: true,
      shiftKey: true,
    });
    fireEvent.keyDown(screen.getByRole("textbox"), {
      code: "Digit3",
      ctrlKey: true,
      key: "#",
      shiftKey: true,
    });

    expect(ask).toHaveBeenNthCalledWith(1, AI_QUICK_QUESTIONS[1].question);
    expect(ask).toHaveBeenNthCalledWith(2, AI_QUICK_QUESTIONS[2].question);
    expect(
      screen.getByRole("button", { name: /Quick question 1: What does/ }),
    ).toBeEnabled();
    expect(
      screen.getByRole("button", { name: /Quick question 3: What should/ }),
    ).toBeEnabled();
  });

  it("leaves unmodified number keys available for normal typing", () => {
    const ask = vi.fn();
    render(
      <InlineAiQuestion
        canAsk
        initialDraft="Compare version "
        entries={[]}
        line={17}
        minimumLine={10}
        maximumLine={30}
        onAsk={ask}
        onDraftChange={vi.fn()}
        onClose={vi.fn()}
        onMove={vi.fn()}
        onPreview={vi.fn()}
        onStep={vi.fn()}
      />,
    );

    fireEvent.keyDown(screen.getByRole("textbox"), {
      code: "Digit2",
      key: "2",
    });

    expect(ask).not.toHaveBeenCalled();
  });

  it("replaces initial quick questions with editable PR comment proposals", async () => {
    const publish = vi.fn().mockResolvedValue(undefined);
    render(
      <InlineAiQuestion
        canAsk
        initialDraft=""
        entries={[
          {
            id: "question-1",
            jobId: "86f28e99-40ab-4418-933a-48cfd57eb9f5",
            question: "Is this import used?",
            status: "completed",
            error: null,
            result: {
              summary: "No. The import is unused.",
              commentProposals: [
                {
                  body: "Please remove this unused import.",
                  path: "src/page.tsx",
                  line: 7,
                },
              ],
            },
          },
        ]}
        line={7}
        minimumLine={1}
        maximumLine={20}
        onAsk={vi.fn()}
        onDraftChange={vi.fn()}
        onClose={vi.fn()}
        onMove={vi.fn()}
        onPreview={vi.fn()}
        onPublishProposal={publish}
        onStep={vi.fn()}
        providerName="GitHub"
      />,
    );

    expect(screen.queryByText("Quick questions")).not.toBeInTheDocument();
    const proposal = screen.getByRole("textbox", {
      name: "Edit suggested PR comment 1",
    });
    fireEvent.change(proposal, {
      target: { value: "Please remove the unused route import." },
    });
    fireEvent.keyDown(proposal, {
      code: "Digit1",
      key: "!",
      metaKey: true,
      shiftKey: true,
    });

    await waitFor(() =>
      expect(publish).toHaveBeenCalledWith({
        aiCommentIndex: 0,
        aiJobId: "86f28e99-40ab-4418-933a-48cfd57eb9f5",
        body: "Please remove the unused route import.",
        line: 7,
      }),
    );
  });

  it("confirms before permanently deleting a completed conversation", async () => {
    const close = vi.fn();
    const deleteThread = vi.fn().mockResolvedValue(undefined);
    const user = userEvent.setup();
    render(
      <InlineAiQuestion
        canAsk
        initialDraft=""
        entries={[
          {
            id: "question-1",
            jobId: "11111111-1111-4111-8111-111111111111",
            question: "Is this import used?",
            status: "completed",
            error: null,
            result: { summary: "No. The import is unused." },
          },
        ]}
        line={7}
        minimumLine={1}
        maximumLine={20}
        onAsk={vi.fn()}
        onDraftChange={vi.fn()}
        onClose={close}
        onDeleteThread={deleteThread}
        onMove={vi.fn()}
        onPreview={vi.fn()}
        onStep={vi.fn()}
        providerName="GitHub"
      />,
    );

    await user.click(
      screen.getByRole("button", { name: "Delete AI conversation" }),
    );
    expect(
      screen.getByRole("dialog", {
        name: "Delete this AI conversation?",
      }),
    ).toBeVisible();
    expect(
      screen.getByText(/Comments already published to GitHub will remain/),
    ).toBeVisible();

    await user.keyboard("{Escape}");
    expect(
      screen.queryByRole("dialog", {
        name: "Delete this AI conversation?",
      }),
    ).not.toBeInTheDocument();
    expect(close).not.toHaveBeenCalled();

    await user.click(
      screen.getByRole("button", { name: "Delete AI conversation" }),
    );

    await user.click(
      screen.getByRole("button", { name: /Delete conversation/ }),
    );
    await waitFor(() =>
      expect(deleteThread).toHaveBeenCalledWith([
        "11111111-1111-4111-8111-111111111111",
      ]),
    );
  });

  it("formats a partial Markdown answer and announces live progress", () => {
    render(
      <InlineAiQuestion
        canAsk
        initialDraft=""
        entries={[
          {
            id: "question-streaming",
            question: "Is this import used?",
            status: "streaming",
            error: null,
            progress: "Writing the answer…",
            result: {
              summary:
                "**No.** The import is unused.\n\n- Remove it from this file.\n- Keep the route convention.",
            },
          },
        ]}
        line={7}
        minimumLine={1}
        maximumLine={20}
        onAsk={vi.fn()}
        onDraftChange={vi.fn()}
        onClose={vi.fn()}
        onMove={vi.fn()}
        onPreview={vi.fn()}
        onStep={vi.fn()}
      />,
    );

    expect(screen.getByText("No.").tagName).toBe("STRONG");
    expect(screen.getByText("Remove it from this file.")).toBeInTheDocument();
    expect(screen.getByText("Writing the answer…")).toBeInTheDocument();
    expect(screen.getByText("AI is writing")).toHaveClass("sr-only");
  });

  it("uses the global arrow keys to move focus while the composer is open", () => {
    const step = vi.fn();
    render(
      <InlineAiQuestion
        canAsk
        initialDraft=""
        entries={[]}
        line={17}
        minimumLine={10}
        maximumLine={30}
        onAsk={vi.fn()}
        onDraftChange={vi.fn()}
        onClose={vi.fn()}
        onMove={vi.fn()}
        onPreview={vi.fn()}
        onStep={step}
      />,
    );

    fireEvent.keyDown(screen.getByRole("textbox"), { key: "ArrowUp" });
    fireEvent.keyDown(screen.getByRole("textbox"), { key: "ArrowDown" });

    expect(step).toHaveBeenNthCalledWith(1, -1);
    expect(step).toHaveBeenNthCalledWith(2, 1);
  });

  it("tracks dragging outside the handle and commits the nearest line", async () => {
    const move = vi.fn();
    const preview = vi.fn();
    const lines = renderDraggableReviewLines([
      { line: 17, top: 100 },
      { line: 22, top: 220 },
    ]);

    render(
      <InlineAiQuestion
        canAsk
        initialDraft=""
        entries={[]}
        line={17}
        minimumLine={10}
        maximumLine={30}
        onAsk={vi.fn()}
        onDraftChange={vi.fn()}
        onClose={vi.fn()}
        onMove={move}
        onPreview={preview}
        onStep={vi.fn()}
      />,
    );

    fireEvent.pointerDown(
      screen.getByRole("button", {
        name: "Drag AI question to another line",
      }),
      { pointerId: 7, clientY: 110 },
    );
    fireEvent.pointerMove(window, { pointerId: 7, clientY: 225 });
    await flushAnimationFrame();
    fireEvent.pointerUp(window, { pointerId: 7, clientY: 225 });

    expect(preview).toHaveBeenCalledWith(22);
    expect(move).toHaveBeenCalledWith(22);
    lines.cleanup();
  });

  it("commits the release position when it is newer than the last move", () => {
    const move = vi.fn();
    const lines = renderDraggableReviewLines([
      { line: 17, top: 100 },
      { line: 22, top: 220 },
      { line: 27, top: 340 },
    ]);

    render(
      <InlineAiQuestion
        canAsk
        initialDraft=""
        entries={[]}
        line={17}
        minimumLine={10}
        maximumLine={30}
        onAsk={vi.fn()}
        onDraftChange={vi.fn()}
        onClose={vi.fn()}
        onMove={move}
        onPreview={vi.fn()}
        onStep={vi.fn()}
      />,
    );

    fireEvent.pointerDown(
      screen.getByRole("button", {
        name: "Drag AI question to another line",
      }),
      { pointerId: 8, clientY: 110 },
    );
    fireEvent.pointerMove(window, { pointerId: 8, clientY: 225 });
    fireEvent.pointerUp(window, { pointerId: 8, clientY: 345 });

    expect(move).toHaveBeenCalledWith(27);
    lines.cleanup();
  });

  it("measures the review lines once per drag and previews once per frame", async () => {
    const move = vi.fn();
    const preview = vi.fn();
    const lines = renderDraggableReviewLines([
      { line: 17, top: 100 },
      { line: 22, top: 220 },
      { line: 27, top: 340 },
    ]);

    render(
      <InlineAiQuestion
        canAsk
        initialDraft=""
        entries={[]}
        line={17}
        minimumLine={10}
        maximumLine={30}
        onAsk={vi.fn()}
        onDraftChange={vi.fn()}
        onClose={vi.fn()}
        onMove={move}
        onPreview={preview}
        onStep={vi.fn()}
      />,
    );

    fireEvent.pointerDown(
      screen.getByRole("button", {
        name: "Drag AI question to another line",
      }),
      { pointerId: 3, clientY: 110 },
    );
    const measurements = lines.measureCount();

    fireEvent.pointerMove(window, { pointerId: 3, clientY: 225 });
    fireEvent.pointerMove(window, { pointerId: 3, clientY: 300 });
    fireEvent.pointerMove(window, { pointerId: 3, clientY: 345 });
    await flushAnimationFrame();

    expect(lines.measureCount()).toBe(measurements);
    expect(preview.mock.calls).toEqual([[17], [27]]);

    fireEvent.pointerUp(window, { pointerId: 3, clientY: 345 });

    expect(move).toHaveBeenCalledWith(27);
    lines.cleanup();
  });
});

describe("AI conversation visibility", () => {
  it("remembers open lines and explicit closure independently per unit", () => {
    localStorage.clear();
    rememberAiConversationVisibility(
      localStorage,
      "pr-1",
      "unit-1",
      17,
      "thread-1",
    );
    rememberAiConversationVisibility(localStorage, "pr-1", "unit-2", null);

    expect(aiConversationVisibility(localStorage, "pr-1", "unit-1")).toEqual({
      line: 17,
      threadId: "thread-1",
    });
    expect(aiConversationVisibility(localStorage, "pr-1", "unit-2")).toBeNull();
    expect(
      aiConversationVisibility(localStorage, "pr-1", "unknown-unit"),
    ).toBeUndefined();
  });

  it("ignores malformed persisted visibility", () => {
    localStorage.setItem(
      "reviewduck:ai-conversation-visibility:pr-invalid",
      JSON.stringify({ "unit-1": 9 }),
    );

    expect(
      aiConversationVisibility(localStorage, "pr-invalid", "unit-1"),
    ).toBeUndefined();
  });
});

describe("deleted AI conversation cache", () => {
  it("removes the discarded jobs from the persisted question list", () => {
    expect(
      withoutDeletedAiQuestions(
        [
          { id: "keep", question: "Still here" },
          { id: "gone", question: "Delete me" },
          { id: "row-3", jobId: "job-3", question: "Also gone" },
        ],
        ["gone", "job-3"],
      ),
    ).toEqual([{ id: "keep", question: "Still here" }]);
  });

  it("leaves an unloaded question query untouched", () => {
    expect(withoutDeletedAiQuestions(undefined, ["gone"])).toBeUndefined();
  });

  it("drops live entries keyed by either the row id or the job id", () => {
    expect(
      withoutDeletedLiveAiQuestions(
        [
          { id: "live-1", jobId: "job-1" },
          { id: "job-2" },
          { id: "live-3", jobId: "job-3" },
        ],
        ["job-1", "job-2"],
      ),
    ).toEqual([{ id: "live-3", jobId: "job-3" }]);
  });
});

/** Supplies the conversation actions a test does not care about. */
function conversationActions(
  overrides: Partial<ProviderConversationActions> = {},
): ProviderConversationActions {
  return {
    onDeleteComment: vi.fn().mockResolvedValue(undefined),
    onDeleteThread: vi.fn().mockResolvedValue(undefined),
    onEditComment: vi.fn().mockResolvedValue(undefined),
    onReply: vi.fn().mockResolvedValue(undefined),
    onResolve: vi.fn().mockResolvedValue(undefined),
    ...overrides,
  };
}

const conversationPullRequest: AiFixPromptPullRequest = {
  provider: "github",
  repositoryOwner: "acme",
  repositoryName: "review",
  number: 12,
  title: "Retry provider calls",
  webUrl: "https://github.com/acme/review/pull/12",
  sourceBranch: "feature/retries",
  targetBranch: "main",
  headSha: "abc1234",
};

describe("ProviderConversation", () => {
  it("keeps edit and reply submission blocked until both image uploads finish", async () => {
    const completions: Array<(value: string) => void> = [];
    const upload = vi.fn(
      () => new Promise<string>((resolve) => completions.push(resolve)),
    );
    const edit = vi.fn().mockResolvedValue(undefined);
    const reply = vi.fn().mockResolvedValue(undefined);
    render(
      <ProviderConversation
        pullRequest={conversationPullRequest}
        thread={{
          externalId: "906",
          path: "src/retry.ts",
          line: 17,
          side: "right",
          status: "open",
          publishedThroughReviewDuck: false,
          comments: [
            {
              externalId: "906",
              author: "reviewer",
              body: "Original",
              createdAt: "2026-07-20T10:00:00Z",
              publishedByAnotherReviewer: false,
            },
          ],
          unitId: "399ea3a7-2860-4eb9-9243-28627e87898d",
        }}
        publishedByReviewDuck={false}
        replying={false}
        onUploadImage={upload}
        {...conversationActions({ onEditComment: edit, onReply: reply })}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Reply on GitHub" }));
    fireEvent.click(
      screen.getByRole("button", { name: "Edit the comment by reviewer" }),
    );
    const editor = screen.getByRole("textbox", {
      name: "Edit the comment by reviewer on GitHub",
    });
    const response = screen.getByPlaceholderText("Continue this conversation…");
    fireEvent.change(response, { target: { value: "Reply" } });
    const clipboardData = {
      items: [
        {
          kind: "file",
          type: "image/png",
          getAsFile: () =>
            new File(["image"], "image.png", { type: "image/png" }),
        },
      ],
    };
    fireEvent.paste(editor, { clipboardData });
    fireEvent.paste(response, { clipboardData });
    expect(upload).toHaveBeenCalledTimes(2);
    await act(async () =>
      completions[0]?.("![first](https://provider.example/first)"),
    );
    expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Reply" })).toBeDisabled();
    fireEvent.keyDown(editor, { key: "Enter", ctrlKey: true });
    expect(edit).not.toHaveBeenCalled();
    await act(async () =>
      completions[1]?.("![second](https://provider.example/second)"),
    );
    expect(screen.getByRole("button", { name: "Save" })).toBeEnabled();
    expect(screen.getByRole("button", { name: "Reply" })).toBeEnabled();
  });

  it("offers a fix prompt for an open conversation and not a resolved one", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });
    const thread = {
      externalId: "906",
      path: "src/retry.ts",
      line: 17,
      side: "right" as const,
      status: "open" as const,
      publishedThroughReviewDuck: false,
      comments: [
        {
          externalId: "906",
          author: "reviewer",
          body: "Cap the delay.",
          createdAt: "2026-07-20T10:00:00Z",
          publishedByAnotherReviewer: false,
        },
      ],
      unitId: "399ea3a7-2860-4eb9-9243-28627e87898d",
    };
    const view = render(
      <ProviderConversation
        pullRequest={conversationPullRequest}
        thread={thread}
        publishedByReviewDuck={false}
        replying={false}
        {...conversationActions()}
      />,
    );

    fireEvent.click(
      screen.getByRole("button", {
        name: "Copy AI fix prompt for this conversation",
      }),
    );
    await waitFor(() => {
      expect(writeText).toHaveBeenCalledOnce();
    });
    const prompt = writeText.mock.calls[0]?.[0] as string;
    expect(prompt).toContain("### src/retry.ts line 17");
    expect(prompt).toContain("**reviewer** (2026-07-20T10:00:00Z):");
    expect(prompt).toContain("Cap the delay.");

    view.rerender(
      <ProviderConversation
        pullRequest={conversationPullRequest}
        thread={{ ...thread, status: "resolved" }}
        publishedByReviewDuck={false}
        replying={false}
        {...conversationActions()}
      />,
    );
    expect(
      screen.queryByRole("button", { name: /fix prompt/ }),
    ).not.toBeInTheDocument();
  });

  it("opens a resolved conversation selected from the PR-wide list", () => {
    const { rerender } = render(
      <ProviderConversation
        pullRequest={conversationPullRequest}
        thread={{
          externalId: "900",
          path: "src/retry.ts",
          line: 17,
          side: "right",
          status: "resolved",
          publishedThroughReviewDuck: false,
          comments: [
            {
              externalId: "900",
              author: "reviewer",
              body: "This answer should be revealed.",
              createdAt: "2026-07-20T10:00:00Z",
              publishedByAnotherReviewer: false,
            },
          ],
          unitId: "399ea3a7-2860-4eb9-9243-28627e87898d",
        }}
        publishedByReviewDuck={false}
        replying={false}
        {...conversationActions()}
      />,
    );

    expect(
      screen.queryByText("This answer should be revealed."),
    ).not.toBeInTheDocument();
    rerender(
      <ProviderConversation
        pullRequest={conversationPullRequest}
        revealed
        thread={{
          externalId: "900",
          path: "src/retry.ts",
          line: 17,
          side: "right",
          status: "resolved",
          publishedThroughReviewDuck: false,
          comments: [
            {
              externalId: "900",
              author: "reviewer",
              body: "This answer should be revealed.",
              createdAt: "2026-07-20T10:00:00Z",
              publishedByAnotherReviewer: false,
            },
          ],
          unitId: "399ea3a7-2860-4eb9-9243-28627e87898d",
        }}
        publishedByReviewDuck={false}
        replying={false}
        {...conversationActions()}
      />,
    );

    expect(screen.getByText("This answer should be revealed.")).toBeVisible();
    expect(
      screen.getByRole("button", { name: "Collapse GitHub conversation" }),
    ).toHaveAttribute("aria-expanded", "true");
  });

  it("publishes a reply inside the existing provider thread", async () => {
    const reply = vi.fn().mockResolvedValue(undefined);
    const resolve = vi.fn().mockResolvedValue(undefined);
    const user = userEvent.setup();
    render(
      <ProviderConversation
        pullRequest={conversationPullRequest}
        thread={{
          externalId: "901",
          path: "src/retry.ts",
          line: 17,
          side: "right",
          status: "resolved",
          publishedThroughReviewDuck: false,
          comments: [
            {
              externalId: "901",
              author: "reviewer",
              body: "Could this retain the previous behavior?",
              createdAt: "2026-07-20T10:00:00Z",
              publishedByAnotherReviewer: false,
            },
          ],
          unitId: "399ea3a7-2860-4eb9-9243-28627e87898d",
        }}
        publishedByReviewDuck={false}
        replying={false}
        {...conversationActions({ onReply: reply, onResolve: resolve })}
      />,
    );

    expect(
      screen.queryByText("Could this retain the previous behavior?"),
    ).not.toBeInTheDocument();
    await user.click(
      screen.getByRole("button", {
        name: "Expand GitHub conversation",
      }),
    );
    await user.click(screen.getByRole("button", { name: "Reply on GitHub" }));
    expect(
      screen.getByText(
        "This conversation is resolved. Posting a reply reopens it.",
      ),
    ).toBeVisible();
    await user.type(
      screen.getByPlaceholderText("Continue this conversation…"),
      "I restored the previous behavior.",
    );
    await user.click(
      screen.getByRole("button", {
        name: "Post and reopen this conversation",
      }),
    );

    expect(reply).toHaveBeenCalledWith("I restored the previous behavior.");
    expect(resolve).toHaveBeenCalledWith(false);
  });

  it("can leave a note on a resolved conversation without reopening it", async () => {
    const reply = vi.fn().mockResolvedValue(undefined);
    const resolve = vi.fn().mockResolvedValue(undefined);
    const user = userEvent.setup();
    render(
      <ProviderConversation
        pullRequest={conversationPullRequest}
        thread={{
          externalId: "901b",
          path: "src/retry.ts",
          line: 17,
          side: "right",
          status: "resolved",
          publishedThroughReviewDuck: false,
          comments: [
            {
              externalId: "901b",
              author: "reviewer",
              body: "Could this retain the previous behavior?",
              createdAt: "2026-07-20T10:00:00Z",
              publishedByAnotherReviewer: false,
            },
          ],
          unitId: "399ea3a7-2860-4eb9-9243-28627e87898d",
        }}
        publishedByReviewDuck={false}
        replying={false}
        {...conversationActions({ onReply: reply, onResolve: resolve })}
      />,
    );

    await user.click(
      screen.getByRole("button", {
        name: "Expand GitHub conversation",
      }),
    );
    await user.click(screen.getByRole("button", { name: "Reply on GitHub" }));
    await user.type(
      screen.getByPlaceholderText("Continue this conversation…"),
      "Noted, leaving this resolved.",
    );
    await user.click(
      screen.getByRole("button", {
        name: "Keep resolved: post the reply without reopening this conversation",
      }),
    );

    expect(reply).toHaveBeenCalledWith("Noted, leaving this resolved.");
    expect(resolve).not.toHaveBeenCalled();
  });

  it("reopens a resolved conversation from the reply shortcut", async () => {
    const reply = vi.fn().mockResolvedValue(undefined);
    const resolve = vi.fn().mockResolvedValue(undefined);
    const user = userEvent.setup();
    render(
      <ProviderConversation
        pullRequest={conversationPullRequest}
        thread={{
          externalId: "901c",
          path: "src/retry.ts",
          line: 17,
          side: "right",
          status: "resolved",
          publishedThroughReviewDuck: false,
          comments: [
            {
              externalId: "901c",
              author: "reviewer",
              body: "Could this retain the previous behavior?",
              createdAt: "2026-07-20T10:00:00Z",
              publishedByAnotherReviewer: false,
            },
          ],
          unitId: "399ea3a7-2860-4eb9-9243-28627e87898d",
        }}
        publishedByReviewDuck={false}
        replying={false}
        {...conversationActions({ onReply: reply, onResolve: resolve })}
      />,
    );

    await user.click(
      screen.getByRole("button", {
        name: "Expand GitHub conversation",
      }),
    );
    await user.click(screen.getByRole("button", { name: "Reply on GitHub" }));
    const composer = screen.getByPlaceholderText("Continue this conversation…");
    await user.type(composer, "Please take another look.");
    await user.keyboard("{Meta>}{Enter}{/Meta}");

    expect(reply).toHaveBeenCalledWith("Please take another look.");
    expect(resolve).toHaveBeenCalledWith(false);
  });

  it("keeps a resolved conversation closed from the shift reply shortcut", async () => {
    const reply = vi.fn().mockResolvedValue(undefined);
    const resolve = vi.fn().mockResolvedValue(undefined);
    const user = userEvent.setup();
    render(
      <ProviderConversation
        pullRequest={conversationPullRequest}
        thread={{
          externalId: "901d",
          path: "src/retry.ts",
          line: 17,
          side: "right",
          status: "resolved",
          publishedThroughReviewDuck: false,
          comments: [
            {
              externalId: "901d",
              author: "reviewer",
              body: "Could this retain the previous behavior?",
              createdAt: "2026-07-20T10:00:00Z",
              publishedByAnotherReviewer: false,
            },
          ],
          unitId: "399ea3a7-2860-4eb9-9243-28627e87898d",
        }}
        publishedByReviewDuck={false}
        replying={false}
        {...conversationActions({ onReply: reply, onResolve: resolve })}
      />,
    );

    await user.click(
      screen.getByRole("button", {
        name: "Expand GitHub conversation",
      }),
    );
    await user.click(screen.getByRole("button", { name: "Reply on GitHub" }));
    const composer = screen.getByPlaceholderText("Continue this conversation…");
    await user.type(composer, "Leaving a note only.");
    await user.keyboard("{Meta>}{Shift>}{Enter}{/Shift}{/Meta}");

    expect(reply).toHaveBeenCalledWith("Leaving a note only.");
    expect(resolve).not.toHaveBeenCalled();
  });

  it("keeps unresolved conversations open when the page loads", () => {
    render(
      <ProviderConversation
        pullRequest={conversationPullRequest}
        thread={{
          externalId: "902",
          path: "src/retry.ts",
          line: 17,
          side: "right",
          status: "open",
          publishedThroughReviewDuck: false,
          comments: [
            {
              externalId: "902",
              author: "reviewer",
              body: "This still needs attention.",
              createdAt: "2026-07-20T10:00:00Z",
              publishedByAnotherReviewer: false,
            },
          ],
          unitId: "399ea3a7-2860-4eb9-9243-28627e87898d",
        }}
        publishedByReviewDuck={false}
        replying={false}
        {...conversationActions()}
      />,
    );

    expect(screen.getByText("This still needs attention.")).toBeInTheDocument();
    expect(
      screen.getByRole("button", {
        name: "Collapse GitHub conversation",
      }),
    ).toHaveAttribute("aria-expanded", "true");
  });

  it("resolves an open conversation and reopens a resolved one", async () => {
    const resolve = vi.fn().mockResolvedValue(undefined);
    const user = userEvent.setup();
    const thread = {
      externalId: "903",
      path: "src/retry.ts",
      line: 17,
      side: "right" as const,
      status: "open" as const,
      publishedThroughReviewDuck: false,
      comments: [
        {
          externalId: "903",
          author: "reviewer",
          body: "Please rename this.",
          createdAt: "2026-07-20T10:00:00Z",
          publishedByAnotherReviewer: false,
        },
      ],
      unitId: "399ea3a7-2860-4eb9-9243-28627e87898d",
    };
    const { rerender } = render(
      <ProviderConversation
        pullRequest={conversationPullRequest}
        thread={thread}
        publishedByReviewDuck={false}
        replying={false}
        {...conversationActions({ onResolve: resolve })}
      />,
    );

    await user.click(
      screen.getByRole("button", { name: "Resolve this conversation" }),
    );
    expect(resolve).toHaveBeenCalledWith(true);

    rerender(
      <ProviderConversation
        pullRequest={conversationPullRequest}
        thread={{ ...thread, status: "resolved" }}
        publishedByReviewDuck={false}
        replying={false}
        {...conversationActions({ onResolve: resolve })}
      />,
    );
    await user.click(
      screen.getByRole("button", { name: "Reopen this conversation" }),
    );

    expect(resolve).toHaveBeenLastCalledWith(false);
  });

  it("confirms before deleting a whole conversation", async () => {
    const deleteThread = vi.fn().mockResolvedValue(undefined);
    const user = userEvent.setup();
    render(
      <ProviderConversation
        pullRequest={conversationPullRequest}
        thread={{
          externalId: "904",
          path: "src/retry.ts",
          line: 17,
          side: "right",
          status: "open",
          publishedThroughReviewDuck: false,
          comments: [
            {
              externalId: "904",
              author: "reviewer",
              body: "Never mind, this was wrong.",
              createdAt: "2026-07-20T10:00:00Z",
              publishedByAnotherReviewer: false,
            },
            {
              externalId: "905",
              author: "author",
              body: "Agreed.",
              createdAt: "2026-07-20T11:00:00Z",
              publishedByAnotherReviewer: false,
            },
          ],
          unitId: "399ea3a7-2860-4eb9-9243-28627e87898d",
        }}
        publishedByReviewDuck={false}
        replying={false}
        {...conversationActions({ onDeleteThread: deleteThread })}
      />,
    );

    await user.click(
      screen.getByRole("button", { name: "Delete this conversation" }),
    );
    expect(deleteThread).not.toHaveBeenCalled();
    expect(
      screen.getByText(/removes all 2 comments from GitHub/),
    ).toBeInTheDocument();
    await user.click(
      within(screen.getByRole("dialog")).getByRole("button", {
        name: /^Delete/,
      }),
    );

    expect(deleteThread).toHaveBeenCalledTimes(1);
  });

  it("edits one comment of a conversation in place", async () => {
    const edit = vi.fn().mockResolvedValue(undefined);
    const user = userEvent.setup();
    render(
      <ProviderConversation
        pullRequest={conversationPullRequest}
        thread={{
          externalId: "906",
          path: "src/retry.ts",
          line: 17,
          side: "right",
          status: "open",
          publishedThroughReviewDuck: false,
          comments: [
            {
              externalId: "906",
              author: "reviewer",
              body: "Tpyo here.",
              createdAt: "2026-07-20T10:00:00Z",
              publishedByAnotherReviewer: false,
            },
          ],
          unitId: "399ea3a7-2860-4eb9-9243-28627e87898d",
        }}
        publishedByReviewDuck={false}
        replying={false}
        {...conversationActions({ onEditComment: edit })}
      />,
    );

    await user.click(
      screen.getByRole("button", { name: "Edit the comment by reviewer" }),
    );
    const editor = screen.getByRole("textbox", {
      name: "Edit the comment by reviewer on GitHub",
    });
    await user.clear(editor);
    await user.type(editor, "Typo here.");
    await user.click(screen.getByRole("button", { name: "Save" }));

    expect(edit).toHaveBeenCalledWith("906", "Typo here.");
  });

  it("offers no edit or delete on another reviewer's comment", async () => {
    // The provider would allow it: one workspace connection speaks for every
    // member, so only ReviewDuck knows whose words these are.
    render(
      <ProviderConversation
        pullRequest={conversationPullRequest}
        thread={{
          externalId: "920",
          path: "src/retry.ts",
          line: 17,
          side: "right",
          status: "open",
          publishedThroughReviewDuck: false,
          comments: [
            {
              externalId: "920",
              author: "reviewer",
              body: "Mine.",
              createdAt: "2026-07-20T10:00:00Z",
              publishedByAnotherReviewer: false,
            },
            {
              externalId: "921",
              author: "colleague",
              body: "Theirs.",
              createdAt: "2026-07-20T11:00:00Z",
              publishedByAnotherReviewer: true,
            },
          ],
          unitId: "399ea3a7-2860-4eb9-9243-28627e87898d",
        }}
        publishedByReviewDuck
        replying={false}
        {...conversationActions()}
      />,
    );

    expect(
      screen.getByRole("button", { name: "Edit the comment by reviewer" }),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Edit the comment by colleague" }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Delete the comment by colleague" }),
    ).not.toBeInTheDocument();
  });

  it("withholds the conversation delete while it holds another reviewer's comment", () => {
    // Deleting a conversation takes every comment in it.
    render(
      <ProviderConversation
        pullRequest={conversationPullRequest}
        thread={{
          externalId: "922",
          path: "src/retry.ts",
          line: 17,
          side: "right",
          status: "open",
          publishedThroughReviewDuck: false,
          comments: [
            {
              externalId: "922",
              author: "reviewer",
              body: "Mine.",
              createdAt: "2026-07-20T10:00:00Z",
              publishedByAnotherReviewer: false,
            },
            {
              externalId: "923",
              author: "colleague",
              body: "Theirs.",
              createdAt: "2026-07-20T11:00:00Z",
              publishedByAnotherReviewer: true,
            },
          ],
          unitId: "399ea3a7-2860-4eb9-9243-28627e87898d",
        }}
        publishedByReviewDuck
        replying={false}
        {...conversationActions()}
      />,
    );

    expect(
      screen.getByRole("button", { name: "Delete this conversation" }),
    ).toBeDisabled();
    // Resolving belongs to whoever is reading the conversation, not to the
    // reviewer who happened to open it.
    expect(
      screen.getByRole("button", { name: "Resolve this conversation" }),
    ).toBeEnabled();
  });

  it("keeps the delete dialog open when the provider refuses", async () => {
    const deleteThread = vi.fn().mockRejectedValue(new Error("403"));
    const user = userEvent.setup();
    render(
      <ProviderConversation
        pullRequest={conversationPullRequest}
        thread={{
          externalId: "909",
          path: "src/retry.ts",
          line: 17,
          side: "right",
          status: "open",
          publishedThroughReviewDuck: false,
          comments: [
            {
              externalId: "909",
              author: "reviewer",
              body: "Someone else's comment.",
              createdAt: "2026-07-20T10:00:00Z",
              publishedByAnotherReviewer: false,
            },
          ],
          unitId: "399ea3a7-2860-4eb9-9243-28627e87898d",
        }}
        publishedByReviewDuck={false}
        replying={false}
        {...conversationActions({ onDeleteThread: deleteThread })}
      />,
    );

    await user.click(
      screen.getByRole("button", { name: "Delete this conversation" }),
    );
    await user.click(
      within(screen.getByRole("dialog")).getByRole("button", {
        name: /^Delete/,
      }),
    );

    expect(deleteThread).toHaveBeenCalledTimes(1);
    // The mutation owns the message; the dialog stays so the reviewer can retry.
    expect(screen.getByRole("dialog")).toBeInTheDocument();
  });

  it("keeps an edit draft when the provider refuses it", async () => {
    const edit = vi.fn().mockRejectedValue(new Error("403"));
    const user = userEvent.setup();
    render(
      <ProviderConversation
        pullRequest={conversationPullRequest}
        thread={{
          externalId: "910",
          path: "src/retry.ts",
          line: 17,
          side: "right",
          status: "open",
          publishedThroughReviewDuck: false,
          comments: [
            {
              externalId: "910",
              author: "reviewer",
              body: "Original.",
              createdAt: "2026-07-20T10:00:00Z",
              publishedByAnotherReviewer: false,
            },
          ],
          unitId: "399ea3a7-2860-4eb9-9243-28627e87898d",
        }}
        publishedByReviewDuck={false}
        replying={false}
        {...conversationActions({ onEditComment: edit })}
      />,
    );

    await user.click(
      screen.getByRole("button", { name: "Edit the comment by reviewer" }),
    );
    const editor = screen.getByRole("textbox", {
      name: "Edit the comment by reviewer on GitHub",
    });
    await user.clear(editor);
    await user.type(editor, "Second attempt.");
    await user.click(screen.getByRole("button", { name: "Save" }));

    expect(edit).toHaveBeenCalledWith("910", "Second attempt.");
    expect(editor).toHaveValue("Second attempt.");
  });

  it("survives a refused resolution without an unhandled rejection", async () => {
    const unhandled = vi.fn();
    window.addEventListener("unhandledrejection", unhandled);
    onTestFinished(() =>
      window.removeEventListener("unhandledrejection", unhandled),
    );
    const resolve = vi.fn().mockRejectedValue(new Error("403"));
    const user = userEvent.setup();
    render(
      <ProviderConversation
        pullRequest={conversationPullRequest}
        thread={{
          externalId: "911",
          path: "src/retry.ts",
          line: 17,
          side: "right",
          status: "open",
          publishedThroughReviewDuck: false,
          comments: [
            {
              externalId: "911",
              author: "reviewer",
              body: "Still open.",
              createdAt: "2026-07-20T10:00:00Z",
              publishedByAnotherReviewer: false,
            },
          ],
          unitId: "399ea3a7-2860-4eb9-9243-28627e87898d",
        }}
        publishedByReviewDuck={false}
        replying={false}
        {...conversationActions({ onResolve: resolve })}
      />,
    );

    await user.click(
      screen.getByRole("button", { name: "Resolve this conversation" }),
    );

    expect(resolve).toHaveBeenCalledWith(true);
    // The header keeps showing the resolution the provider still reports.
    expect(
      screen.getByRole("button", { name: "Resolve this conversation" }),
    ).toBeInTheDocument();
    // A negative assertion passes on `waitFor`'s first call, which proves
    // nothing about an event that would arrive a turn later.
    await new Promise((done) => window.setTimeout(done, 0));
    expect(unhandled).not.toHaveBeenCalled();
  });

  it("deletes a single comment without touching the conversation", async () => {
    const deleteComment = vi.fn().mockResolvedValue(undefined);
    const user = userEvent.setup();
    render(
      <ProviderConversation
        pullRequest={conversationPullRequest}
        thread={{
          externalId: "907",
          path: "src/retry.ts",
          line: 17,
          side: "right",
          status: "open",
          publishedThroughReviewDuck: false,
          comments: [
            {
              externalId: "907",
              author: "reviewer",
              body: "Root comment.",
              createdAt: "2026-07-20T10:00:00Z",
              publishedByAnotherReviewer: false,
            },
            {
              externalId: "908",
              author: "author",
              body: "Stray reply.",
              createdAt: "2026-07-20T11:00:00Z",
              publishedByAnotherReviewer: false,
            },
          ],
          unitId: "399ea3a7-2860-4eb9-9243-28627e87898d",
        }}
        publishedByReviewDuck={false}
        replying={false}
        {...conversationActions({ onDeleteComment: deleteComment })}
      />,
    );

    await user.click(
      screen.getByRole("button", { name: "Delete the comment by author" }),
    );
    await user.click(
      within(screen.getByRole("dialog")).getByRole("button", {
        name: /^Delete/,
      }),
    );

    expect(deleteComment).toHaveBeenCalledWith("908");
  });
});

describe("SideBySideUnitDiff", () => {
  it("routes deleted-line actions to the previous-side review owner", () => {
    const member = {
      id: "deleted-module",
      name: "removed",
      path: "removed.ts",
      changeType: "deleted",
      startLine: 1,
      endLine: 1,
      source: "const removed = true;",
    };
    const openComposer = vi.fn();
    render(
      <SideBySideUnitDiff
        previousSource="const removed = true;"
        currentSource=""
        language="typescript"
        previousStartLine={1}
        currentStartLine={1}
        previousFocusStartLine={1}
        previousFocusEndLine={1}
        currentFocusStartLine={null}
        currentFocusEndLine={null}
        onSelectReviewLine={(line, side) => {
          const owner = reviewCardMemberForLine([member] as never, line, side);
          if (owner) openComposer(owner.id, line);
        }}
      />,
    );
    fireEvent.click(
      screen.getByRole("button", { name: "Open actions for deleted line 1" }),
    );
    expect(openComposer).toHaveBeenCalledWith("deleted-module", 1);
  });

  it("renders a shifted previous-side conversation through only one detail owner", () => {
    const previous = Array.from(
      { length: 20 },
      (_, index) => `line ${index + 1}`,
    );
    render(
      <SideBySideUnitDiff
        previousSource={previous.join("\n")}
        currentSource={["inserted", ...previous].join("\n")}
        language="text"
        previousStartLine={1}
        currentStartLine={1}
        expanded
        onSelectReviewLine={vi.fn()}
        renderLineDetails={(line) =>
          line === 10 ? <div>Previous line 10 conversation</div> : null
        }
        renderPreviousLineDetails={(line) =>
          line === 10 ? <div>Previous line 10 conversation</div> : null
        }
      />,
    );
    expect(screen.getAllByText("Previous line 10 conversation")).toHaveLength(
      1,
    );
  });

  it("filters whitespace changes without changing source text or comment line numbers", async () => {
    const onChange = vi.fn();
    const selectLine = vi.fn();
    const props = {
      previousSource: "  return value;\n  const count = 1;",
      currentSource: "    return value;\n    const count = 2;",
      language: "typescript",
      previousStartLine: 10,
      currentStartLine: 20,
      onSelectReviewLine: selectLine,
      expanded: true,
    };
    const { rerender } = render(
      <>
        <ReviewWhitespaceToggle checked={false} onChange={onChange} />
        <SideBySideUnitDiff {...props} />
      </>,
    );
    expect(
      screen.getByRole("button", { name: "Ignore whitespace" }),
    ).toHaveAttribute("aria-pressed", "false");
    expect(
      screen.getByRole("button", { name: "Ignore whitespace" }),
    ).toHaveTextContent("Ignore whitespace");
    await userEvent.click(
      screen.getByRole("button", { name: "Ignore whitespace" }),
    );
    expect(onChange).toHaveBeenCalledWith(true);
    rerender(
      <>
        <ReviewWhitespaceToggle checked onChange={onChange} />
        <SideBySideUnitDiff {...props} ignoreWhitespace />
      </>,
    );
    expect(
      screen.getByRole("button", { name: "Ignore whitespace" }),
    ).toHaveAttribute("aria-pressed", "true");
    const line = screen.getByRole("button", {
      name: "Open actions for current line 20",
    });
    expect(line.textContent).toContain("    return value;");
    expect(line.className).not.toContain("bg-addition/15");
    expect(
      screen.getByRole("button", { name: "Open actions for current line 21" })
        .className,
    ).toContain("bg-addition/15");
    await userEvent.click(line);
    expect(selectLine).toHaveBeenCalledWith(20);
    await userEvent.click(
      screen.getByRole("button", { name: "Ignore whitespace" }),
    );
    expect(onChange).toHaveBeenLastCalledWith(false);
  });

  it("shows aligned base and pull-request lines and opens current comments", async () => {
    const selectLine = vi.fn();
    const user = userEvent.setup();
    render(
      <SideBySideUnitDiff
        previousSource={"const value = 1;\nreturn value;"}
        currentSource={"const value = 2;\nreturn value;"}
        language="typescript"
        previousStartLine={10}
        currentStartLine={12}
        selectedLine={12}
        onSelectReviewLine={selectLine}
        renderLineDetails={(line) =>
          line === 12 ? <div>Inline details for line 12</div> : null
        }
      />,
    );

    expect(
      screen.getByRole("region", { name: "Side-by-side code diff" }),
    ).toHaveTextContent("const value = 1;");
    expect(
      screen.getByRole("region", { name: "Side-by-side code diff" }),
    ).toHaveTextContent("const value = 2;");
    expect(screen.getByText("Inline details for line 12")).toBeInTheDocument();
    expect(document.getElementById("review-line-12")).not.toBeNull();

    const [commentButton] = screen.getAllByRole("button", {
      name: "Open actions for current line 12",
    });
    if (!commentButton) throw new Error("Expected a current-line action");
    expect(commentButton).toHaveTextContent("const value = 2;");
    await user.click(commentButton);
    expect(selectLine).toHaveBeenCalledWith(12);

    const [unchangedLine] = screen.getAllByRole("button", {
      name: "Open actions for current line 13",
    });
    if (!unchangedLine) throw new Error("Expected an unchanged-line action");
    expect(unchangedLine).toHaveTextContent("return value;");
    unchangedLine.focus();
    await user.keyboard("{Enter}");
    expect(selectLine).toHaveBeenLastCalledWith(13);
  });

  it("opens a line conversation from the poster avatar without selecting the line", async () => {
    const selectLine = vi.fn();
    const openComment = vi.fn();
    const user = userEvent.setup();
    render(
      <SideBySideUnitDiff
        previousSource={"const value = 1;\nreturn value;"}
        currentSource={"const value = 2;\nreturn value;"}
        language="typescript"
        previousStartLine={10}
        currentStartLine={12}
        onSelectReviewLine={selectLine}
        rightLineCommentMarkers={
          new Map([
            [
              12,
              [
                {
                  author: "ada",
                  authorAvatarUrl: "https://avatars.example/ada.png",
                  resolved: true,
                  threadExternalId: "thread-ada",
                },
              ],
            ],
          ])
        }
        onOpenLineComment={openComment}
      />,
    );

    expect(screen.getByRole("presentation")).toHaveAttribute(
      "src",
      "https://avatars.example/ada.png",
    );
    await user.click(
      screen.getByRole("button", {
        name: "Open resolved comment by ada",
      }),
    );
    expect(openComment).toHaveBeenCalledWith("thread-ada");
    expect(selectLine).not.toHaveBeenCalled();
  });

  it("mounts previous-side conversations when that line is not the review line", () => {
    render(
      <SideBySideUnitDiff
        previousSource={"const value = 1;\nreturn value;"}
        currentSource={"const value = 2;\nreturn value;"}
        language="typescript"
        previousStartLine={10}
        currentStartLine={12}
        onSelectReviewLine={vi.fn()}
        renderLineDetails={(line) => <div>Current details {line}</div>}
        renderPreviousLineDetails={(line) => <div>Previous details {line}</div>}
      />,
    );

    expect(screen.getByText("Previous details 10")).toBeInTheDocument();
    expect(screen.getByText("Current details 12")).toBeInTheDocument();
  });

  it("can skip global review-line anchors", () => {
    render(
      <SideBySideUnitDiff
        previousSource={"const value = 1;\nreturn value;"}
        currentSource={"const value = 2;\nreturn value;"}
        language="typescript"
        previousStartLine={10}
        currentStartLine={12}
        onSelectReviewLine={vi.fn()}
        emitReviewLineAnchors={false}
        renderLineDetails={(line) =>
          line === 12 ? <div>Inline details for line 12</div> : null
        }
      />,
    );

    expect(screen.getByText("Inline details for line 12")).toBeInTheDocument();
    expect(document.getElementById("review-line-12")).toBeNull();
  });

  it("routes row actions to the latest handler after a re-render", async () => {
    const staleSelect = vi.fn();
    const freshSelect = vi.fn();
    const user = userEvent.setup();
    /** Renders the diff with one generation of the line handler. */
    function diff(onSelect: () => void) {
      return (
        <SideBySideUnitDiff
          previousSource={"const value = 1;\nreturn value;"}
          currentSource={"const value = 2;\nreturn value;"}
          language="typescript"
          previousStartLine={10}
          currentStartLine={12}
          onSelectReviewLine={onSelect}
        />
      );
    }
    const { rerender } = render(diff(staleSelect));

    rerender(diff(freshSelect));

    const [commentButton] = screen.getAllByRole("button", {
      name: "Open actions for current line 12",
    });
    if (!commentButton) throw new Error("Expected a current-line action");
    await user.click(commentButton);
    expect(staleSelect).not.toHaveBeenCalled();
    expect(freshSelect).toHaveBeenCalledWith(12);
  });

  it("renders a file-mode unit label before the line it opens", () => {
    render(
      <SideBySideUnitDiff
        previousSource=""
        currentSource={'export const TypePlot = pgTable(\n  "type_plot",\n);'}
        language="typescript"
        previousStartLine={1}
        currentStartLine={9908}
        currentFocusStartLine={9908}
        currentFocusEndLine={9910}
        onSelectReviewLine={vi.fn()}
        renderBeforeLine={(line) =>
          line === 9908 ? <div>TypePlot section</div> : null
        }
      />,
    );

    const diff = screen.getByRole("region", { name: "Added code diff" });
    expect(diff.textContent?.indexOf("TypePlot section")).toBeLessThan(
      diff.textContent?.indexOf("export const TypePlot") ?? -1,
    );
  });

  it.each([true, false])(
    "keeps previous and current unit labels when aligned lines differ (wide=%s)",
    (wide) => {
      setViewportWide(wide);
      render(
        <SideBySideUnitDiff
          previousSource={"const value = 1;\nreturn value;"}
          currentSource={"const value = 2;\nreturn value;"}
          language="typescript"
          previousStartLine={10}
          currentStartLine={12}
          previousFocusRanges={[{ startLine: 10, endLine: 11 }]}
          currentFocusRanges={[{ startLine: 12, endLine: 13 }]}
          unitMarkerLines={new Set([10, 12])}
          onSelectReviewLine={vi.fn()}
          renderBeforeLine={(line) => (
            <div>
              {line === 10 ? "Deleted unit label" : "Modified unit label"}
            </div>
          )}
        />,
      );

      const diff = screen.getByRole("region", {
        name: "Side-by-side code diff",
      });
      expect(screen.getAllByText("Deleted unit label")).toHaveLength(1);
      expect(screen.getAllByText("Modified unit label")).toHaveLength(1);
      expect(diff.textContent?.indexOf("Deleted unit label")).toBeLessThan(
        diff.textContent?.indexOf("const value = 2;") ?? -1,
      );
    },
  );

  it("marks the start of a single updated unit above its first diff hunk", () => {
    const member = {
      id: "clan",
      stableKey: "clan",
      name: "ClanInfo",
      startLine: 1098,
      endLine: 1101,
      status: "changed",
      revisionState: "updated",
      changedLineCount: 2,
      changeType: "modified",
    };
    const markers = reviewCardUnitMarkerLines(
      [member] as never,
      new Set([1100]),
    );
    render(
      <SideBySideUnitDiff
        previousSource={
          "export const ClanInfo = () => {\n  // Destructure\n  const { userData } = useRequireInVillage();\n};"
        }
        currentSource={
          "export const ClanInfo = () => {\n  // Destructure\n  const { userData, onMutate } = useRequireInVillage();\n};"
        }
        language="typescript"
        previousStartLine={1098}
        currentStartLine={1098}
        currentFocusStartLine={1098}
        currentFocusEndLine={1101}
        onSelectReviewLine={vi.fn()}
        renderBeforeLine={(line) =>
          markers.get(member.id) === line ? (
            <ReviewFileUnitMarker member={member as never} />
          ) : null
        }
      />,
    );
    const diff = screen.getByRole("region", { name: "Side-by-side code diff" });
    expect(diff).toHaveTextContent("ClanInfo");
    expect(diff).toHaveTextContent("Updated");
    expect(diff).toHaveTextContent("Not reviewed");
    expect(diff.textContent?.indexOf("Not reviewed")).toBeLessThan(
      diff.textContent?.indexOf("export const ClanInfo") ?? -1,
    );
  });

  it("keeps a folded unit label visible while omitting its code rows", () => {
    render(
      <SideBySideUnitDiff
        previousSource=""
        currentSource={"const reviewed = true;\nconst pending = true;"}
        language="typescript"
        previousStartLine={1}
        currentStartLine={20}
        currentFocusStartLine={20}
        currentFocusEndLine={21}
        isReviewLineCollapsed={(line) => line === 20}
        onSelectReviewLine={vi.fn()}
        renderBeforeLine={(line) =>
          line === 20 ? <div>Reviewed unit folded</div> : null
        }
      />,
    );

    const diff = screen.getByRole("region", { name: "Added code diff" });
    expect(diff).toHaveTextContent("Reviewed unit folded");
    expect(diff).not.toHaveTextContent("const reviewed = true;");
    expect(diff).toHaveTextContent("const pending = true;");
  });

  it("uses one full-width pull-request pane for pure additions", async () => {
    const selectLine = vi.fn();
    const user = userEvent.setup();
    render(
      <SideBySideUnitDiff
        previousSource=""
        currentSource={"const added = true;\nreturn added;"}
        language="typescript"
        previousStartLine={1}
        currentStartLine={18}
        onSelectReviewLine={selectLine}
      />,
    );

    expect(
      screen.getByRole("region", { name: "Added code diff" }),
    ).toHaveTextContent("const added = true;");
    expect(screen.queryByText("Base")).not.toBeInTheDocument();

    const addedLine = screen.getByRole("button", {
      name: "Open actions for current line 18",
    });
    expect(addedLine).toHaveTextContent("const added = true;");
    expect(addedLine).toHaveClass("select-text");
    expect(
      screen.getByText("const added = true;").closest(".syntax-code"),
    ).toHaveClass("cursor-text", "select-text");

    const selection = vi
      .spyOn(window, "getSelection")
      .mockReturnValue({ isCollapsed: false } as Selection);
    fireEvent.click(addedLine, { detail: 1 });
    expect(selectLine).not.toHaveBeenCalled();
    selection.mockRestore();

    await user.click(addedLine);
    expect(selectLine).toHaveBeenCalledWith(18);
  });

  it("paints the finding line amber in the added-only pane", () => {
    render(
      <SideBySideUnitDiff
        previousSource=""
        currentSource={"const added = true;\nreturn added;"}
        language="typescript"
        previousStartLine={1}
        currentStartLine={18}
        findingLine={18}
        onSelectReviewLine={vi.fn()}
      />,
    );

    expect(
      screen.getByRole("button", {
        name: "Open actions for current line 18",
      }),
    ).toHaveClass(
      "bg-amber-400/[.09]",
      "shadow-[inset_2px_0_0_rgb(245_158_11/.85)]",
    );
    expect(
      screen.getByRole("button", {
        name: "Open actions for current line 19",
      }),
    ).not.toHaveClass("bg-amber-400/[.09]");
  });

  it("paints the finding line amber on the current side of the split", () => {
    render(
      <SideBySideUnitDiff
        previousSource={"const value = 1;\nreturn value;"}
        currentSource={"const value = 2;\nreturn value;"}
        language="typescript"
        previousStartLine={10}
        currentStartLine={12}
        findingLine={12}
        onSelectReviewLine={vi.fn()}
      />,
    );

    // The row is laid out for one width at a time, so the highlight has to
    // survive the swap or the finding is invisible on a narrow viewport.
    expect(
      screen.getByRole("button", {
        name: "Open actions for current line 12",
      }),
    ).toHaveClass(
      "bg-amber-400/[.09]",
      "shadow-[inset_2px_0_0_rgb(245_158_11/.85)]",
    );
    expect(
      screen.getByRole("button", {
        name: "Open actions for current line 13",
      }),
    ).not.toHaveClass("bg-amber-400/[.09]");

    act(() => setViewportWide(false));

    expect(
      screen.getByRole("button", {
        name: "Open actions for current line 12",
      }),
    ).toHaveClass(
      "bg-amber-400/[.09]",
      "shadow-[inset_2px_0_0_rgb(245_158_11/.85)]",
    );
    expect(
      screen.getByRole("button", {
        name: "Open actions for current line 13",
      }),
    ).not.toHaveClass("bg-amber-400/[.09]");
  });

  it("renders one row layout instead of a copy for each breakpoint", () => {
    const { container } = render(
      <SideBySideUnitDiff
        previousSource={"const value = 1;\nreturn value;"}
        currentSource={"const value = 2;\nreturn value;"}
        language="typescript"
        previousStartLine={10}
        currentStartLine={12}
        onSelectReviewLine={vi.fn()}
      />,
    );

    const splitColumns =
      '[class*="grid-cols-[var(--diff-gutter,56px)_minmax(0,1fr)_var(--diff-gutter,56px)_minmax(0,1fr)]"]';
    expect(container.querySelectorAll("[data-review-scope]")).toHaveLength(2);
    expect(container.querySelectorAll(splitColumns)).toHaveLength(2);

    act(() => setViewportWide(false));

    expect(container.querySelectorAll("[data-review-scope]")).toHaveLength(2);
    expect(container.querySelectorAll(splitColumns)).toHaveLength(0);
    expect(
      screen.getAllByRole("button", {
        name: "Open actions for current line 12",
      }),
    ).toHaveLength(1);
  });

  it("paints the finding line amber on the deleted side of the split", () => {
    render(
      <SideBySideUnitDiff
        previousSource={"const removed = true;\nconst retained = true;"}
        currentSource={
          "const inserted = true;\nconst removed = true;\nconst retained = true;"
        }
        language="typescript"
        previousStartLine={8}
        currentStartLine={8}
        previousFocusStartLine={8}
        previousFocusEndLine={8}
        currentFocusStartLine={null}
        currentFocusEndLine={null}
        findingLine={8}
        onSelectReviewLine={vi.fn()}
      />,
    );

    expect(
      screen.getByRole("button", { name: "Open actions for deleted line 8" }),
    ).toHaveClass(
      "bg-amber-400/[.09]",
      "shadow-[inset_2px_0_0_rgb(245_158_11/.85)]",
    );
  });

  it("leaves context rows unpainted while no finding is open", async () => {
    const user = userEvent.setup();
    const { container } = render(
      <SideBySideUnitDiff
        previousSource={"const before = true;\nconst after = true;"}
        currentSource={
          "const before = true;\nconst added = true;\nreturn added;\nconst after = true;"
        }
        language="typescript"
        previousStartLine={1}
        currentStartLine={1}
        previousFocusStartLine={null}
        previousFocusEndLine={null}
        currentFocusStartLine={2}
        currentFocusEndLine={3}
        selectedLine={2}
        keyboardLine={2}
        onSelectReviewLine={vi.fn()}
      />,
    );

    await user.click(screen.getByRole("button", { name: "Show 1 line above" }));
    await user.click(screen.getByRole("button", { name: "Show 1 line below" }));

    expect(
      container.querySelectorAll('[data-review-scope="context"]'),
    ).toHaveLength(2);
    // A context row carries no review line, so it must not claim the amber bar
    // that only an open finding earns.
    expect(
      container.querySelectorAll('[class*="rgb(245_158_11"]'),
    ).toHaveLength(0);
  });

  it("leaves unchanged context rows unpainted in the narrow layout", async () => {
    const user = userEvent.setup();
    const { container } = render(
      <SideBySideUnitDiff
        previousSource={
          "const before = true;\nconst removed = true;\nconst after = true;"
        }
        currentSource={
          "const before = true;\nconst changed = true;\nconst after = true;"
        }
        language="typescript"
        previousStartLine={1}
        currentStartLine={1}
        previousFocusRanges={[{ startLine: 2, endLine: 2 }]}
        currentFocusRanges={[{ startLine: 2, endLine: 2 }]}
        selectedLine={2}
        keyboardLine={2}
        onSelectReviewLine={vi.fn()}
      />,
    );

    await user.click(screen.getByRole("button", { name: "Show 1 line above" }));
    await user.click(screen.getByRole("button", { name: "Show 1 line below" }));

    expect(container).toHaveTextContent("const before = true;");
    expect(
      container.querySelectorAll('[class*="rgb(245_158_11"]'),
    ).toHaveLength(0);
  });

  it("marks pure-addition review scope and dims revealed context", async () => {
    const user = userEvent.setup();
    const { container } = render(
      <SideBySideUnitDiff
        previousSource={"const before = true;\nconst after = true;"}
        currentSource={
          "const before = true;\nconst added = true;\nreturn added;\nconst after = true;"
        }
        language="typescript"
        previousStartLine={1}
        currentStartLine={1}
        previousFocusStartLine={null}
        previousFocusEndLine={null}
        currentFocusStartLine={2}
        currentFocusEndLine={3}
        onSelectReviewLine={vi.fn()}
      />,
    );

    await user.click(screen.getByRole("button", { name: "Show 1 line above" }));
    await user.click(screen.getByRole("button", { name: "Show 1 line below" }));

    expect(
      container.querySelector('[data-review-scope-edge="start"]'),
    ).toHaveTextContent("Unit starts · line 2");
    expect(
      container.querySelector('[data-review-scope-edge="end"]'),
    ).toHaveTextContent("Unit ends · line 3");
    expect(
      container.querySelectorAll('[data-review-scope="context"]'),
    ).toHaveLength(2);
    for (const row of container.querySelectorAll(
      '[data-review-scope="context"]',
    )) {
      expect(row).toHaveClass("opacity-55");
    }
    for (const row of container.querySelectorAll(
      '[data-review-scope="unit"]',
    )) {
      expect(row).not.toHaveClass("opacity-55");
    }
  });

  it("offers provider comments on base-only deleted lines", async () => {
    const selectLine = vi.fn();
    const user = userEvent.setup();
    render(
      <SideBySideUnitDiff
        previousSource={"const removed = true;\nconst retained = true;"}
        currentSource={
          "const inserted = true;\nconst removed = true;\nconst retained = true;"
        }
        language="typescript"
        previousStartLine={8}
        currentStartLine={8}
        previousFocusStartLine={8}
        previousFocusEndLine={8}
        currentFocusStartLine={null}
        currentFocusEndLine={null}
        onSelectReviewLine={selectLine}
      />,
    );

    const diff = screen.getByRole("region", {
      name: "Side-by-side code diff",
    });
    expect(diff).toHaveTextContent("const removed = true;");
    const deletedLineActions = screen.getAllByRole("button", {
      name: "Open actions for deleted line 8",
    });
    const deletedLine = deletedLineActions[0];
    if (!deletedLine) throw new Error("Expected a deleted-line action");
    expect(deletedLine).toHaveTextContent("const removed = true;");
    await user.click(deletedLine);
    expect(selectLine).toHaveBeenCalledWith(8, "previous");
  });

  it("shows pull-request commits for a shift-clicked line range", async () => {
    const selectLine = vi.fn();
    const onRequest = vi.fn();
    const user = userEvent.setup();
    render(
      <SideBySideUnitDiff
        previousSource={"const removed = true;\nconst retained = true;"}
        currentSource={"const retained = true;"}
        language="typescript"
        previousStartLine={1}
        currentStartLine={1}
        previousFocusStartLine={1}
        previousFocusEndLine={1}
        currentFocusStartLine={null}
        currentFocusEndLine={null}
        onSelectReviewLine={selectLine}
        lineHistory={{
          status: "ready",
          truncated: false,
          unmapped: false,
          onRequest,
          commits: [
            {
              sha: "c4e91a2abcdef",
              shortSha: "c4e91a2",
              author: "reviewer",
              authoredAt: "2026-09-30T12:00:00.000Z",
              subject: "Stop writing tutorial flags during sign-in",
              body: "The tutorial service already covers this.",
              baseLines: [1],
              headLines: [],
              mapped: true,
            },
          ],
        }}
      />,
    );

    const deletedLine = screen.getAllByRole("button", {
      name: "Open actions for deleted line 1",
    })[0];
    if (!deletedLine) throw new Error("Expected a deleted-line action");
    fireEvent.click(deletedLine, { shiftKey: true });

    expect(selectLine).not.toHaveBeenCalled();
    await waitFor(() => expect(onRequest).toHaveBeenCalled());
    await user.click(screen.getByRole("button", { name: "Show 1 commit" }));
    expect(
      screen.getByText("Stop writing tutorial flags during sign-in"),
    ).toBeInTheDocument();
    expect(
      screen.getByText("The tutorial service already covers this."),
    ).toBeInTheDocument();
    expect(screen.getByText("Removed lines 1")).toBeInTheDocument();

    fireEvent.click(deletedLine);
    expect(selectLine).toHaveBeenCalledWith(1, "previous");
  });

  it.each(["", "const before = true;\nconst other = true;"])(
    "shows commits when code text is selected against base %j",
    async (previousSource) => {
      const selectLine = vi.fn();
      const onRequest = vi.fn();
      const { container } = render(
        <SideBySideUnitDiff
          previousSource={previousSource}
          currentSource={"const added = true;\nreturn added;"}
          language="typescript"
          previousStartLine={1}
          currentStartLine={18}
          onSelectReviewLine={selectLine}
          lineHistory={{
            status: "ready",
            truncated: false,
            unmapped: false,
            onRequest,
            commits: [
              {
                sha: "add1234abcdef",
                shortSha: "add1234",
                author: "reviewer",
                authoredAt: "2026-10-12T12:00:00.000Z",
                subject: "Add the new entry point",
                body: "Keep the feature isolated.",
                baseLines: [],
                headLines: [18, 19],
                mapped: true,
              },
              {
                sha: "other123abcdef",
                shortSha: "other12",
                author: "reviewer",
                authoredAt: "2026-10-12T12:00:00.000Z",
                subject: "Unrelated file lines",
                body: "",
                baseLines: [],
                headLines: [30],
                mapped: true,
              },
            ],
          }}
        />,
      );
      const first = screen.getByText("const added = true;").firstChild;
      const last = screen.getByText("return added;").firstChild;
      if (!first || !last) throw new Error("Expected selectable source text");
      const range = document.createRange();
      range.setStart(first, 0);
      range.setEnd(last, last.textContent?.length ?? 0);
      const selection = window.getSelection();
      selection?.removeAllRanges();
      selection?.addRange(range);
      const region = container.querySelector("section");
      if (!region) throw new Error("Expected the diff region");
      const down = new MouseEvent("pointerdown", { bubbles: true, button: 0 });
      Object.defineProperty(down, "pointerId", { value: 1 });
      fireEvent(screen.getByText("const added = true;"), down);
      const stationaryUp = new MouseEvent("pointerup", {
        bubbles: true,
        button: 0,
      });
      Object.defineProperty(stationaryUp, "pointerId", { value: 1 });
      fireEvent(region, stationaryUp);
      expect(onRequest).not.toHaveBeenCalled();
      expect(
        screen.queryByRole("button", { name: "Show 1 commit" }),
      ).not.toBeInTheDocument();
      fireEvent(screen.getByText("const added = true;"), down);
      const up = new MouseEvent("pointerup", {
        bubbles: true,
        button: 0,
        clientX: 20,
        clientY: 30,
      });
      Object.defineProperty(up, "pointerId", { value: 1 });
      fireEvent(region, up);
      fireEvent.click(
        screen.getByRole("button", {
          name: "Open actions for current line 19",
        }),
        { detail: 1 },
      );

      expect(selectLine).not.toHaveBeenCalled();
      expect(selection?.toString()).toContain("return added;");
      await waitFor(() => expect(onRequest).toHaveBeenCalled());
      await userEvent.click(
        screen.getByRole("button", { name: "Show 1 commit" }),
      );
      expect(screen.getByText("Add the new entry point")).toBeVisible();
      expect(
        screen.queryByText("Unrelated file lines"),
      ).not.toBeInTheDocument();
      await userEvent.click(screen.getByRole("button", { name: "Clear" }));
      expect(
        screen.queryByRole("button", { name: "Show 1 commit" }),
      ).not.toBeInTheDocument();
      fireEvent(region, up);
      expect(
        screen.queryByRole("button", { name: "Show 1 commit" }),
      ).not.toBeInTheDocument();
      selection?.removeAllRanges();
      fireEvent.click(
        screen.getByRole("button", {
          name: "Open actions for current line 18",
        }),
      );
      expect(selectLine).toHaveBeenCalledWith(18);
    },
  );

  it("keeps gaps between related ranges visible but non-commentable", async () => {
    const selectLine = vi.fn();
    const user = userEvent.setup();
    const { container } = render(
      <SideBySideUnitDiff
        previousSource={
          "const retained = 1;\nconst removed = true;\nconst gapA = 1;\nconst gapB = 2;\nreturn removed;"
        }
        currentSource={
          "const retained = 1;\nconst enabled = true;\nconst gapA = 1;\nconst gapB = 2;\nreturn enabled;"
        }
        language="typescript"
        previousStartLine={1}
        currentStartLine={1}
        previousFocusRanges={[
          { startLine: 2, endLine: 2 },
          { startLine: 5, endLine: 5 },
        ]}
        currentFocusRanges={[
          { startLine: 2, endLine: 2 },
          { startLine: 5, endLine: 5 },
        ]}
        onSelectReviewLine={selectLine}
      />,
    );

    expect(
      screen.getAllByRole("button", {
        name: "Open actions for current line 2",
      }),
    ).toHaveLength(1);
    expect(
      screen.getAllByRole("button", {
        name: "Open actions for current line 5",
      }),
    ).toHaveLength(1);
    expect(
      screen.queryByRole("button", {
        name: "Open actions for current line 3",
      }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", {
        name: "Open actions for current line 4",
      }),
    ).not.toBeInTheDocument();
    expect(
      container.querySelectorAll('[data-review-scope="context"]'),
    ).toHaveLength(2);

    const currentLine = screen.getAllByRole("button", {
      name: "Open actions for current line 5",
    })[0];
    if (!currentLine) throw new Error("Expected a current-line action");
    await user.click(currentLine);
    expect(selectLine).toHaveBeenCalledWith(5);
  });

  it("focuses a large unit on its changed hunk and reveals context on demand", async () => {
    const user = userEvent.setup();
    const contextRef = createRef<SideBySideUnitDiffHandle>();
    const before = Array.from(
      { length: 30 },
      (_, index) => `distant before ${index}`,
    );
    const after = Array.from(
      { length: 30 },
      (_, index) => `distant after ${index}`,
    );
    render(
      <SideBySideUnitDiff
        ref={contextRef}
        previousSource={[...before, "old behavior", ...after].join("\n")}
        currentSource={[...before, "new behavior", ...after].join("\n")}
        language="typescript"
        previousStartLine={100}
        currentStartLine={100}
        previousFocusStartLine={100}
        previousFocusEndLine={160}
        currentFocusStartLine={100}
        currentFocusEndLine={160}
        onSelectReviewLine={vi.fn()}
      />,
    );

    const diff = screen.getByRole("region", {
      name: "Side-by-side code diff",
    });
    expect(diff).toHaveTextContent("old behavior");
    expect(diff).toHaveTextContent("new behavior");
    // Unit edges stay pinned; deep unchanged interior stays collapsed.
    expect(diff).toHaveTextContent("distant before 0");
    expect(diff).not.toHaveTextContent("distant before 15");
    expect(diff).toHaveTextContent("distant after 29");
    expect(diff).not.toHaveTextContent("distant after 15");

    act(() => {
      expect(contextRef.current?.revealContext(-1)).toBe(true);
      expect(contextRef.current?.revealContext(1)).toBe(true);
    });
    // Interior collapses page; finish any remainder with the in-flow control.
    const remaining = screen.queryAllByRole("button", {
      name: /Show \d+ unchanged lines downward/,
    });
    for (const button of remaining) {
      await user.click(button);
    }

    expect(diff).toHaveTextContent("distant before 15");
    expect(diff).toHaveTextContent("distant after 15");
  });

  it("reveals an addition-only collapsed gap in capped pages", async () => {
    const user = userEvent.setup();
    const additions = Array.from(
      { length: 50 },
      (_, index) => `const addition${index + 1} = true;`,
    );
    render(
      <SideBySideUnitDiff
        previousSource=""
        currentSource={additions.join("\n")}
        language="typescript"
        previousStartLine={1}
        currentStartLine={1}
        previousFocusRanges={[]}
        currentFocusRanges={[
          { startLine: 1, endLine: 1 },
          { startLine: 50, endLine: 50 },
        ]}
        onSelectReviewLine={vi.fn()}
      />,
    );

    const diff = screen.getByRole("region", { name: "Added code diff" });
    expect(diff).not.toHaveTextContent("const addition25 = true;");
    for (const pageSize of [20, 20, 2]) {
      await user.click(
        screen.getByRole("button", {
          name: `Show ${pageSize} unchanged lines downward`,
        }),
      );
    }

    expect(diff).toHaveTextContent("const addition25 = true;");
    expect(
      screen.queryByRole("button", { name: /unchanged lines downward/ }),
    ).not.toBeInTheDocument();
  });

  it("reveals a split collapsed gap in capped pages", async () => {
    const user = userEvent.setup();
    const unchanged = Array.from(
      { length: 60 },
      (_, index) => `const retained${index + 1} = true;`,
    );
    render(
      <SideBySideUnitDiff
        previousSource={["const behavior = 'before';", ...unchanged].join("\n")}
        currentSource={["const behavior = 'after';", ...unchanged].join("\n")}
        language="typescript"
        previousStartLine={1}
        currentStartLine={1}
        previousFocusStartLine={1}
        previousFocusEndLine={61}
        currentFocusStartLine={1}
        currentFocusEndLine={61}
        onSelectReviewLine={vi.fn()}
      />,
    );

    const diff = screen.getByRole("region", {
      name: "Side-by-side code diff",
    });
    expect(diff).not.toHaveTextContent("const retained30 = true;");
    for (const pageSize of [20, 20, 15]) {
      await user.click(
        screen.getByRole("button", {
          name: `Show ${pageSize} unchanged lines downward`,
        }),
      );
    }

    expect(diff).toHaveTextContent("const retained30 = true;");
    expect(
      screen.queryByRole("button", { name: /unchanged lines downward/ }),
    ).not.toBeInTheDocument();
  });

  it("reveals collapsed context from the code below when paging upward", async () => {
    const user = userEvent.setup();
    const additions = Array.from(
      { length: 50 },
      (_, index) => `const addition${index + 1} = true;`,
    );
    render(
      <SideBySideUnitDiff
        previousSource=""
        currentSource={additions.join("\n")}
        language="typescript"
        previousStartLine={1}
        currentStartLine={1}
        previousFocusRanges={[]}
        currentFocusRanges={[
          { startLine: 1, endLine: 1 },
          { startLine: 50, endLine: 50 },
        ]}
        onSelectReviewLine={vi.fn()}
      />,
    );

    const diff = screen.getByRole("region", { name: "Added code diff" });
    await user.click(
      screen.getByRole("button", {
        name: "Show 20 unchanged lines upward",
      }),
    );

    expect(diff).toHaveTextContent("const addition30 = true;");
    expect(diff).not.toHaveTextContent("const addition20 = true;");
    expect(
      screen.getByRole("group", { name: "22 unchanged lines hidden" }),
    ).toBeInTheDocument();
  });

  it("shows the entire file without collapsed gaps when expanded", () => {
    const before = Array.from(
      { length: 30 },
      (_, index) => `distant before ${index}`,
    );
    const after = Array.from(
      { length: 30 },
      (_, index) => `distant after ${index}`,
    );
    render(
      <SideBySideUnitDiff
        previousSource={[...before, "old behavior", ...after].join("\n")}
        currentSource={[...before, "new behavior", ...after].join("\n")}
        language="typescript"
        previousStartLine={1}
        currentStartLine={1}
        previousFocusStartLine={31}
        previousFocusEndLine={31}
        currentFocusStartLine={31}
        currentFocusEndLine={31}
        expanded
        onSelectReviewLine={vi.fn()}
      />,
    );

    const diff = screen.getByRole("region", {
      name: "Side-by-side code diff",
    });
    expect(diff).toHaveTextContent("distant before 0");
    expect(diff).toHaveTextContent("distant before 15");
    expect(diff).toHaveTextContent("distant after 15");
    expect(diff).toHaveTextContent("distant after 29");
    expect(
      screen.queryByRole("button", { name: /Show .* lines/ }),
    ).not.toBeInTheDocument();
  });

  it("reveals surrounding file context in pages without making it commentable", async () => {
    const user = userEvent.setup();
    const selectLine = vi.fn();
    const before = Array.from(
      { length: 30 },
      (_, index) => `before unit ${index + 1}`,
    );
    const after = Array.from(
      { length: 30 },
      (_, index) => `after unit ${index + 1}`,
    );
    const { container } = render(
      <SideBySideUnitDiff
        previousSource={[...before, "const removed = true;", ...after].join(
          "\n",
        )}
        currentSource={[...before, ...after].join("\n")}
        language="typescript"
        previousStartLine={1}
        currentStartLine={1}
        previousFocusStartLine={31}
        previousFocusEndLine={31}
        currentFocusStartLine={null}
        currentFocusEndLine={null}
        onSelectReviewLine={selectLine}
      />,
    );

    const diff = screen.getByRole("region", {
      name: "Side-by-side code diff",
    });
    expect(diff).toHaveTextContent("const removed = true;");
    expect(diff).not.toHaveTextContent("before unit 30");

    await user.click(
      screen.getByRole("button", { name: "Show 20 lines above" }),
    );
    expect(diff).toHaveTextContent("before unit 30");
    expect(
      container.querySelector('[data-review-scope-edge="start"]'),
    ).toHaveTextContent("Unit starts · line 31");
    expect(
      container.querySelector('[data-review-scope="context"]'),
    ).toHaveClass("opacity-55");
    expect(
      container.querySelector('[data-review-scope="unit"]'),
    ).not.toHaveClass("opacity-55");
    expect(
      screen.queryByRole("button", { name: /Comment.*before unit/i }),
    ).not.toBeInTheDocument();

    const deletedLine = screen.getAllByRole("button", {
      name: "Open actions for deleted line 31",
    })[0];
    if (!deletedLine) throw new Error("Expected a deleted-line action");
    await user.click(deletedLine);
    expect(selectLine).toHaveBeenCalledWith(31, "previous");
  });
});

describe("nextAnchorableLine", () => {
  const disjoint = [
    { startLine: 10, endLine: 11 },
    { startLine: 20, endLine: 21 },
  ];

  it("skips the lines between a unit's disjoint ranges", () => {
    // The picker prints every line in the span, so stepping by one would park
    // it on a line the provider refuses to anchor a comment to.
    expect(nextAnchorableLine(11, 1, disjoint, 10, 21)).toBe(20);
    expect(nextAnchorableLine(20, -1, disjoint, 10, 21)).toBe(11);
  });

  it("holds the current line at either end of the scope", () => {
    expect(nextAnchorableLine(21, 1, disjoint, 10, 21)).toBe(21);
    expect(nextAnchorableLine(10, -1, disjoint, 10, 21)).toBe(10);
  });

  it("steps one line at a time through a contiguous unit", () => {
    expect(nextAnchorableLine(10, 1, undefined, 10, 12)).toBe(11);
    expect(nextAnchorableLine(12, -1, undefined, 10, 12)).toBe(11);
  });
});

describe("SplitActionButton", () => {
  /** Renders one split button with both scopes of an action. */
  function renderSplit(overrides: {
    unitDisabled?: boolean;
    onUnit?: () => void;
    onConcept?: () => void;
  }) {
    return render(
      <SplitActionButton
        icon={<span />}
        label="Sign off unit"
        mobileLabel="Sign off"
        menuLabel="Choose what to sign off"
        primary={{
          label: "Sign off unit",
          onSelect: overrides.onUnit ?? vi.fn(),
          shortcut: [{ key: "s" }],
        }}
        options={[
          {
            disabled: overrides.unitDisabled,
            label: "Sign off unit",
            onSelect: overrides.onUnit ?? vi.fn(),
            shortcut: [{ key: "s" }],
          },
          {
            label: "Sign off concept",
            onSelect: overrides.onConcept ?? vi.fn(),
            shortcut: [{ key: "s", shift: true }],
          },
        ]}
      />,
    );
  }

  it("keeps the wider scope one click away without opening it first", () => {
    const onUnit = vi.fn();
    renderSplit({ onUnit });

    expect(
      screen.queryByRole("menu", { name: "Choose what to sign off" }),
    ).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /Sign off unit/ }));
    expect(onUnit).toHaveBeenCalledOnce();
  });

  it("runs the scope chosen from the menu and closes it", async () => {
    const onConcept = vi.fn();
    renderSplit({ onConcept });

    await userEvent.click(
      screen.getByRole("button", { name: "Choose what to sign off" }),
    );
    await userEvent.click(
      screen.getByRole("menuitem", { name: /Sign off concept/ }),
    );

    expect(onConcept).toHaveBeenCalledOnce();
    expect(
      screen.queryByRole("menu", { name: "Choose what to sign off" }),
    ).not.toBeInTheDocument();
  });

  it("offers a scope the reviewer cannot use as unavailable rather than absent", () => {
    // Seeing why an action is out of reach beats it vanishing: a unit with no
    // conversation of its own still belongs to a concept that has one.
    renderSplit({ unitDisabled: true });

    fireEvent.click(
      screen.getByRole("button", { name: "Choose what to sign off" }),
    );
    expect(
      screen.getByRole("menuitem", { name: /Sign off unit/ }),
    ).toBeDisabled();
  });

  it("moves focus into the menu and cycles it with the arrow keys", async () => {
    // The menu is drawn above the buttons and so precedes them in the DOM;
    // without taking focus, opening it would send a keyboard backwards.
    renderSplit({});

    await userEvent.click(
      screen.getByRole("button", { name: "Choose what to sign off" }),
    );
    const items = screen.getAllByRole("menuitem");
    expect(items[0]).toHaveFocus();

    await userEvent.keyboard("{ArrowDown}");
    expect(items[1]).toHaveFocus();
    await userEvent.keyboard("{ArrowDown}");
    expect(items[0]).toHaveFocus();
    await userEvent.keyboard("{ArrowUp}");
    expect(items[1]).toHaveFocus();
  });

  it("skips an unusable scope when walking the menu", async () => {
    renderSplit({ unitDisabled: true });

    await userEvent.click(
      screen.getByRole("button", { name: "Choose what to sign off" }),
    );
    expect(
      screen.getByRole("menuitem", { name: /Sign off concept/ }),
    ).toHaveFocus();
  });

  it("closes on Escape without letting the workspace see it", async () => {
    // Escape means something to the workspace behind this menu, so closing the
    // menu must not also cancel whatever sits under it. The key is dispatched
    // from the focused item rather than the document, because that is the only
    // path where stopping propagation can be observed at all.
    const onWorkspaceEscape = vi.fn();
    document.addEventListener("keydown", onWorkspaceEscape);
    try {
      renderSplit({});

      await userEvent.click(
        screen.getByRole("button", { name: "Choose what to sign off" }),
      );
      fireEvent.keyDown(screen.getAllByRole("menuitem")[0] as HTMLElement, {
        key: "Escape",
      });

      expect(
        screen.queryByRole("menu", { name: "Choose what to sign off" }),
      ).not.toBeInTheDocument();
      expect(
        screen.getByRole("button", { name: "Choose what to sign off" }),
      ).toHaveFocus();
      expect(onWorkspaceEscape).not.toHaveBeenCalled();
    } finally {
      document.removeEventListener("keydown", onWorkspaceEscape);
    }
  });
});

describe("reviewProviderWebUrl", () => {
  it("prefers the stored GitHub, GitLab, and Azure pull-request pages", () => {
    expect(
      reviewProviderWebUrl({
        repositoryWebUrl: "https://github.com/studie-tech/TheNinjaRPG",
        webUrl: "https://github.com/studie-tech/TheNinjaRPG/pull/79",
      }),
    ).toBe("https://github.com/studie-tech/TheNinjaRPG/pull/79");
    expect(
      reviewProviderWebUrl({
        repositoryWebUrl: "https://gitlab.com/acme/app",
        webUrl: "https://gitlab.com/acme/app/-/merge_requests/123",
      }),
    ).toBe("https://gitlab.com/acme/app/-/merge_requests/123");
    expect(
      reviewProviderWebUrl({
        repositoryWebUrl: "https://dev.azure.com/acme/project/_git/app",
        webUrl: "https://dev.azure.com/acme/project/_git/app/pullrequest/456",
      }),
    ).toBe("https://dev.azure.com/acme/project/_git/app/pullrequest/456");
  });

  it("falls back to the repository URL when the pull request has no page", () => {
    expect(
      reviewProviderWebUrl({
        repositoryWebUrl: "https://github.com/studie-tech/TheNinjaRPG",
        webUrl: "  ",
      }),
    ).toBe("https://github.com/studie-tech/TheNinjaRPG");
  });
});

describe("CopyRepositoryUrlButton", () => {
  /** Installs a clipboard the jsdom navigator does not expose. */
  function mockClipboard(writeText: ReturnType<typeof vi.fn>) {
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });
  }

  it("puts the repository URL on the clipboard", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    mockClipboard(writeText);
    render(
      <CopyRepositoryUrlButton url="https://github.com/studie-tech/TheNinjaRPG" />,
    );

    fireEvent.click(
      screen.getByRole("button", { name: "Copy repository URL" }),
    );

    await waitFor(() => {
      expect(writeText).toHaveBeenCalledWith(
        "https://github.com/studie-tech/TheNinjaRPG",
      );
    });
    expect(
      await screen.findByRole("button", { name: "Repository URL copied" }),
    ).toBeInTheDocument();
  });

  it("puts the pull request URL on the clipboard", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    mockClipboard(writeText);
    render(
      <CopyRepositoryUrlButton
        kind="pull-request"
        url="https://github.com/studie-tech/TheNinjaRPG/pull/79"
      />,
    );

    fireEvent.click(
      screen.getByRole("button", { name: "Copy pull request URL" }),
    );

    await waitFor(() => {
      expect(writeText).toHaveBeenCalledWith(
        "https://github.com/studie-tech/TheNinjaRPG/pull/79",
      );
    });
    expect(
      await screen.findByRole("button", { name: "Pull request URL copied" }),
    ).toBeInTheDocument();
  });

  it("says so when the clipboard refuses the URL", async () => {
    const writeText = vi.fn().mockRejectedValue(new Error("denied"));
    const error = vi.spyOn(toast, "error").mockImplementation(() => "toast");
    mockClipboard(writeText);
    render(
      <CopyRepositoryUrlButton url="https://github.com/studie-tech/TheNinjaRPG" />,
    );

    fireEvent.click(
      screen.getByRole("button", { name: "Copy repository URL" }),
    );

    await waitFor(() => {
      expect(error).toHaveBeenCalledWith("Could not copy the repository URL");
    });
    expect(
      screen.getByRole("button", { name: "Copy repository URL" }),
    ).toBeInTheDocument();
  });
});

describe("PullRequestDetailsDialog", () => {
  /** Builds the workspace pull request with the fields a test overrides. */
  function pullRequest(
    overrides: Partial<WorkspacePullRequest> = {},
  ): WorkspacePullRequest {
    return {
      id: "pull-request-1",
      state: "open",
      archived: false,
      number: 42,
      title: "Keep the waiting concept out of the review path",
      description: "## Why\n\nA waiting concept was still offered as work.",
      authorLogin: "reviewer",
      sourceBranch: "fix/waiting-concept",
      targetBranch: "main",
      headSha: "a".repeat(40),
      baseSha: "b".repeat(40),
      webUrl: "https://github.com/studie-tech/open-review-duck/pull/42",
      repositoryId: "repository-1",
      repositoryOwner: "studie-tech",
      repositoryName: "open-review-duck",
      repositoryWebUrl: "https://github.com/studie-tech/open-review-duck",
      provider: "github",
      ...overrides,
    };
  }

  it("formats the provider description the author wrote", () => {
    render(
      <PullRequestDetailsDialog
        pullRequest={pullRequest()}
        onClose={() => {}}
      />,
    );

    expect(
      screen.getByRole("heading", {
        name: "Keep the waiting concept out of the review path",
      }),
    ).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Why" })).toBeInTheDocument();
    expect(
      screen.getByText("A waiting concept was still offered as work."),
    ).toBeInTheDocument();
    expect(screen.getByText("reviewer")).toBeInTheDocument();
    expect(
      screen.getByRole("img", { name: "fix/waiting-concept into main" }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("link", { name: /Open on GitHub/ }),
    ).toHaveAttribute(
      "href",
      "https://github.com/studie-tech/open-review-duck/pull/42",
    );
  });

  it("names the provider when the author left no description", () => {
    render(
      <PullRequestDetailsDialog
        pullRequest={pullRequest({ description: "   ", provider: "gitlab" })}
        onClose={() => {}}
      />,
    );

    expect(
      screen.getByText("This pull request has no description on GitLab."),
    ).toBeInTheDocument();
  });

  it("closes on Escape and on the backdrop, but not on the panel", async () => {
    const onClose = vi.fn();
    const user = userEvent.setup();
    render(
      <PullRequestDetailsDialog
        pullRequest={pullRequest()}
        onClose={onClose}
      />,
    );

    await user.click(screen.getByRole("dialog"));
    expect(onClose).toHaveBeenCalledTimes(1);

    await user.click(
      screen.getByRole("heading", {
        name: "Keep the waiting concept out of the review path",
      }),
    );
    expect(onClose).toHaveBeenCalledTimes(1);

    fireEvent.keyDown(document, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(2);
  });
});

describe("ConceptMoveDialog", () => {
  /** Builds one workspace concept with the fields a test overrides. */
  function concept(
    overrides: Partial<WorkspaceConcept> = {},
  ): WorkspaceConcept {
    return {
      id: "concept-1",
      stableKey: "concept:1",
      title: "Waiting concepts leave the review path",
      rationale: "Groups the wait rules with the code that reads them.",
      reviewOrder: 0,
      changedLineCount: 40,
      fileCount: 2,
      oversized: false,
      dependencies: [],
      memberIds: ["unit-1", "unit-2"],
      status: "pending",
      signedMemberCount: 0,
      ...overrides,
    };
  }

  const others = [
    concept({
      id: "concept-2",
      title: "Sign-off refuses a paused concept",
      memberIds: ["unit-3"],
      changedLineCount: 12,
      fileCount: 1,
    }),
    concept({
      id: "concept-3",
      title: "Tests for the wait rules",
      memberIds: ["unit-4", "unit-5", "unit-6"],
      changedLineCount: 90,
      fileCount: 3,
    }),
  ];

  it("offers every concept except the one the unit is already in", async () => {
    const onSelect = vi.fn();
    const user = userEvent.setup();
    render(
      <ConceptMoveDialog
        concepts={[concept(), ...others]}
        currentConceptId="concept-1"
        pending={false}
        unitName="releaseReviewWaitsSchema"
        onSelect={onSelect}
        onClose={() => {}}
      />,
    );

    expect(screen.getByText("releaseReviewWaitsSchema")).toBeInTheDocument();
    expect(
      screen.getByText(
        "Now reviewed in Waiting concepts leave the review path",
      ),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole("button", {
        name: /Waiting concepts leave the review path/,
      }),
    ).not.toBeInTheDocument();

    const destination = screen.getByRole("button", {
      name: /Tests for the wait rules/,
    });
    expect(destination).toHaveTextContent(
      "3 units · 90 changed lines in 3 files",
    );
    expect(
      screen.getByRole("button", { name: /Sign-off refuses a paused concept/ }),
    ).toHaveTextContent("1 unit · 12 changed lines in 1 file");

    await user.click(destination);
    expect(onSelect).toHaveBeenCalledWith("concept-3");
  });

  it("warns when the move empties the concept the unit is leaving", () => {
    render(
      <ConceptMoveDialog
        concepts={[concept({ memberIds: ["unit-1"] }), ...others]}
        currentConceptId="concept-1"
        pending={false}
        unitName="releaseReviewWaitsSchema"
        onSelect={() => {}}
        onClose={() => {}}
      />,
    );

    expect(
      screen.getByText(
        "This is the last unit in its concept, so that concept is removed.",
      ),
    ).toBeInTheDocument();
  });

  it("says so when the review holds no other concept", () => {
    render(
      <ConceptMoveDialog
        concepts={[concept()]}
        currentConceptId="concept-1"
        pending={false}
        unitName="releaseReviewWaitsSchema"
        onSelect={() => {}}
        onClose={() => {}}
      />,
    );

    expect(
      screen.getByText(/no other concept to move the unit into/),
    ).toBeInTheDocument();
  });

  it("holds the dialog open while the move is being written", async () => {
    const onClose = vi.fn();
    const onSelect = vi.fn();
    const user = userEvent.setup();
    render(
      <ConceptMoveDialog
        concepts={[concept(), ...others]}
        currentConceptId="concept-1"
        pending={true}
        unitName="releaseReviewWaitsSchema"
        onSelect={onSelect}
        onClose={onClose}
      />,
    );

    fireEvent.keyDown(document, { key: "Escape" });
    await user.click(screen.getByRole("dialog"));
    expect(onClose).not.toHaveBeenCalled();

    expect(
      screen.getByRole("button", { name: /Tests for the wait rules/ }),
    ).toBeDisabled();
  });
});
