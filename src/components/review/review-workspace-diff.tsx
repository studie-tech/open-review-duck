"use client";

import { Check, ChevronDown, Clock3, FileText } from "lucide-react";
import Link from "next/link";
import {
  Fragment,
  forwardRef,
  memo,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
  useCallback,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { toast } from "sonner";
import { ShortcutHint } from "~/components/command-center";
import {
  commitsForSelection,
  type LineHistorySelection,
} from "~/lib/line-commit-history";
import { isMovedCodeLine, type MovedCodeRanges } from "~/lib/moved-code";
import type { IndexedReviewUnit } from "~/lib/review-navigation";
import { reviewShortcuts } from "~/lib/review-shortcuts";
import {
  compactSideBySideDiff,
  focusedRowRegions,
  focusedRowSpan,
  type SideBySideDiffRow,
  sideBySideDiff,
} from "~/lib/side-by-side-diff";
import { isPeekableToken, symbolPeekAttributes } from "~/lib/symbol-peek";
import {
  type HighlightedLine,
  useHighlightedSource,
} from "~/lib/syntax-highlighting";
import { cn } from "~/lib/utils";
import type { RouterOutputs } from "~/trpc/react";
import { HighlightedTokens } from "./highlighted-tokens";
import {
  type ReviewLineCommentMarker,
  ReviewLineCommentMarkers,
} from "./review-line-comment-markers";
import {
  LineHistoryControl,
  type LineHistoryView,
} from "./review-line-history-panel";
import { CONTEXT_PAGE_LINES } from "./review-workspace-constants";
import {
  SourceLineWindow,
  WORKSPACE_SOURCE_ROW_HEIGHT_PX,
} from "./source-line-window";

type WorkspaceData = RouterOutputs["review"]["workspace"];
type ReviewUnit = WorkspaceData["units"][number];

/** Renders highlighted tokens while preserving symbol-peek affordances. */
function HighlightedDiffTokens({
  line,
  lineNumber,
}: {
  line: HighlightedLine | undefined;
  lineNumber?: number;
}) {
  return (
    <HighlightedTokens
      tokens={line?.tokens ?? []}
      renderToken={({ children, className, token }) =>
        isPeekableToken(token) ? (
          <span
            {...symbolPeekAttributes(token.text, lineNumber)}
            className={cn(
              "hover:decoration-cyan/45 rounded-sm hover:underline hover:decoration-dotted hover:underline-offset-4",
              className,
            )}
          >
            {children}
          </span>
        ) : (
          <span className={className}>{children}</span>
        )
      }
    />
  );
}

/** Renders one syntax-highlighted line without adding a second code block. */
function HighlightedDiffLine({
  line,
  lineNumber,
}: {
  line: HighlightedLine | undefined;
  lineNumber?: number;
}) {
  return (
    <pre className="syntax-code min-w-0 cursor-text overflow-visible px-3 whitespace-pre-wrap break-words text-cloud select-text">
      <HighlightedDiffTokens line={line} lineNumber={lineNumber} />
    </pre>
  );
}

/** Reveals the next page beyond the unit edge, including any deferred edge gap. */
function DiffEdgeRevealButton({
  direction,
  collapsedRemaining,
  externalRemaining,
  onReveal,
}: {
  direction: -1 | 1;
  collapsedRemaining: number;
  externalRemaining: number;
  onReveal: () => void;
}) {
  const totalRemaining = collapsedRemaining + externalRemaining;
  if (totalRemaining <= 0) return null;
  const pageSize = Math.min(CONTEXT_PAGE_LINES, totalRemaining);
  const directionLabel = direction === -1 ? "above" : "below";
  const pageLines = `${pageSize} ${pageSize === 1 ? "line" : "lines"}`;
  // The count of what is left only says something when one page leaves part
  // of it hidden.
  const showsEverything = pageSize === externalRemaining;
  const ariaLabel =
    collapsedRemaining > 0 && externalRemaining > 0
      ? `Show more lines ${directionLabel}`
      : collapsedRemaining > 0
        ? `Show ${pageSize} more ${pageSize === 1 ? "line" : "lines"} ${directionLabel}`
        : `Show ${pageLines} ${directionLabel}`;
  return (
    <button
      type="button"
      aria-label={ariaLabel}
      onClick={onReveal}
      className="text-fog hover:text-cloud flex w-full items-center justify-center gap-2 border-y border-line/50 bg-surface-subtle/40 px-3 py-1.5 font-sans text-[10px] transition"
    >
      <ChevronDown className={cn("size-3", direction === -1 && "rotate-180")} />
      {collapsedRemaining > 0 && externalRemaining > 0 ? (
        <>
          Show more {directionLabel}
          <span className="text-mist">
            next {pageSize} of {totalRemaining}
          </span>
        </>
      ) : collapsedRemaining > 0 ? (
        <>
          Show {pageSize} more {pageSize === 1 ? "line" : "lines"}{" "}
          {directionLabel}
          <span className="text-mist">({collapsedRemaining} hidden)</span>
        </>
      ) : (
        <>
          Show {pageLines} {directionLabel}
          {!showsEverything && (
            <span className="text-mist">of {externalRemaining}</span>
          )}
        </>
      )}
      <ShortcutHint
        shortcut={
          direction === -1
            ? reviewShortcuts.revealContextAbove
            : reviewShortcuts.revealContextBelow
        }
      />
    </button>
  );
}

/** Reveals another page from an unchanged region inside the focused unit. */
function DiffCollapsedContextButton({
  count,
  revealedFromEnd,
  revealedFromStart,
  onReveal,
}: {
  count: number;
  revealedFromEnd: number;
  revealedFromStart: number;
  onReveal: (direction: -1 | 1) => void;
}) {
  const remaining = count - revealedFromStart - revealedFromEnd;
  const pageSize = Math.min(CONTEXT_PAGE_LINES, remaining);
  return (
    <fieldset
      aria-label={`${remaining} unchanged lines hidden`}
      className="flex w-full items-center justify-center gap-2 border-y border-line/70 bg-surface-subtle/55 px-3 py-1.5 font-sans text-[10px]"
    >
      <button
        type="button"
        aria-label={`Show ${pageSize} unchanged lines downward`}
        title={`Reveal the next ${pageSize} lines from the code above`}
        onClick={() => onReveal(1)}
        className="group text-fog hover:border-cyan/35 hover:bg-cyan/[.07] hover:text-cloud focus-visible:border-cyan/50 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-cyan flex items-center gap-1.5 rounded-full border border-line bg-panel/70 px-2.5 py-1 font-medium shadow-sm transition"
      >
        <ChevronDown className="size-3 text-cyan/80 transition-transform group-hover:translate-y-px" />
        <span>Show {pageSize} down</span>
      </button>
      <span className="text-mist min-w-28 text-center tabular-nums">
        {remaining} unchanged {remaining === 1 ? "line" : "lines"} hidden
      </span>
      <button
        type="button"
        aria-label={`Show ${pageSize} unchanged lines upward`}
        title={`Reveal the previous ${pageSize} lines from the code below`}
        onClick={() => onReveal(-1)}
        className="group text-fog hover:border-cyan/35 hover:bg-cyan/[.07] hover:text-cloud focus-visible:border-cyan/50 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-cyan flex items-center gap-1.5 rounded-full border border-line bg-panel/70 px-2.5 py-1 font-medium shadow-sm transition"
      >
        <ChevronDown className="size-3 rotate-180 text-cyan/80 transition-transform group-hover:-translate-y-px" />
        <span>Show {pageSize} up</span>
      </button>
    </fieldset>
  );
}

interface RevealedGapLines {
  fromEnd: number;
  fromStart: number;
}

export interface SideBySideUnitDiffHandle {
  revealContext: (direction: -1 | 1) => boolean;
}

/**
 * Amber already means "AI review finding" everywhere else in the workspace, so
 * a finding line stays legible as a claim rather than reading as the cyan line
 * picker, the violet composer, an addition or a deletion.
 */
const FINDING_LINE_HIGHLIGHT =
  "bg-amber-400/[.09] shadow-[inset_2px_0_0_rgb(245_158_11/.85)]";

/** Paints a selected row, the commit under the pointer, or the rest dimmed. */
function historyRowClass(
  tone: "selected" | "added" | "removed" | "dim" | undefined,
) {
  if (tone === "dim") return "opacity-40";
  if (tone === "selected") return "shadow-[inset_2px_0_0_var(--app-cyan)]";
  if (tone === "added") return "shadow-[inset_2px_0_0_var(--app-addition)]";
  if (tone === "removed") return "shadow-[inset_2px_0_0_var(--app-coral)]";
  return undefined;
}

/** Explains why a removed line inside the unit opens no actions. */
export const REMOVED_LINE_COMMENT_HINT =
  "Comments on removed lines are not supported yet. Comment on the new code, or on the pull request page.";

/**
 * Reports whether a highlighted line is the review line a row stands for.
 */
function highlightsReviewLine(
  highlightedLine: number | undefined,
  reviewLine: number | undefined,
) {
  // A context row has no review line and an unset highlight has no line
  // either, so an unguarded equality would paint every context row.
  return highlightedLine !== undefined && highlightedLine === reviewLine;
}

export interface SideBySideUnitDiffProps {
  ignoreWhitespace?: boolean;
  /** Absolute snapshot ranges shared by Files and Guided, independent of focus. */
  movedLines?: MovedCodeRanges;
  previousSource: string;
  currentSource: string;
  language: string;
  previousStartLine: number;
  currentStartLine: number;
  previousFocusRanges?: Array<{ startLine: number; endLine: number }>;
  currentFocusRanges?: Array<{ startLine: number; endLine: number }>;
  previousFocusStartLine?: number | null;
  previousFocusEndLine?: number | null;
  currentFocusStartLine?: number | null;
  currentFocusEndLine?: number | null;
  selectedLine?: number;
  keyboardLine?: number;
  findingLine?: number;
  pinnedLines?: readonly number[];
  expanded?: boolean;
  onSelectReviewLine: (line: number, side?: "current" | "previous") => void;
  /** Restricts base-line actions to owners supported by comment publication. */
  canSelectPreviousLine?: (line: number) => boolean;
  isReviewLineCollapsed?: (line: number) => boolean;
  renderBeforeLine?: (line: number) => ReactNode;
  unitMarkerLines?: ReadonlySet<number>;
  renderLineDetails?: (line: number) => ReactNode;
  /** Mounts leftover previous-side conversations when that line is not the review line. */
  renderPreviousLineDetails?: (line: number) => ReactNode;
  /** When false, skip global `review-line-*` ids so neighbor cards cannot steal navigation. */
  emitReviewLineAnchors?: boolean;
  className?: string;
  leftLineCommentMarkers?: ReadonlyMap<
    number,
    readonly ReviewLineCommentMarker[]
  >;
  rightLineCommentMarkers?: ReadonlyMap<
    number,
    readonly ReviewLineCommentMarker[]
  >;
  onOpenLineComment?: (threadExternalId: string) => void;
  /** Pull-request commits for this file, loaded after a line range is selected. */
  lineHistory?: LineHistoryView;
}

/** Pins conversation avatars to the left of a line number without nesting buttons. */
function LineCommentGutter({
  className,
  markers,
  onOpen,
}: {
  className?: string;
  markers?: readonly ReviewLineCommentMarker[];
  onOpen: (threadExternalId: string) => void;
}) {
  if (!markers?.length) return null;
  return (
    <div
      className={cn(
        "pointer-events-auto absolute top-1/2 z-10 -translate-y-1/2",
        className,
      )}
    >
      <ReviewLineCommentMarkers markers={markers} onOpen={onOpen} />
    </div>
  );
}

/** Separates the reviewed unit from surrounding source context. */
export function ReviewScopeMarker({
  edge,
  line,
}: {
  edge: "start" | "end";
  line: number;
}) {
  const label = edge === "start" ? "Unit starts" : "Unit ends";
  return (
    <div
      data-review-scope-edge={edge}
      className="my-2 flex items-center gap-3 px-4 font-sans"
    >
      <span className="text-cyan w-[66px] shrink-0 text-right text-[9px]">
        Review scope
      </span>
      <span className="h-px flex-1 bg-cyan/25" />
      <span className="border-cyan/20 bg-cyan/[.06] text-cyan rounded-full border px-2.5 py-1 text-[9px] whitespace-nowrap">
        {label} · line {line}
      </span>
    </div>
  );
}

interface DiffRowHighlightProps {
  isFinding: boolean;
  keyboardFocused: boolean;
  selected: boolean;
}

/** Keeps selection, keyboard focus and findings colored above movement dimming. */
function movedRowClass(moved: boolean, highlights: DiffRowHighlightProps) {
  return moved &&
    !highlights.isFinding &&
    !highlights.keyboardFocused &&
    !highlights.selected
    ? "grayscale"
    : undefined;
}

interface DiffRowActionProps {
  onSelect: (
    event: ReactMouseEvent<HTMLElement>,
    line: number,
    rowIndex: number,
    side?: "current" | "previous",
  ) => void;
}

interface HistoryRowProps {
  historyRow?: number;
  historyClassName?: string;
  historyColumns?: "added" | "split" | "narrow";
  historyControl?: ReactNode;
}

/**
 * Shows one line of an addition-only unit diff.
 *
 * The workspace above re-renders on scroll frames, AI stream chunks and
 * composer keystrokes, none of which move a row, so the highlight scalars
 * reach a row already reduced to booleans and a memoized row keeps its token
 * spans mounted through every event that does not touch it.
 */
const AddedUnitDiffRow = memo(function AddedUnitDiffRow({
  added,
  moved,
  anchored,
  isFinding,
  keyboardFocused,
  line,
  lineNumber,
  markers,
  historyClassName,
  historyColumns = "added",
  historyControl,
  historyRow,
  onOpenLineComment,
  onSelect,
  reviewLine,
  selected,
}: DiffRowHighlightProps &
  DiffRowActionProps &
  HistoryRowProps & {
    added: boolean;
    moved: boolean;
    anchored: boolean;
    line: HighlightedLine | undefined;
    lineNumber: number | undefined;
    markers?: readonly ReviewLineCommentMarker[];
    onOpenLineComment: (threadExternalId: string) => void;
    reviewLine: number | undefined;
  }) {
  const LineContainer = reviewLine === undefined ? "div" : "button";
  return (
    <div
      data-current-line={lineNumber}
      data-history-row={historyRow}
      data-history-columns={
        historyRow === undefined ? undefined : historyColumns
      }
      className={cn("group relative", historyClassName)}
    >
      <LineCommentGutter
        className="left-1"
        markers={markers}
        onOpen={onOpenLineComment}
      />
      <LineContainer
        data-moved-code={moved || undefined}
        {...(reviewLine !== undefined
          ? {
              type: "button" as const,
              "aria-label": `Open actions for current line ${reviewLine}`,
              onClick: (event: ReactMouseEvent<HTMLElement>) =>
                onSelect(event, reviewLine, historyRow ?? -1),
            }
          : {})}
        id={anchored ? `review-line-${reviewLine}` : undefined}
        data-review-scope={reviewLine === undefined ? "context" : "unit"}
        className={cn(
          "grid w-full grid-cols-[82px_minmax(0,1fr)] text-left",
          added ? "bg-addition/15" : "bg-surface-subtle/20",
          movedRowClass(moved, { isFinding, keyboardFocused, selected }),
          reviewLine !== undefined &&
            "cursor-pointer transition select-text hover:bg-addition/22 focus-visible:z-10 focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-cyan",
          isFinding && FINDING_LINE_HIGHLIGHT,
          selected && "bg-violet/[.055]",
          keyboardFocused &&
            "bg-cyan/[.075] shadow-[inset_2px_0_0_var(--app-cyan)]",
          reviewLine === undefined &&
            "bg-surface-subtle/15 opacity-55 transition-opacity hover:opacity-80",
        )}
      >
        <span className="flex items-center justify-end border-r border-line/60 px-2 text-addition transition select-none group-hover:text-cyan">
          {lineNumber}
        </span>
        <span className="syntax-code min-w-0 cursor-text overflow-visible px-3 whitespace-pre-wrap break-words text-cloud select-text">
          <HighlightedDiffTokens line={line} lineNumber={lineNumber} />
        </span>
      </LineContainer>
      {historyControl}
    </div>
  );
});

/** Tailwind's `sm` breakpoint, where a row fits both sides of the diff. */
const SIDE_BY_SIDE_DIFF_QUERY = "(min-width: 40rem)";

/** Watches the viewport for the width the two-column diff needs. */
function subscribeSideBySideWidth(onStoreChange: () => void) {
  const query = window.matchMedia(SIDE_BY_SIDE_DIFF_QUERY);
  query.addEventListener("change", onStoreChange);
  return () => query.removeEventListener("change", onStoreChange);
}

/** Reports whether the viewport has room for the two-column diff. */
function sideBySideWidth() {
  return window.matchMedia(SIDE_BY_SIDE_DIFF_QUERY).matches;
}

/** Assumes the two-column diff where there is no viewport to measure. */
function serverSideBySideWidth() {
  return true;
}

/**
 * Shows one aligned base/head row of a unit diff.
 *
 * The wide and the narrow layout differ in structure rather than in styling,
 * so the row picks one: an expanded file holds hundreds of rows, and mounting
 * both layouts behind visibility classes would double every token span.
 *
 * Memoized for the same reason as `AddedUnitDiffRow`: an expanded file holds
 * hundreds of rows whose tokens no workspace event changes.
 */
const SplitUnitDiffRow = memo(function SplitUnitDiffRow({
  currentLine,
  currentMoved,
  currentLineNumber,
  currentMarkers,
  currentReviewLine,
  isFinding,
  keyboardFocused,
  kind,
  historyClassName,
  historyColumns,
  historyControl,
  historyRow,
  onOpenLineComment,
  onSelect,
  previousLine,
  previousMoved,
  previousLineNumber,
  previousMarkers,
  previousReviewLine,
  previousCommentHint,
  selected,
  sideBySide,
}: DiffRowHighlightProps &
  DiffRowActionProps &
  HistoryRowProps & {
    currentLine: HighlightedLine | undefined;
    currentMoved: boolean;
    currentLineNumber: number | undefined;
    currentMarkers?: readonly ReviewLineCommentMarker[];
    currentReviewLine: number | undefined;
    kind: SideBySideDiffRow["kind"];
    onOpenLineComment: (threadExternalId: string) => void;
    previousLine: HighlightedLine | undefined;
    previousMoved: boolean;
    previousLineNumber: number | undefined;
    previousMarkers?: readonly ReviewLineCommentMarker[];
    previousReviewLine: number | undefined;
    /** Says why a removed line in the unit cannot be selected. */
    previousCommentHint?: string;
    sideBySide: boolean;
  }) {
  // A row commentable on both sides is commented through the head line, so at
  // most one side carries the provider line and the other is always unset.
  const reviewLine = currentReviewLine ?? previousReviewLine;
  const previousMoveClass = movedRowClass(previousMoved, {
    isFinding,
    keyboardFocused,
    selected,
  });
  const currentMoveClass = movedRowClass(currentMoved, {
    isFinding,
    keyboardFocused,
    selected,
  });
  const historyAttributes = {
    "data-current-line": currentLineNumber,
    "data-history-row": historyRow,
    "data-history-columns":
      historyRow === undefined
        ? undefined
        : (historyColumns ?? (sideBySide ? "split" : "narrow")),
  };
  if (sideBySide) {
    return (
      <div
        {...historyAttributes}
        data-review-scope={reviewLine === undefined ? "context" : "unit"}
        className={cn(
          "group relative grid grid-cols-[56px_minmax(0,1fr)_56px_minmax(0,1fr)]",
          reviewLine === undefined &&
            "bg-surface-subtle/15 opacity-55 transition-opacity hover:opacity-80",
          historyClassName,
        )}
      >
        <LineCommentGutter
          className="left-0.5"
          markers={previousMarkers}
          onOpen={onOpenLineComment}
        />
        <LineCommentGutter
          className="left-1/2"
          markers={currentMarkers}
          onOpen={onOpenLineComment}
        />
        {previousReviewLine !== undefined ? (
          <button
            data-moved-code={previousMoved || undefined}
            type="button"
            aria-label={`Open actions for deleted line ${previousReviewLine}`}
            onClick={(event) =>
              onSelect(event, previousReviewLine, historyRow ?? -1, "previous")
            }
            className={cn(
              "group col-span-2 grid min-w-0 cursor-pointer grid-cols-[56px_minmax(0,1fr)] bg-red-400/15 text-left transition select-text hover:bg-red-400/22 focus-visible:z-10 focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-cyan",
              previousMoveClass,
              isFinding && FINDING_LINE_HIGHLIGHT,
              selected && "bg-violet/[.055]",
              keyboardFocused &&
                "bg-cyan/[.075] shadow-[inset_2px_0_0_var(--app-cyan)]",
            )}
          >
            <span className="flex items-center justify-end border-r border-line/60 bg-red-400/10 px-2 text-red-700 transition select-none group-hover:text-cyan dark:text-red-200">
              {previousLineNumber}
            </span>
            <HighlightedDiffLine line={previousLine} />
          </button>
        ) : (
          <>
            <span
              data-moved-code={previousMoved || undefined}
              title={previousCommentHint}
              className={cn(
                "flex justify-end border-r border-line/60 px-2 text-fog select-none",
                (kind === "deleted" || kind === "modified") &&
                  "bg-red-400/10 text-red-700 dark:text-red-200",
                previousMoveClass,
              )}
            >
              {previousLineNumber}
            </span>
            <div
              data-moved-code={previousMoved || undefined}
              title={previousCommentHint}
              className={cn(
                "min-w-0 border-r border-line",
                (kind === "deleted" || kind === "modified") && "bg-red-400/15",
                previousMoveClass,
              )}
            >
              <HighlightedDiffLine line={previousLine} />
            </div>
          </>
        )}
        {currentLineNumber === undefined ? (
          <span className="col-span-2" />
        ) : currentReviewLine === undefined ? (
          <div
            data-moved-code={currentMoved || undefined}
            className={cn(
              "col-span-2 grid min-w-0 grid-cols-[56px_minmax(0,1fr)] text-fog",
              (kind === "added" || kind === "modified") && "bg-addition/15",
              currentMoveClass,
            )}
          >
            <span
              className={cn(
                "flex justify-end border-r border-line/60 px-2 select-none",
                (kind === "added" || kind === "modified") &&
                  "bg-addition/12 text-addition",
              )}
            >
              {currentLineNumber}
            </span>
            <span className="syntax-code min-w-0 cursor-text overflow-visible px-3 whitespace-pre-wrap break-words text-cloud select-text">
              <HighlightedDiffTokens
                line={currentLine}
                lineNumber={currentLineNumber}
              />
            </span>
          </div>
        ) : (
          <button
            data-moved-code={currentMoved || undefined}
            type="button"
            aria-label={`Open actions for current line ${currentReviewLine}`}
            onClick={(event) =>
              onSelect(event, currentReviewLine, historyRow ?? -1)
            }
            className={cn(
              "group col-span-2 grid min-w-0 cursor-pointer grid-cols-[56px_minmax(0,1fr)] text-left text-fog transition select-text hover:bg-cyan/[.045] focus-visible:z-10 focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-cyan",
              (kind === "added" || kind === "modified") &&
                "bg-addition/15 hover:bg-addition/22",
              currentMoveClass,
              isFinding && FINDING_LINE_HIGHLIGHT,
              selected && "bg-violet/[.055]",
              keyboardFocused &&
                "bg-cyan/[.075] shadow-[inset_2px_0_0_var(--app-cyan)]",
            )}
          >
            <span
              className={cn(
                "flex items-center justify-end border-r border-line/60 px-2 transition select-none group-hover:text-cyan",
                (kind === "added" || kind === "modified") &&
                  "bg-addition/12 text-addition",
              )}
            >
              {currentLineNumber}
            </span>
            <span className="syntax-code min-w-0 cursor-text overflow-visible px-3 whitespace-pre-wrap break-words text-cloud select-text">
              <HighlightedDiffTokens
                line={currentLine}
                lineNumber={currentLineNumber}
              />
            </span>
          </button>
        )}
        {historyControl}
      </div>
    );
  }
  return (
    <div
      {...historyAttributes}
      data-review-scope={reviewLine === undefined ? "context" : "unit"}
      className={cn(
        "group relative",
        reviewLine === undefined &&
          "bg-surface-subtle/15 opacity-55 transition-opacity hover:opacity-80",
        historyClassName,
      )}
    >
      {kind === "unchanged" ? (
        <div
          data-moved-code={currentMoved || previousMoved || undefined}
          className={cn(
            "relative grid grid-cols-[56px_56px_minmax(0,1fr)]",
            movedRowClass(currentMoved || previousMoved, {
              isFinding,
              keyboardFocused,
              selected,
            }),
            isFinding && FINDING_LINE_HIGHLIGHT,
            selected && "bg-violet/[.055]",
            keyboardFocused &&
              "bg-cyan/[.075] shadow-[inset_2px_0_0_var(--app-cyan)]",
          )}
        >
          <LineCommentGutter
            className="left-0.5"
            markers={previousMarkers}
            onOpen={onOpenLineComment}
          />
          <LineCommentGutter
            className="left-[56px]"
            markers={currentMarkers}
            onOpen={onOpenLineComment}
          />
          <span className="text-fog border-r border-line/60 px-2 text-right select-none">
            {previousLineNumber}
          </span>
          {currentReviewLine !== undefined ? (
            <button
              type="button"
              aria-label={`Open actions for current line ${currentReviewLine}`}
              onClick={(event) =>
                onSelect(event, currentReviewLine, historyRow ?? -1)
              }
              className="group col-span-2 grid min-w-0 cursor-pointer grid-cols-[56px_minmax(0,1fr)] text-left text-fog transition select-text hover:bg-cyan/[.045] focus-visible:z-10 focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-cyan"
            >
              <span className="flex items-center justify-end border-r border-line/60 px-2 transition select-none group-hover:text-cyan">
                {currentLineNumber}
              </span>
              <span className="syntax-code min-w-0 cursor-text overflow-visible px-3 whitespace-pre-wrap break-words text-cloud select-text">
                <HighlightedDiffTokens
                  line={currentLine}
                  lineNumber={currentLineNumber}
                />
              </span>
            </button>
          ) : (
            <>
              <span className="text-fog border-r border-line/60 px-2 text-right select-none">
                {currentLineNumber}
              </span>
              <span className="syntax-code min-w-0 cursor-text overflow-visible px-3 whitespace-pre-wrap break-words text-cloud select-text">
                <HighlightedDiffTokens
                  line={currentLine}
                  lineNumber={currentLineNumber}
                />
              </span>
            </>
          )}
        </div>
      ) : (
        <>
          {previousLine &&
            (previousReviewLine !== undefined ? (
              <div className="relative">
                <LineCommentGutter
                  className="left-0.5"
                  markers={previousMarkers}
                  onOpen={onOpenLineComment}
                />
                <button
                  data-moved-code={previousMoved || undefined}
                  type="button"
                  aria-label={`Open actions for deleted line ${previousReviewLine}`}
                  onClick={(event) =>
                    onSelect(
                      event,
                      previousReviewLine,
                      historyRow ?? -1,
                      "previous",
                    )
                  }
                  className={cn(
                    "group grid w-full cursor-pointer grid-cols-[56px_56px_minmax(0,1fr)] bg-red-400/15 text-left transition select-text hover:bg-red-400/22 focus-visible:z-10 focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-cyan",
                    previousMoveClass,
                    isFinding && FINDING_LINE_HIGHLIGHT,
                    selected && "bg-violet/[.055]",
                    keyboardFocused &&
                      "bg-cyan/[.075] shadow-[inset_2px_0_0_var(--app-cyan)]",
                  )}
                >
                  <span className="bg-red-400/10 px-2 text-right text-red-700 select-none dark:text-red-200">
                    {previousLineNumber}
                  </span>
                  <span className="flex items-center justify-center border-x border-line/60 px-2 text-red-700 transition select-none group-hover:text-cyan dark:text-red-200">
                    −
                  </span>
                  <HighlightedDiffLine line={previousLine} />
                </button>
              </div>
            ) : (
              <div
                data-moved-code={previousMoved || undefined}
                title={previousCommentHint}
                className={cn(
                  "relative grid grid-cols-[56px_56px_minmax(0,1fr)] bg-red-400/15",
                  previousMoveClass,
                )}
              >
                <LineCommentGutter
                  className="left-0.5"
                  markers={previousMarkers}
                  onOpen={onOpenLineComment}
                />
                <span className="bg-red-400/10 px-2 text-right text-red-700 select-none dark:text-red-200">
                  {previousLineNumber}
                </span>
                <span className="border-x border-line/60 px-2 text-center text-red-700 select-none dark:text-red-200">
                  −
                </span>
                <HighlightedDiffLine line={previousLine} />
              </div>
            ))}
          {currentLine &&
            (currentReviewLine !== undefined ? (
              <div className="relative">
                <LineCommentGutter
                  className="left-0.5"
                  markers={currentMarkers}
                  onOpen={onOpenLineComment}
                />
                <button
                  data-moved-code={currentMoved || undefined}
                  type="button"
                  aria-label={`Open actions for current line ${currentReviewLine}`}
                  onClick={(event) =>
                    onSelect(event, currentReviewLine, historyRow ?? -1)
                  }
                  className={cn(
                    "group grid w-full cursor-pointer grid-cols-[56px_56px_minmax(0,1fr)] bg-addition/15 text-left transition select-text hover:bg-addition/22 focus-visible:z-10 focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-cyan",
                    currentMoveClass,
                    isFinding && FINDING_LINE_HIGHLIGHT,
                    selected && "bg-violet/[.055]",
                    keyboardFocused &&
                      "bg-cyan/[.075] shadow-[inset_2px_0_0_var(--app-cyan)]",
                  )}
                >
                  <span className="px-2 text-right text-addition select-none">
                    {currentLineNumber}
                  </span>
                  <span className="flex items-center justify-center border-x border-line/60 px-2 text-addition transition select-none group-hover:text-cyan">
                    +
                  </span>
                  <span className="syntax-code min-w-0 cursor-text overflow-visible px-3 whitespace-pre-wrap break-words text-cloud select-text">
                    <HighlightedDiffTokens
                      line={currentLine}
                      lineNumber={currentLineNumber}
                    />
                  </span>
                </button>
              </div>
            ) : (
              <div
                data-moved-code={currentMoved || undefined}
                className={cn(
                  "relative grid grid-cols-[56px_56px_minmax(0,1fr)] bg-addition/15",
                  currentMoveClass,
                )}
              >
                <LineCommentGutter
                  className="left-0.5"
                  markers={currentMarkers}
                  onOpen={onOpenLineComment}
                />
                <span className="px-2 text-right text-addition select-none">
                  {currentLineNumber}
                </span>
                <span className="border-x border-line/60 px-2 text-center text-addition select-none">
                  +
                </span>
                <span className="syntax-code min-w-0 cursor-text overflow-visible px-3 whitespace-pre-wrap break-words text-cloud select-text">
                  <HighlightedDiffTokens
                    line={currentLine}
                    lineNumber={currentLineNumber}
                  />
                </span>
              </div>
            ))}
        </>
      )}
      {historyControl}
    </div>
  );
});

/** Shows a focused base/head diff with aligned line actions. */
export const SideBySideUnitDiff = forwardRef<
  SideBySideUnitDiffHandle,
  SideBySideUnitDiffProps
>(function SideBySideUnitDiff(
  {
    previousSource,
    currentSource,
    language,
    previousStartLine,
    currentStartLine,
    previousFocusRanges,
    currentFocusRanges,
    previousFocusStartLine,
    previousFocusEndLine,
    currentFocusStartLine,
    currentFocusEndLine,
    selectedLine,
    keyboardLine,
    findingLine,
    pinnedLines = [],
    ignoreWhitespace = false,
    movedLines,
    expanded = false,
    onSelectReviewLine,
    canSelectPreviousLine,
    isReviewLineCollapsed,
    renderBeforeLine,
    unitMarkerLines,
    renderLineDetails,
    renderPreviousLineDetails,
    emitReviewLineAnchors = true,
    className,
    leftLineCommentMarkers,
    rightLineCommentMarkers,
    onOpenLineComment,
    lineHistory,
  },
  ref,
) {
  // The workspace rebuilds the line handler on every render, so the rows reach
  // it through a ref: memoized rows can then sit out unrelated updates.
  const lineHandlerRef = useRef(onSelectReviewLine);
  useEffect(() => {
    lineHandlerRef.current = onSelectReviewLine;
  }, [onSelectReviewLine]);
  const commentOpenRef = useRef(onOpenLineComment);
  useEffect(() => {
    commentOpenRef.current = onOpenLineComment;
  }, [onOpenLineComment]);
  const openLineComment = useCallback((threadExternalId: string) => {
    commentOpenRef.current?.(threadExternalId);
  }, []);
  // One subscription for the whole diff: the rows below read the breakpoint
  // from it instead of each mounting a wide and a narrow copy of itself.
  const sideBySide = useSyncExternalStore(
    subscribeSideBySideWidth,
    sideBySideWidth,
    serverSideBySideWidth,
  );
  const previousLines = useHighlightedSource(previousSource, language);
  const currentLines = useHighlightedSource(currentSource, language);
  const rows = useMemo(
    () => sideBySideDiff(previousSource, currentSource, ignoreWhitespace),
    [currentSource, previousSource, ignoreWhitespace],
  );
  const focusRange = useMemo(() => {
    const previousRanges =
      previousFocusRanges ??
      (previousFocusStartLine === null
        ? []
        : [
            {
              startLine: previousFocusStartLine ?? previousStartLine,
              endLine:
                previousFocusEndLine ??
                previousStartLine + Math.max(0, previousLines.length - 1),
            },
          ]);
    const currentRanges =
      currentFocusRanges ??
      (currentFocusStartLine === null
        ? []
        : [
            {
              startLine: currentFocusStartLine ?? currentStartLine,
              endLine:
                currentFocusEndLine ??
                currentStartLine + Math.max(0, currentLines.length - 1),
            },
          ]);
    const previousStart =
      previousRanges.length > 0
        ? Math.min(...previousRanges.map(({ startLine }) => startLine))
        : undefined;
    const previousEnd =
      previousRanges.length > 0
        ? Math.max(...previousRanges.map(({ endLine }) => endLine))
        : undefined;
    const currentStart =
      currentRanges.length > 0
        ? Math.min(...currentRanges.map(({ startLine }) => startLine))
        : undefined;
    const currentEnd =
      currentRanges.length > 0
        ? Math.max(...currentRanges.map(({ endLine }) => endLine))
        : undefined;
    const span = focusedRowSpan({
      rows,
      previousStartLine,
      currentStartLine,
      previousRanges,
      currentRanges,
      multiRange:
        previousFocusRanges !== undefined || currentFocusRanges !== undefined,
    });
    return {
      start: span.start,
      end: span.end,
      previousStart,
      previousEnd,
      currentStart,
      currentEnd,
      previousRanges,
      currentRanges,
      // Only a declaration stating several ranges leaves gaps holding other
      // declarations; a single range has none, and asking for its regions
      // would collapse the surrounding source a reviewer paged in.
      ownRegions:
        previousFocusRanges !== undefined || currentFocusRanges !== undefined
          ? focusedRowRegions({
              rows,
              previousStartLine,
              currentStartLine,
              previousRanges,
              currentRanges,
            })
          : undefined,
    };
  }, [
    currentFocusEndLine,
    currentFocusRanges,
    currentFocusStartLine,
    currentLines.length,
    currentStartLine,
    previousFocusEndLine,
    previousFocusRanges,
    previousFocusStartLine,
    previousLines.length,
    previousStartLine,
    rows,
  ]);
  const [contextBeforeRows, setContextBeforeRows] = useState(0);
  const [contextAfterRows, setContextAfterRows] = useState(0);
  const visibleRowStart = expanded
    ? 0
    : Math.max(0, focusRange.start - contextBeforeRows);
  const visibleRowEnd = expanded
    ? rows.length
    : Math.min(rows.length, focusRange.end + contextAfterRows);
  const visibleRows = useMemo(
    () => rows.slice(visibleRowStart, visibleRowEnd),
    [rows, visibleRowEnd, visibleRowStart],
  );
  const hasExplicitFocus =
    previousFocusRanges !== undefined ||
    currentFocusRanges !== undefined ||
    previousFocusStartLine !== undefined ||
    previousFocusEndLine !== undefined ||
    currentFocusStartLine !== undefined ||
    currentFocusEndLine !== undefined;
  const focusedRows = rows.slice(focusRange.start, focusRange.end);
  const explicitFocusHasDiff = focusedRows.some(
    (row) => row.kind !== "unchanged",
  );
  const compactRows = useMemo(() => {
    if (expanded) {
      return visibleRows.map((row, rowIndex) => ({
        kind: "row" as const,
        row,
        rowIndex,
      }));
    }
    const focusStart = Math.max(0, focusRange.start - visibleRowStart);
    const focusEnd = Math.min(
      visibleRows.length,
      Math.max(focusStart, focusRange.end - visibleRowStart),
    );
    const hasFocusWindow = hasExplicitFocus && focusEnd > focusStart;
    return compactSideBySideDiff(visibleRows, 3, {
      pinnedRowIndexes: unitMarkerLines
        ? visibleRows.flatMap((row, index) =>
            (row.currentIndex !== undefined &&
              unitMarkerLines.has(currentStartLine + row.currentIndex)) ||
            (row.previousIndex !== undefined &&
              unitMarkerLines.has(previousStartLine + row.previousIndex))
              ? [index]
              : [],
          )
        : undefined,
      // Keep undiffed focus windows fully expanded.
      requiredRange:
        hasFocusWindow && !explicitFocusHasDiff
          ? { start: focusStart, end: focusEnd }
          : undefined,
      // Never recollapse paged surrounding file context — that yanks scroll.
      collapseWithin: hasFocusWindow
        ? { start: focusStart, end: focusEnd }
        : undefined,
      // Keep unit edges visible so trail compact never stacks with "show below".
      pinRangeEnds: hasFocusWindow && explicitFocusHasDiff ? 2 : 0,
      ownRegions: focusRange.ownRegions?.map(({ start, end }) => ({
        start: start - visibleRowStart,
        end: end - visibleRowStart,
      })),
    });
  }, [
    explicitFocusHasDiff,
    expanded,
    unitMarkerLines,
    currentStartLine,
    previousStartLine,
    focusRange.end,
    focusRange.ownRegions,
    focusRange.start,
    hasExplicitFocus,
    visibleRowStart,
    visibleRows,
  ]);
  const [revealedGapLines, setRevealedGapLines] = useState<
    Map<string, RevealedGapLines>
  >(() => new Map());
  const revealCollapsedGap = useCallback(
    (key: string, count: number, direction: -1 | 1) => {
      setRevealedGapLines((current) => {
        const revealed = current.get(key) ?? { fromEnd: 0, fromStart: 0 };
        const revealedTotal = revealed.fromStart + revealed.fromEnd;
        if (revealedTotal >= count) return current;
        const pageSize = Math.min(CONTEXT_PAGE_LINES, count - revealedTotal);
        const nextRevealed =
          direction === 1
            ? { ...revealed, fromStart: revealed.fromStart + pageSize }
            : { ...revealed, fromEnd: revealed.fromEnd + pageSize };
        const next = new Map(current);
        next.set(key, nextRevealed);
        return next;
      });
    },
    [],
  );
  const revealEdge = useCallback(
    (direction: -1 | 1) => {
      const collapsedGaps = compactRows.filter(
        (
          item,
        ): item is Extract<
          (typeof compactRows)[number],
          { kind: "collapsed" }
        > => item.kind === "collapsed",
      );
      // Expand the collapse nearest the edge being scrolled, so pinned unit
      // ends still let ArrowUp/Down unfold the interior toward that edge.
      const gap = direction === -1 ? collapsedGaps[0] : collapsedGaps.at(-1);
      if (gap) {
        const key = `${visibleRowStart + gap.rowStart}-${visibleRowStart + gap.rowEnd}`;
        const revealed = revealedGapLines.get(key) ?? {
          fromEnd: 0,
          fromStart: 0,
        };
        if (revealed.fromStart + revealed.fromEnd < gap.count) {
          revealCollapsedGap(key, gap.count, direction);
          return true;
        }
      }
      if (direction === -1 && visibleRowStart > 0) {
        setContextBeforeRows((current) =>
          Math.min(focusRange.start, current + CONTEXT_PAGE_LINES),
        );
        return true;
      }
      if (direction === 1 && visibleRowEnd < rows.length) {
        setContextAfterRows((current) =>
          Math.min(rows.length - focusRange.end, current + CONTEXT_PAGE_LINES),
        );
        return true;
      }
      return false;
    },
    [
      compactRows,
      focusRange.end,
      focusRange.start,
      revealCollapsedGap,
      revealedGapLines,
      rows.length,
      visibleRowEnd,
      visibleRowStart,
    ],
  );
  // File-context paging only — unit interior uses in-flow collapse buttons.
  const leadingCollapsedRemaining = 0;
  const trailingCollapsedRemaining = 0;
  useImperativeHandle(
    ref,
    () => ({
      revealContext(direction) {
        return revealEdge(direction);
      },
    }),
    [revealEdge],
  );
  const displayItems = useMemo(
    () =>
      compactRows.flatMap((item) => {
        if (item.kind === "row") return [item];
        const key = `${visibleRowStart + item.rowStart}-${visibleRowStart + item.rowEnd}`;
        const revealed = revealedGapLines.get(key) ?? {
          fromEnd: 0,
          fromStart: 0,
        };
        const revealedTotal = Math.min(
          revealed.fromStart + revealed.fromEnd,
          item.count,
        );
        if (revealedTotal === 0) return [item];
        if (revealedTotal === item.count) {
          return visibleRows
            .slice(item.rowStart, item.rowEnd)
            .map((row, index) => ({
              kind: "row" as const,
              row,
              rowIndex: item.rowStart + index,
            }));
        }

        const before = visibleRows
          .slice(item.rowStart, item.rowStart + revealed.fromStart)
          .map((row, index) => ({
            kind: "row" as const,
            row,
            rowIndex: item.rowStart + index,
          }));
        const afterStart = item.rowEnd - revealed.fromEnd;
        const after = visibleRows
          .slice(afterStart, item.rowEnd)
          .map((row, index) => ({
            kind: "row" as const,
            row,
            rowIndex: afterStart + index,
          }));
        return [...before, item, ...after];
      }),
    [compactRows, revealedGapLines, visibleRowStart, visibleRows],
  );
  const additionOnly =
    focusedRows.length > 0 && focusedRows.every((row) => row.kind === "added");
  const scopeStartLine = focusRange.currentStart ?? focusRange.previousStart;
  const scopeEndLine = focusRange.currentEnd ?? focusRange.previousEnd;
  const showsContextBefore = visibleRowStart < focusRange.start;
  const showsContextAfter = visibleRowEnd > focusRange.end;

  /** Returns the provider-commentable line represented by one focused row. */
  function reviewLineForRow(row: (typeof rows)[number]) {
    const currentLine =
      row.currentIndex === undefined
        ? undefined
        : currentStartLine + row.currentIndex;
    if (
      currentLine !== undefined &&
      focusRange.currentRanges.some(
        ({ startLine, endLine }) =>
          currentLine >= startLine && currentLine <= endLine,
      )
    ) {
      return currentLine;
    }
    const previousLine =
      row.previousIndex === undefined
        ? undefined
        : previousStartLine + row.previousIndex;
    return previousLine !== undefined &&
      (canSelectPreviousLine?.(previousLine) ?? true) &&
      focusRange.previousRanges.some(
        ({ startLine, endLine }) =>
          previousLine >= startLine && previousLine <= endLine,
      )
      ? previousLine
      : undefined;
  }

  const [historyRange, setHistoryRange] = useState<{
    start: number;
    end: number;
  }>();
  const [historyOpen, setHistoryOpen] = useState(false);
  const [hoveredCommit, setHoveredCommit] = useState<string>();
  const historyAnchorRef = useRef<number | undefined>(undefined);
  const historyDragRef = useRef<{
    start: number;
    pointerId: number;
    moved: boolean;
  } | null>(null);
  const suppressHistoryClick = useRef(false);
  const historyTextPointerRef = useRef<
    | {
        pointerId: number;
        x: number;
        y: number;
      }
    | undefined
  >(undefined);
  useEffect(() => {
    if (historyRange) lineHistory?.onRequest();
  }, [historyRange, lineHistory]);
  /** Opens the line actions unless the click selects commit history. */
  const selectReviewLine = useCallback(
    (
      event: ReactMouseEvent<HTMLElement>,
      line: number,
      rowIndex: number,
      side?: "current" | "previous",
    ) => {
      if (suppressHistoryClick.current) {
        suppressHistoryClick.current = false;
        return;
      }
      if (lineHistory && event.shiftKey && rowIndex >= 0) {
        const anchor = historyAnchorRef.current ?? rowIndex;
        historyAnchorRef.current = anchor;
        setHistoryRange({ start: anchor, end: rowIndex });
        setHistoryOpen(false);
        return;
      }
      if (
        event.detail > 0 &&
        typeof window !== "undefined" &&
        window.getSelection()?.isCollapsed === false
      ) {
        return;
      }
      if (side === "previous") lineHandlerRef.current(line, side);
      else lineHandlerRef.current(line);
    },
    [lineHistory],
  );
  /** Reads the diff row under a pointer when it lands in a line-number gutter. */
  const historyRowAt = (clientX: number, clientY: number) => {
    if (typeof document.elementFromPoint !== "function") return undefined;
    const element = document.elementFromPoint(clientX, clientY);
    if (!(element instanceof Element)) return undefined;
    if (element.closest("[data-history-control]")) return undefined;
    const row = element.closest("[data-history-row]");
    if (!(row instanceof HTMLElement)) return undefined;
    const bounds = row.getBoundingClientRect();
    const x = clientX - bounds.left;
    const columns = row.dataset.historyColumns;
    const gutter = columns === "added" ? 82 : 56;
    const inGutter =
      columns === "split"
        ? x <= gutter ||
          (x >= bounds.width / 2 && x < bounds.width / 2 + gutter)
        : x <= (columns === "narrow" ? 112 : gutter);
    if (!inGutter) return undefined;
    const index = Number(row.dataset.historyRow);
    return Number.isInteger(index) ? index : undefined;
  };
  /** Starts a line-range drag from a gutter pointer. */
  const beginHistoryDrag = (event: React.PointerEvent<HTMLElement>) => {
    if (!lineHistory || event.button !== 0 || event.shiftKey) return;
    const target = event.target;
    historyTextPointerRef.current =
      target instanceof Element &&
      target.closest(".syntax-code") &&
      event.currentTarget.contains(target)
        ? { pointerId: event.pointerId, x: event.clientX, y: event.clientY }
        : undefined;
    const row = historyRowAt(event.clientX, event.clientY);
    if (row === undefined) return;
    historyDragRef.current = {
      start: row,
      pointerId: event.pointerId,
      moved: false,
    };
  };
  /** Extends the dragged line range as the pointer crosses gutters. */
  const moveHistoryDrag = (event: React.PointerEvent<HTMLElement>) => {
    const drag = historyDragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    const row = historyRowAt(event.clientX, event.clientY);
    if (row === undefined || row === drag.start) return;
    if (!drag.moved) event.currentTarget.setPointerCapture(event.pointerId);
    drag.moved = true;
    historyAnchorRef.current = drag.start;
    setHistoryRange({ start: drag.start, end: row });
  };
  /** Keeps a finished drag from also opening the line actions. */
  const endHistoryDrag = (event: React.PointerEvent<HTMLElement>) => {
    const textStart = historyTextPointerRef.current;
    const selectedCode =
      textStart !== undefined &&
      textStart.pointerId === event.pointerId &&
      Math.hypot(event.clientX - textStart.x, event.clientY - textStart.y) > 4;
    historyTextPointerRef.current = undefined;
    const drag = historyDragRef.current;
    if (drag?.pointerId === event.pointerId) {
      historyDragRef.current = null;
      if (drag.moved) {
        suppressHistoryClick.current = true;
        window.setTimeout(() => {
          suppressHistoryClick.current = false;
        }, 0);
        return;
      }
    }
    if (!lineHistory || !selectedCode || event.type === "pointercancel") return;
    const selection = window.getSelection();
    if (!selection || selection.isCollapsed) return;
    /** Maps a selected code endpoint to a row in this diff only. */
    const selectedRow = (node: Node | null) => {
      const element = node instanceof Element ? node : node?.parentElement;
      if (!element?.closest(".syntax-code")) return undefined;
      const row = element.closest<HTMLElement>("[data-history-row]");
      if (!row || !event.currentTarget.contains(row)) return undefined;
      const index = Number(row.dataset.historyRow);
      return Number.isInteger(index) ? index : undefined;
    };
    const start = selectedRow(selection.anchorNode);
    const end = selectedRow(selection.focusNode);
    if (start === undefined || end === undefined) return;
    historyAnchorRef.current = start;
    setHistoryRange({ start, end });
    setHistoryOpen(false);
    setHoveredCommit(undefined);
  };

  const historySelection = useMemo(() => {
    if (!historyRange) return undefined;
    const start = Math.min(historyRange.start, historyRange.end);
    const end = Math.max(historyRange.start, historyRange.end);
    const selection: LineHistorySelection = {
      baseLines: [],
      headLines: [],
      removedBaseLines: [],
      addedHeadLines: [],
      changedBaseLines: [],
      changedHeadLines: [],
    };
    for (let index = start; index <= end; index += 1) {
      const row = rows[index];
      if (!row) continue;
      const base =
        row.previousIndex === undefined
          ? undefined
          : previousStartLine + row.previousIndex;
      const head =
        row.currentIndex === undefined
          ? undefined
          : currentStartLine + row.currentIndex;
      if (base !== undefined) selection.baseLines.push(base);
      if (head !== undefined) selection.headLines.push(head);
      if (base !== undefined && head === undefined) {
        selection.removedBaseLines.push(base);
      } else if (head !== undefined && base === undefined) {
        selection.addedHeadLines.push(head);
      } else if (
        base !== undefined &&
        head !== undefined &&
        row.kind !== "unchanged"
      ) {
        selection.changedBaseLines.push(base);
        selection.changedHeadLines.push(head);
      }
    }
    return selection;
  }, [currentStartLine, historyRange, previousStartLine, rows]);
  const hoveredHistory = lineHistory?.commits.find(
    (commit) => commit.sha === hoveredCommit,
  );
  /** Builds the selection chrome for one absolute diff row. */
  const historyForRow = (index: number) => {
    if (!lineHistory) return {};
    const start =
      historyRange === undefined
        ? undefined
        : Math.min(historyRange.start, historyRange.end);
    const end =
      historyRange === undefined
        ? undefined
        : Math.max(historyRange.start, historyRange.end);
    let tone: "selected" | "added" | "removed" | "dim" | undefined;
    if (
      start !== undefined &&
      end !== undefined &&
      index >= start &&
      index <= end
    ) {
      const row = rows[index];
      const base =
        row?.previousIndex === undefined
          ? undefined
          : previousStartLine + row.previousIndex;
      const head =
        row?.currentIndex === undefined
          ? undefined
          : currentStartLine + row.currentIndex;
      const ownsBase =
        base !== undefined && hoveredHistory?.baseLines.includes(base);
      const ownsHead =
        head !== undefined && hoveredHistory?.headLines.includes(head);
      tone = !hoveredHistory
        ? "selected"
        : ownsHead
          ? "added"
          : ownsBase
            ? "removed"
            : "dim";
    }
    return {
      historyRow: index,
      historyClassName: historyRowClass(tone),
      historyControl:
        lineHistory && historySelection && index === end ? (
          <LineHistoryControl
            commits={commitsForSelection(lineHistory.commits, historySelection)}
            history={
              lineHistory.status === "idle"
                ? { ...lineHistory, status: "loading" }
                : lineHistory
            }
            onClear={() => {
              historyAnchorRef.current = undefined;
              setHistoryRange(undefined);
              setHistoryOpen(false);
              setHoveredCommit(undefined);
            }}
            onHoverCommit={setHoveredCommit}
            onOpenChange={(next) => {
              setHistoryOpen(next);
              if (!next) setHoveredCommit(undefined);
            }}
            open={historyOpen}
            selection={historySelection}
          />
        ) : undefined,
    };
  };
  const historyPointer = lineHistory
    ? {
        onPointerDown: beginHistoryDrag,
        onPointerMove: moveHistoryDrag,
        onPointerUp: endHistoryDrag,
        onPointerCancel: endHistoryDrag,
      }
    : {};
  // Observer blocks render independently: assign labels and details before
  // rendering so scrolling a block out and back never loses its review chrome.
  const firstRowForReviewLine = new Map<number, number>();
  const firstRowForMarkerLine = new Map<number, number>();
  const pinnedSourceLines = new Set([
    ...pinnedLines,
    selectedLine,
    keyboardLine,
    findingLine,
  ]);
  const pinnedItemNumbers: number[] = [];
  for (const [index, item] of displayItems.entries()) {
    if (item.kind !== "row") continue;
    const line = reviewLineForRow(item.row);
    if (line !== undefined && !firstRowForReviewLine.has(line)) {
      firstRowForReviewLine.set(line, item.rowIndex);
    }
    const currentLine =
      item.row.currentIndex === undefined
        ? undefined
        : currentStartLine + item.row.currentIndex;
    const previousLine =
      item.row.previousIndex === undefined
        ? undefined
        : previousStartLine + item.row.previousIndex;
    for (const markerLine of unitMarkerLines
      ? [previousLine, currentLine]
      : [line]) {
      if (
        markerLine !== undefined &&
        (!unitMarkerLines || unitMarkerLines.has(markerLine)) &&
        !firstRowForMarkerLine.has(markerLine)
      ) {
        firstRowForMarkerLine.set(markerLine, item.rowIndex);
      }
    }
    const absoluteRow = visibleRowStart + item.rowIndex;
    if (
      (currentLine !== undefined && pinnedSourceLines.has(currentLine)) ||
      (previousLine !== undefined && pinnedSourceLines.has(previousLine)) ||
      (historyRange &&
        (absoluteRow === historyRange.start ||
          absoluteRow === historyRange.end))
    ) {
      pinnedItemNumbers.push(index + 1);
    }
  }

  /** Keeps labels from both diff sides when their line numbers diverge. */
  function renderRowUnitMarkers(
    row: (typeof rows)[number],
    reviewLine: number | undefined,
    rowIndex: number,
  ) {
    const markerLines = unitMarkerLines
      ? [
          row.previousIndex === undefined
            ? undefined
            : previousStartLine + row.previousIndex,
          row.currentIndex === undefined
            ? undefined
            : currentStartLine + row.currentIndex,
        ].filter(
          (line): line is number =>
            line !== undefined && unitMarkerLines.has(line),
        )
      : reviewLine !== undefined
        ? [reviewLine]
        : [];
    return [...new Set(markerLines)].map((line) =>
      firstRowForMarkerLine.get(line) === rowIndex ? (
        <Fragment key={line}>{renderBeforeLine?.(line)}</Fragment>
      ) : null,
    );
  }

  if (rows.length === 0) {
    return (
      <section
        aria-label="Empty file"
        className={cn(
          "overflow-hidden rounded-b-xl border border-line",
          className,
        )}
      >
        {renderBeforeLine?.(currentStartLine)}
        <div
          role="status"
          className="flex items-start gap-2 border-t border-line/60 bg-surface-subtle/40 px-4 py-3 font-sans"
        >
          <FileText className="text-fog mt-0.5 size-3.5 shrink-0" aria-hidden />
          <div className="min-w-0">
            <p className="text-cloud text-[10px] font-semibold tracking-wide uppercase">
              Empty file
            </p>
            <p className="text-mist mt-0.5 text-[10px] leading-4">
              This file has no content, so there are no lines to read or comment
              on. Sign it off once you have confirmed it belongs in this pull
              request.
            </p>
          </div>
        </div>
      </section>
    );
  }

  if (additionOnly) {
    return (
      <section
        aria-label="Added code diff"
        className={cn(
          "overflow-hidden rounded-b-xl border border-line",
          className,
        )}
        {...historyPointer}
      >
        {visibleRowStart > 0 || leadingCollapsedRemaining > 0 ? (
          <DiffEdgeRevealButton
            direction={-1}
            collapsedRemaining={leadingCollapsedRemaining}
            externalRemaining={visibleRowStart}
            onReveal={() => {
              revealEdge(-1);
            }}
          />
        ) : null}
        <SourceLineWindow
          items={displayItems}
          pinnedLines={pinnedItemNumbers}
          rowHeight={WORKSPACE_SOURCE_ROW_HEIGHT_PX}
          startLine={1}
          renderLine={(item) => {
            if (item.kind === "collapsed") {
              const absoluteStart = visibleRowStart + item.rowStart;
              const absoluteEnd = visibleRowStart + item.rowEnd;
              const key = `${absoluteStart}-${absoluteEnd}`;
              const revealed = revealedGapLines.get(key) ?? {
                fromEnd: 0,
                fromStart: 0,
              };
              return (
                <DiffCollapsedContextButton
                  key={`gap-${key}`}
                  count={item.count}
                  revealedFromEnd={revealed.fromEnd}
                  revealedFromStart={revealed.fromStart}
                  onReveal={(direction) =>
                    revealCollapsedGap(key, item.count, direction)
                  }
                />
              );
            }
            const { row } = item;
            const lineNumber =
              row.currentIndex === undefined
                ? undefined
                : currentStartLine + row.currentIndex;
            const line =
              row.currentIndex === undefined
                ? undefined
                : currentLines[row.currentIndex];
            const reviewLine = reviewLineForRow(row);
            const rendersLineDetails =
              reviewLine !== undefined &&
              firstRowForReviewLine.get(reviewLine) === item.rowIndex;
            const lineCollapsed =
              reviewLine !== undefined && isReviewLineCollapsed?.(reviewLine);
            const absoluteRowIndex = visibleRowStart + item.rowIndex;
            const startsScope =
              showsContextBefore &&
              absoluteRowIndex === focusRange.start &&
              scopeStartLine !== undefined;
            const endsScope =
              showsContextAfter &&
              absoluteRowIndex === focusRange.end - 1 &&
              scopeEndLine !== undefined;
            return (
              <Fragment
                key={`${item.rowIndex}-${row.currentIndex ?? "x"}-${row.previousIndex ?? "x"}`}
              >
                {startsScope && (
                  <ReviewScopeMarker edge="start" line={scopeStartLine} />
                )}
                {renderRowUnitMarkers(row, reviewLine, item.rowIndex)}
                {!lineCollapsed && (
                  <>
                    <AddedUnitDiffRow
                      added={row.kind === "added"}
                      moved={isMovedCodeLine(movedLines?.current, lineNumber)}
                      anchored={emitReviewLineAnchors && rendersLineDetails}
                      isFinding={highlightsReviewLine(findingLine, reviewLine)}
                      keyboardFocused={highlightsReviewLine(
                        keyboardLine,
                        reviewLine,
                      )}
                      line={line}
                      lineNumber={lineNumber}
                      markers={
                        lineNumber === undefined
                          ? undefined
                          : rightLineCommentMarkers?.get(lineNumber)
                      }
                      onOpenLineComment={openLineComment}
                      onSelect={selectReviewLine}
                      reviewLine={reviewLine}
                      selected={highlightsReviewLine(selectedLine, reviewLine)}
                      {...historyForRow(absoluteRowIndex)}
                    />
                    {rendersLineDetails && renderLineDetails?.(reviewLine)}
                  </>
                )}
                {endsScope && (
                  <ReviewScopeMarker edge="end" line={scopeEndLine} />
                )}
              </Fragment>
            );
          }}
        />
        {visibleRowEnd < rows.length || trailingCollapsedRemaining > 0 ? (
          <DiffEdgeRevealButton
            direction={1}
            collapsedRemaining={trailingCollapsedRemaining}
            externalRemaining={Math.max(0, rows.length - visibleRowEnd)}
            onReveal={() => {
              revealEdge(1);
            }}
          />
        ) : null}
      </section>
    );
  }

  return (
    <section
      aria-label="Side-by-side code diff"
      className={cn(
        "overflow-hidden rounded-b-xl border border-line",
        className,
      )}
      {...historyPointer}
    >
      <div className="text-fog sticky top-0 z-10 hidden grid-cols-2 border-b border-line bg-panel/95 font-sans text-[9px] font-semibold tracking-[.12em] uppercase backdrop-blur sm:grid">
        <div className="border-r border-line px-4 py-2">Base</div>
        <div className="px-4 py-2">Pull request</div>
      </div>
      <div className="text-fog sticky top-0 z-10 border-b border-line bg-panel/95 px-4 py-2 font-sans text-[9px] font-semibold tracking-[.12em] uppercase backdrop-blur sm:hidden">
        Changes
      </div>
      {visibleRowStart > 0 || leadingCollapsedRemaining > 0 ? (
        <DiffEdgeRevealButton
          direction={-1}
          collapsedRemaining={leadingCollapsedRemaining}
          externalRemaining={visibleRowStart}
          onReveal={() => {
            revealEdge(-1);
          }}
        />
      ) : null}
      <SourceLineWindow
        items={displayItems}
        pinnedLines={pinnedItemNumbers}
        rowHeight={WORKSPACE_SOURCE_ROW_HEIGHT_PX * (sideBySide ? 1 : 2)}
        startLine={1}
        renderLine={(item) => {
          if (item.kind === "collapsed") {
            const key = `${visibleRowStart + item.rowStart}-${visibleRowStart + item.rowEnd}`;
            const revealed = revealedGapLines.get(key) ?? {
              fromEnd: 0,
              fromStart: 0,
            };
            return (
              <DiffCollapsedContextButton
                key={`gap-${key}`}
                count={item.count}
                revealedFromEnd={revealed.fromEnd}
                revealedFromStart={revealed.fromStart}
                onReveal={(direction) =>
                  revealCollapsedGap(key, item.count, direction)
                }
              />
            );
          }
          const { row, rowIndex } = item;
          const previousLineNumber =
            row.previousIndex === undefined
              ? undefined
              : previousStartLine + row.previousIndex;
          const currentLineNumber =
            row.currentIndex === undefined
              ? undefined
              : currentStartLine + row.currentIndex;
          const previousLine =
            row.previousIndex === undefined
              ? undefined
              : previousLines[row.previousIndex];
          const currentLine =
            row.currentIndex === undefined
              ? undefined
              : currentLines[row.currentIndex];
          const reviewLine = reviewLineForRow(row);
          const rendersLineDetails =
            reviewLine !== undefined &&
            firstRowForReviewLine.get(reviewLine) === item.rowIndex;
          const lineCollapsed =
            reviewLine !== undefined && isReviewLineCollapsed?.(reviewLine);
          const currentIsReviewLine =
            reviewLine !== undefined &&
            currentLineNumber !== undefined &&
            reviewLine === currentLineNumber &&
            focusRange.currentRanges.some(
              ({ startLine, endLine }) =>
                currentLineNumber >= startLine && currentLineNumber <= endLine,
            );
          const previousIsReviewLine =
            reviewLine !== undefined &&
            previousLineNumber !== undefined &&
            reviewLine === previousLineNumber &&
            !currentIsReviewLine;
          const absoluteRowIndex = visibleRowStart + rowIndex;
          const startsScope =
            showsContextBefore &&
            absoluteRowIndex === focusRange.start &&
            scopeStartLine !== undefined;
          const endsScope =
            showsContextAfter &&
            absoluteRowIndex === focusRange.end - 1 &&
            scopeEndLine !== undefined;
          const key = `${rowIndex}-${row.previousIndex ?? "x"}-${row.currentIndex ?? "x"}`;
          return (
            <Fragment key={key}>
              {startsScope && (
                <ReviewScopeMarker edge="start" line={scopeStartLine} />
              )}
              {renderRowUnitMarkers(row, reviewLine, item.rowIndex)}
              {!lineCollapsed && (
                <>
                  {rendersLineDetails && emitReviewLineAnchors && (
                    <span
                      id={`review-line-${reviewLine}`}
                      className="block h-0"
                      aria-hidden="true"
                    />
                  )}
                  <SplitUnitDiffRow
                    currentLine={currentLine}
                    currentMoved={isMovedCodeLine(
                      movedLines?.current,
                      currentLineNumber,
                    )}
                    currentLineNumber={currentLineNumber}
                    currentMarkers={
                      currentLineNumber === undefined
                        ? undefined
                        : rightLineCommentMarkers?.get(currentLineNumber)
                    }
                    currentReviewLine={
                      currentIsReviewLine ? reviewLine : undefined
                    }
                    isFinding={highlightsReviewLine(findingLine, reviewLine)}
                    keyboardFocused={highlightsReviewLine(
                      keyboardLine,
                      reviewLine,
                    )}
                    kind={row.kind}
                    onOpenLineComment={openLineComment}
                    onSelect={selectReviewLine}
                    previousLine={previousLine}
                    previousMoved={isMovedCodeLine(
                      movedLines?.previous,
                      previousLineNumber,
                    )}
                    previousLineNumber={previousLineNumber}
                    previousMarkers={
                      previousLineNumber === undefined
                        ? undefined
                        : leftLineCommentMarkers?.get(previousLineNumber)
                    }
                    previousReviewLine={
                      previousIsReviewLine ? reviewLine : undefined
                    }
                    previousCommentHint={
                      previousLineNumber !== undefined &&
                      !previousIsReviewLine &&
                      (row.kind === "deleted" || row.kind === "modified") &&
                      canSelectPreviousLine?.(previousLineNumber) === false &&
                      focusRange.previousRanges.some(
                        ({ startLine, endLine }) =>
                          previousLineNumber >= startLine &&
                          previousLineNumber <= endLine,
                      )
                        ? REMOVED_LINE_COMMENT_HINT
                        : undefined
                    }
                    selected={highlightsReviewLine(selectedLine, reviewLine)}
                    sideBySide={sideBySide}
                    {...historyForRow(absoluteRowIndex)}
                  />
                  {previousLineNumber !== undefined &&
                    (!renderLineDetails ||
                      !firstRowForReviewLine.has(previousLineNumber) ||
                      isReviewLineCollapsed?.(previousLineNumber)) &&
                    renderPreviousLineDetails?.(previousLineNumber)}
                  {rendersLineDetails && renderLineDetails?.(reviewLine)}
                </>
              )}
              {endsScope && (
                <ReviewScopeMarker edge="end" line={scopeEndLine} />
              )}
            </Fragment>
          );
        }}
      />
      {visibleRowEnd < rows.length || trailingCollapsedRemaining > 0 ? (
        <DiffEdgeRevealButton
          direction={1}
          collapsedRemaining={trailingCollapsedRemaining}
          externalRemaining={Math.max(0, rows.length - visibleRowEnd)}
          onReveal={() => {
            revealEdge(1);
          }}
        />
      ) : null}
    </section>
  );
});

/** Displays a normalized error when an AI job cannot be started. */
export function showAiStartError(error: { message: string }) {
  if (error.message !== "Configure an AI provider first") {
    toast.error(error.message);
    return;
  }

  toast.error(error.message, {
    description: (
      <Link
        href="/settings/ai"
        className="text-lime hover:text-cloud mt-1 inline-flex items-center gap-2 font-medium underline underline-offset-4"
      >
        Set up provider
        <ShortcutHint shortcut={reviewShortcuts.aiSettings} />
      </Link>
    ),
    duration: 15_000,
  });
}

/** Renders the review path unit interface. */
export function ReviewPathUnit({
  entry,
  active,
  onSelect,
}: {
  entry: IndexedReviewUnit<ReviewUnit>;
  active: boolean;
  onSelect: (index: number) => void;
}) {
  const { unit, index } = entry;
  const fileName = unit.path.split("/").at(-1) ?? unit.path;
  const statusLabel =
    unit.status === "signed_off"
      ? "reviewed"
      : unit.status === "waiting"
        ? "waiting for response"
        : "not reviewed";

  return (
    <button
      type="button"
      aria-current={active ? "step" : undefined}
      aria-label={`${unit.name}, ${statusLabel}, dependency depth ${unit.depth}`}
      title={unit.path}
      onClick={() => onSelect(index)}
      className={cn(
        "flex w-full items-center gap-3 rounded-xl px-3 py-2.5 text-left transition",
        active ? "bg-surface-hover" : "hover:bg-surface-subtle",
      )}
      style={{ paddingLeft: `${12 + Math.min(unit.depth, 4) * 5}px` }}
    >
      <span
        className={cn(
          "grid size-4 shrink-0 place-items-center rounded-full",
          unit.status === "signed_off"
            ? "bg-lime text-accent-foreground"
            : unit.status === "waiting"
              ? "border border-cyan/35 bg-cyan/10 text-cyan"
              : active
                ? "bg-cyan/15 text-cyan"
                : unit.status === "changed"
                  ? "border border-amber-500/45 bg-amber-400/10"
                  : "border border-line-strong",
        )}
      >
        {unit.status === "signed_off" && (
          <Check className="size-2.5" strokeWidth={3} />
        )}
        {unit.status === "waiting" && <Clock3 className="size-2.5" />}
      </span>
      <span className="min-w-0">
        <span className="line-clamp-2 font-mono text-[11px] break-words">
          {unit.name}
        </span>
        <span className="text-fog mt-0.5 block truncate text-[9px]">
          {fileName} · <span className="capitalize">{unit.kind}</span>
        </span>
      </span>
    </button>
  );
}

/**
 * Provider page for this pull request, or the repository when that is all we have.
 *
 * GitHub, GitLab, and Azure already store the PR/MR web URL on the pull
 * request. The header must not invent a second URL scheme.
 */
