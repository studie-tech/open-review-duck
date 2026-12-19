"use client";

import { Fragment, type ReactNode } from "react";
import type { HighlightedLine } from "~/lib/syntax-highlighting";
import { cn } from "~/lib/utils";
import { HighlightedTokens } from "./highlighted-tokens";
import {
  HIGHLIGHTED_SOURCE_ROW_HEIGHT_PX,
  SourceLineWindow,
} from "./source-line-window";

/**
 * Renders syntax-highlighted source rows with a sticky line-number gutter.
 *
 * Shared by the pull-request review workspace and the repository reader so
 * both surfaces present source through one visual treatment.
 */
export function HighlightedSourceLines({
  lines,
  startLine,
  className,
  focusRange,
  focusRanges,
  pinnedLines,
  selectedRange,
  onSelectLine,
  renderAfterLine,
  renderBeforeLine,
}: {
  lines: HighlightedLine[];
  startLine: number;
  className?: string;
  focusRange?: { startLine: number; endLine: number };
  focusRanges?: Array<{ startLine: number; endLine: number }>;
  pinnedLines?: readonly number[];
  selectedRange?: { startLine: number; endLine: number };
  onSelectLine?: (line: number, extend: boolean) => void;
  renderAfterLine?: (line: number) => ReactNode;
  renderBeforeLine?: (line: number) => ReactNode;
}) {
  const reviewedRanges =
    focusRanges ?? (focusRange === undefined ? [] : [focusRange]);
  return (
    <div
      className={cn(
        "py-4 font-mono text-xs leading-[21px] font-medium",
        className,
      )}
    >
      <SourceLineWindow
        items={lines}
        pinnedLines={pinnedLines}
        rowHeight={HIGHLIGHTED_SOURCE_ROW_HEIGHT_PX}
        startLine={startLine}
        renderLine={(line, lineNumber) => {
          const selected = Boolean(
            selectedRange &&
              lineNumber >= selectedRange.startLine &&
              lineNumber <= selectedRange.endLine,
          );
          const contextLine = Boolean(
            reviewedRanges.length > 0 &&
              !reviewedRanges.some(
                ({ startLine: rangeStart, endLine: rangeEnd }) =>
                  lineNumber >= rangeStart && lineNumber <= rangeEnd,
              ),
          );
          return (
            <Fragment key={lineNumber}>
              {renderBeforeLine?.(lineNumber)}
              <div
                data-source-line={lineNumber}
                className={cn(
                  "group hover:bg-surface-hover/45 flex min-h-6 border-l-2 border-transparent",
                  reviewedRanges.length > 0 &&
                    !contextLine &&
                    "border-l-cyan/35 bg-cyan/[.012]",
                  contextLine &&
                    "bg-surface-subtle/15 opacity-55 hover:opacity-80",
                  selected &&
                    "bg-cyan/[.07] opacity-100 hover:bg-cyan/[.09] hover:opacity-100",
                )}
              >
                {onSelectLine ? (
                  <button
                    type="button"
                    aria-label={`Create compliance rule from line ${lineNumber}`}
                    aria-pressed={selected}
                    title="Create a compliance rule · Shift-click to select a range"
                    onClick={(event) =>
                      onSelectLine(lineNumber, event.shiftKey)
                    }
                    className={cn(
                      "border-line/60 bg-code text-fog group-hover:bg-surface-hover sticky left-0 flex w-12 shrink-0 items-center justify-end gap-1 border-r pr-2 text-right select-none md:w-16 md:pr-3",
                      selected && "bg-cyan/[.09] text-cyan",
                    )}
                  >
                    <span className="opacity-0 transition group-hover:opacity-100">
                      +
                    </span>
                    {lineNumber}
                  </button>
                ) : (
                  <span className="border-line/60 bg-code text-fog group-hover:bg-surface-hover sticky left-0 w-12 shrink-0 border-r pr-2 text-right select-none md:w-16 md:pr-3">
                    {lineNumber}
                  </span>
                )}
                {/* A phone wraps long lines rather than sliding the whole
                  card, unit headers included, sideways to read them. */}
                <code className="syntax-code min-w-0 px-3 whitespace-pre-wrap break-words text-cloud md:px-4 md:whitespace-pre md:break-normal">
                  <HighlightedTokens tokens={line.tokens} />
                </code>
              </div>
              {renderAfterLine?.(lineNumber)}
            </Fragment>
          );
        }}
      />
    </div>
  );
}
