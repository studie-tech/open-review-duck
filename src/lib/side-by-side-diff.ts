export interface SideBySideDiffRow {
  kind: "unchanged" | "modified" | "added" | "deleted";
  previousIndex?: number;
  currentIndex?: number;
}

export interface LineDiffOperation {
  side: "both" | "previous" | "current";
  previousIndex?: number;
  currentIndex?: number;
}

export type CompactSideBySideDiffItem =
  | {
      kind: "row";
      rowIndex: number;
      row: SideBySideDiffRow;
    }
  | {
      kind: "collapsed";
      rowStart: number;
      rowEnd: number;
      count: number;
    };

/** Finds the longest increasing sequence of current indexes for patience anchors. */
function increasingAnchorIndexes(
  candidates: Array<{ previous: number; current: number }>,
) {
  const tails: number[] = [];
  const predecessors = new Array<number>(candidates.length).fill(-1);
  for (let index = 0; index < candidates.length; index += 1) {
    const current = candidates[index]?.current ?? 0;
    let low = 0;
    let high = tails.length;
    while (low < high) {
      const middle = (low + high) >> 1;
      const tail = candidates[tails[middle] ?? 0]?.current ?? 0;
      if (tail < current) low = middle + 1;
      else high = middle;
    }
    if (low > 0) predecessors[index] = tails[low - 1] ?? -1;
    tails[low] = index;
  }
  const result: number[] = [];
  let cursor = tails.at(-1) ?? -1;
  while (cursor >= 0) {
    result.push(cursor);
    cursor = predecessors[cursor] ?? -1;
  }
  return result.reverse();
}

/** Appends an exact LCS diff for one small region. */
function appendExactRegion(
  previousLines: readonly string[],
  currentLines: readonly string[],
  previousStart: number,
  previousEnd: number,
  currentStart: number,
  currentEnd: number,
  operations: LineDiffOperation[],
) {
  const previousLength = previousEnd - previousStart;
  const currentLength = currentEnd - currentStart;
  const width = currentLength + 1;
  const lengths = new Uint32Array((previousLength + 1) * width);
  for (let previous = previousLength - 1; previous >= 0; previous -= 1) {
    for (let current = currentLength - 1; current >= 0; current -= 1) {
      lengths[previous * width + current] =
        previousLines[previousStart + previous] ===
        currentLines[currentStart + current]
          ? (lengths[(previous + 1) * width + current + 1] ?? 0) + 1
          : Math.max(
              lengths[(previous + 1) * width + current] ?? 0,
              lengths[previous * width + current + 1] ?? 0,
            );
    }
  }
  let previous = 0;
  let current = 0;
  while (previous < previousLength && current < currentLength) {
    const previousIndex = previousStart + previous;
    const currentIndex = currentStart + current;
    if (previousLines[previousIndex] === currentLines[currentIndex]) {
      operations.push({ side: "both", previousIndex, currentIndex });
      previous += 1;
      current += 1;
    } else if (
      (lengths[(previous + 1) * width + current] ?? 0) >=
      (lengths[previous * width + current + 1] ?? 0)
    ) {
      operations.push({ side: "previous", previousIndex });
      previous += 1;
    } else {
      operations.push({ side: "current", currentIndex });
      current += 1;
    }
  }
  while (previous < previousLength) {
    operations.push({
      side: "previous",
      previousIndex: previousStart + previous,
    });
    previous += 1;
  }
  while (current < currentLength) {
    operations.push({
      side: "current",
      currentIndex: currentStart + current,
    });
    current += 1;
  }
}

/**
 * Splits a source into the lines a reader sees.
 *
 * A trailing newline terminates the final line rather than opening another,
 * so it adds no line of its own, and an empty source has no lines at all.
 */
export function sourceLines(source: string) {
  if (source.length === 0) return [];
  const lines = source.split("\n");
  if (lines.at(-1) === "") lines.pop();
  return lines;
}

/** Counts the lines a reader sees in a source. */
export function sourceLineCount(source: string) {
  return sourceLines(source).length;
}

/**
 * Marks a final line whose newline the other revision does not share.
 *
 * Git reports a line that gained or lost its terminating newline as changed
 * even though its text is the same, and providers only accept comments on the
 * lines their diff shows. A split line can never hold a newline, so the marker
 * makes the line compare unequal without colliding with any real text.
 */
const MISSING_FINAL_NEWLINE = "\n";

/**
 * Splits two revisions into the line keys a diff compares.
 *
 * The keys index the same lines as {@link sourceLines}, so a diff over them
 * never reports the empty element a trailing newline leaves behind.
 */
export function diffComparisonLines(
  previousSource: string,
  currentSource: string,
) {
  const previous = sourceLines(previousSource);
  const current = sourceLines(currentSource);
  const previousTerminated = previousSource.endsWith("\n");
  const currentTerminated = currentSource.endsWith("\n");
  if (
    previous.length > 0 &&
    current.length > 0 &&
    previousTerminated !== currentTerminated
  ) {
    const unterminated = previousTerminated ? current : previous;
    unterminated[unterminated.length - 1] += MISSING_FINAL_NEWLINE;
  }
  return { previous, current };
}

/**
 * How often each line occurs on one side of a region, and the sum of the
 * positions it occurs at — which, for a line that occurs once, is its
 * position.
 */
type SideOccurrences = Map<string, { count: number; positionSum: number }>;

/**
 * The lines of one region of a patience diff, counted on both sides, and the
 * lines that occur exactly once on each: the region's anchor candidates.
 *
 * Counts are kept up to date as lines leave the region, so a region nested in
 * another can take over its counts instead of counting its lines again. Text
 * whose unique lines only emerge one at a time from either end nests a region
 * per line, and counting each from scratch costs the square of the file.
 */
class RegionLines {
  readonly previous: SideOccurrences = new Map();
  readonly current: SideOccurrences = new Map();
  private readonly unique = new Set<string>();
  private readonly previousLines: readonly string[];
  private readonly currentLines: readonly string[];

  /** Counts the lines of one region. */
  constructor(
    previousLines: readonly string[],
    currentLines: readonly string[],
    region: UnmatchedRegion,
  ) {
    this.previousLines = previousLines;
    this.currentLines = currentLines;
    for (
      let position = region.previousStart;
      position < region.previousEnd;
      position += 1
    ) {
      RegionLines.add(this.previous, previousLines[position] ?? "", position);
    }
    for (
      let position = region.currentStart;
      position < region.currentEnd;
      position += 1
    ) {
      RegionLines.add(this.current, currentLines[position] ?? "", position);
    }
    for (const [line, { count }] of this.previous) {
      if (count === 1 && this.current.get(line)?.count === 1) {
        this.unique.add(line);
      }
    }
  }

  /** Counts one more occurrence of a line. */
  private static add(side: SideOccurrences, line: string, position: number) {
    const occurrence = side.get(line);
    if (occurrence) {
      occurrence.count += 1;
      occurrence.positionSum += position;
    } else {
      side.set(line, { count: 1, positionSum: position });
    }
  }

  /** Reports how often a line occurs on one side. */
  static count(side: SideOccurrences, line: string | undefined) {
    return side.get(line ?? "")?.count ?? 0;
  }

  /** Takes the previous lines at `[start, end)` out of the region. */
  removePrevious(start: number, end: number) {
    for (let position = start; position < end; position += 1) {
      this.remove(this.previous, this.previousLines[position] ?? "", position);
    }
  }

  /** Takes the current lines at `[start, end)` out of the region. */
  removeCurrent(start: number, end: number) {
    for (let position = start; position < end; position += 1) {
      this.remove(this.current, this.currentLines[position] ?? "", position);
    }
  }

  /** Takes one occurrence of a line out of one side. */
  private remove(side: SideOccurrences, line: string, position: number) {
    const occurrence = side.get(line);
    if (!occurrence) return;
    occurrence.count -= 1;
    occurrence.positionSum -= position;
    if (occurrence.count === 0) side.delete(line);
    if (
      this.previous.get(line)?.count === 1 &&
      this.current.get(line)?.count === 1
    ) {
      this.unique.add(line);
    } else {
      this.unique.delete(line);
    }
  }

  /** Lists the lines that occur once on each side, by previous position. */
  candidates() {
    return [...this.unique]
      .map((line) => ({
        previous: this.previous.get(line)?.positionSum ?? 0,
        current: this.current.get(line)?.positionSum ?? 0,
      }))
      .sort((left, right) => left.previous - right.previous);
  }
}

/** A pair of line ranges still to be aligned, with how its edges are pinned. */
interface UnmatchedRegion {
  previousStart: number;
  previousEnd: number;
  currentStart: number;
  currentEnd: number;
  leftAnchored: boolean;
  rightAnchored: boolean;
  /** The region's lines, counted by the region it is nested in. */
  lines?: RegionLines;
}

/**
 * Passes a region's counted lines on to the largest region nested in it, once
 * the lines outside that region are taken out.
 *
 * Only the lines outside the largest nested region are read, and every other
 * nested region is at most half the size of the one it is nested in, so each
 * line is counted a logarithmic number of times however deep regions nest.
 */
function handLinesToLargestRegion(
  lines: RegionLines,
  nested: Array<UnmatchedRegion | LineDiffOperation>,
  bounds: Pick<
    UnmatchedRegion,
    "previousStart" | "previousEnd" | "currentStart" | "currentEnd"
  >,
) {
  let largest: UnmatchedRegion | undefined;
  let largestSize = 0;
  for (const item of nested) {
    if ("side" in item) continue;
    const size =
      item.previousEnd -
      item.previousStart +
      (item.currentEnd - item.currentStart);
    if (size > largestSize) {
      largest = item;
      largestSize = size;
    }
  }
  if (
    !largest ||
    largest.previousStart === largest.previousEnd ||
    largest.currentStart === largest.currentEnd
  ) {
    return;
  }
  lines.removePrevious(bounds.previousStart, largest.previousStart);
  lines.removePrevious(largest.previousEnd, bounds.previousEnd);
  lines.removeCurrent(bounds.currentStart, largest.currentStart);
  lines.removeCurrent(largest.currentEnd, bounds.currentEnd);
  largest.lines = lines;
}

/**
 * Produces a language-neutral patience diff, using exact LCS only inside
 * ambiguous regions. Unique anchors prevent repeated braces and doc-comment
 * markers from pulling an insertion into the wrong declaration.
 */
export function lineDiffOperations(
  previousLines: readonly string[],
  currentLines: readonly string[],
) {
  const operations: LineDiffOperation[] = [];

  // Regions still to align and operations still to emit, last one first.
  // Aligning a region can open a nested region between every pair of its
  // anchors, and text that keeps shifting by a line nests them as deep as the
  // file is long, so pending work is held here rather than on the call stack.
  const pending: Array<UnmatchedRegion | LineDiffOperation> = [
    {
      previousStart: 0,
      previousEnd: previousLines.length,
      currentStart: 0,
      currentEnd: currentLines.length,
      leftAnchored: false,
      rightAnchored: false,
    },
  ];

  /** Aligns one unmatched region, queueing the regions between its anchors. */
  function appendRegion(region: UnmatchedRegion) {
    let { previousStart, previousEnd, currentStart, currentEnd } = region;
    const { leftAnchored, rightAnchored } = region;
    // Line counts keep repeated syntax from becoming a greedy anchor.
    const lines =
      region.lines ?? new RegionLines(previousLines, currentLines, region);
    while (
      previousStart < previousEnd &&
      currentStart < currentEnd &&
      previousLines[previousStart] === currentLines[currentStart] &&
      ((leftAnchored &&
        (!rightAnchored ||
          (previousStart + 1 < previousEnd &&
            currentStart + 1 < currentEnd &&
            previousLines[previousStart + 1] ===
              currentLines[currentStart + 1]))) ||
        (RegionLines.count(lines.previous, previousLines[previousStart]) ===
          1 &&
          RegionLines.count(lines.current, currentLines[currentStart]) === 1))
    ) {
      operations.push({
        side: "both",
        previousIndex: previousStart,
        currentIndex: currentStart,
      });
      previousStart += 1;
      currentStart += 1;
    }
    const regionPreviousEnd = previousEnd;
    while (
      previousStart < previousEnd &&
      currentStart < currentEnd &&
      previousLines[previousEnd - 1] === currentLines[currentEnd - 1] &&
      (rightAnchored ||
        (RegionLines.count(lines.previous, previousLines[previousEnd - 1]) ===
          1 &&
          RegionLines.count(lines.current, currentLines[currentEnd - 1]) === 1))
    ) {
      previousEnd -= 1;
      currentEnd -= 1;
    }
    // The unchanged suffix follows everything aligned inside the region.
    const suffix: LineDiffOperation[] = [];
    for (let index = 0; previousEnd + index < regionPreviousEnd; index += 1) {
      suffix.push({
        side: "both",
        previousIndex: previousEnd + index,
        currentIndex: currentEnd + index,
      });
    }
    const nested: Array<UnmatchedRegion | LineDiffOperation> = [];
    if (previousStart === previousEnd) {
      for (let current = currentStart; current < currentEnd; current += 1) {
        operations.push({ side: "current", currentIndex: current });
      }
    } else if (currentStart === currentEnd) {
      for (
        let previous = previousStart;
        previous < previousEnd;
        previous += 1
      ) {
        operations.push({ side: "previous", previousIndex: previous });
      }
    } else {
      // The anchors are searched for among the lines left once the region's
      // matching ends are set aside.
      lines.removePrevious(region.previousStart, previousStart);
      lines.removePrevious(previousEnd, region.previousEnd);
      lines.removeCurrent(region.currentStart, currentStart);
      lines.removeCurrent(currentEnd, region.currentEnd);
      const candidates = lines.candidates();
      const anchors = increasingAnchorIndexes(candidates).flatMap((index) => {
        const anchor = candidates[index];
        return anchor ? [anchor] : [];
      });
      if (anchors.length > 0) {
        let previousCursor = previousStart;
        let currentCursor = currentStart;
        let regionLeftAnchored = leftAnchored;
        for (const anchor of anchors) {
          nested.push(
            {
              previousStart: previousCursor,
              previousEnd: anchor.previous,
              currentStart: currentCursor,
              currentEnd: anchor.current,
              leftAnchored: regionLeftAnchored,
              rightAnchored: true,
            },
            {
              side: "both",
              previousIndex: anchor.previous,
              currentIndex: anchor.current,
            },
          );
          previousCursor = anchor.previous + 1;
          currentCursor = anchor.current + 1;
          regionLeftAnchored = true;
        }
        nested.push({
          previousStart: previousCursor,
          previousEnd,
          currentStart: currentCursor,
          currentEnd,
          leftAnchored: regionLeftAnchored,
          rightAnchored,
        });
        handLinesToLargestRegion(lines, nested, {
          previousStart,
          previousEnd,
          currentStart,
          currentEnd,
        });
      } else {
        const cells =
          (previousEnd - previousStart) * (currentEnd - currentStart);
        if (cells <= 250_000) {
          appendExactRegion(
            previousLines,
            currentLines,
            previousStart,
            previousEnd,
            currentStart,
            currentEnd,
            operations,
          );
        } else {
          for (
            let previous = previousStart;
            previous < previousEnd;
            previous += 1
          ) {
            operations.push({ side: "previous", previousIndex: previous });
          }
          for (let current = currentStart; current < currentEnd; current += 1) {
            operations.push({ side: "current", currentIndex: current });
          }
        }
      }
    }
    for (let index = suffix.length - 1; index >= 0; index -= 1) {
      pending.push(suffix[index] as LineDiffOperation);
    }
    for (let index = nested.length - 1; index >= 0; index -= 1) {
      pending.push(nested[index] as UnmatchedRegion | LineDiffOperation);
    }
  }

  while (pending.length > 0) {
    const next = pending.pop() as UnmatchedRegion | LineDiffOperation;
    if ("side" in next) operations.push(next);
    else appendRegion(next);
  }
  return operations;
}

/** Pairs one changed block into GitHub-style side-by-side rows. */
function pairChangedBlock(operations: LineDiffOperation[]) {
  const previous = operations.filter(
    (operation) => operation.side === "previous",
  );
  const current = operations.filter(
    (operation) => operation.side === "current",
  );
  const rows: SideBySideDiffRow[] = [];
  for (
    let index = 0;
    index < Math.max(previous.length, current.length);
    index += 1
  ) {
    const previousOperation = previous[index];
    const currentOperation = current[index];
    rows.push({
      kind:
        previousOperation && currentOperation
          ? "modified"
          : previousOperation
            ? "deleted"
            : "added",
      previousIndex: previousOperation?.previousIndex,
      currentIndex: currentOperation?.currentIndex,
    });
  }
  return rows;
}

/** Pairs the two revisions into aligned diff rows. */
function alignedDiffRows(
  previousSource: string,
  currentSource: string,
  ignoreWhitespace = false,
) {
  const { previous: previousLines, current: currentLines } =
    diffComparisonLines(previousSource, currentSource);
  /** Normalizes comparison keys while preserving original source indexes. */
  const comparisonLines = (lines: string[]) =>
    ignoreWhitespace
      ? lines.map((line) => line.replace(/[ \t\r]+/g, ""))
      : lines;
  const operations = lineDiffOperations(
    comparisonLines(previousLines),
    comparisonLines(currentLines),
  );

  const rows: SideBySideDiffRow[] = [];
  let changedBlock: LineDiffOperation[] = [];
  for (const operation of operations) {
    if (operation.side !== "both") {
      changedBlock.push(operation);
      continue;
    }
    rows.push(...pairChangedBlock(changedBlock));
    changedBlock = [];
    rows.push({
      kind: "unchanged",
      previousIndex: operation.previousIndex,
      currentIndex: operation.currentIndex,
    });
  }
  rows.push(...pairChangedBlock(changedBlock));
  return rows;
}

// In the browser a single unit navigation asks for the same file pair three
// times: the overview map, the changed-line set, and the remounted diff pane.
// The bound keeps a handful of recently opened files aligned without pinning
// whole-file row arrays for a whole session. Server callers diff a file once
// per request and share one long-lived process, so they skip the cache rather
// than keep decrypted source reachable past the request that read it.
const DIFF_CACHE_LIMIT = 8;
const diffRowCache = new Map<string, readonly SideBySideDiffRow[]>();

/**
 * Produces aligned line rows for a side-by-side source diff.
 *
 * Rows are shared between browser callers, so treat the result as read-only.
 */
export function sideBySideDiff(
  previousSource: string,
  currentSource: string,
  ignoreWhitespace = false,
): readonly SideBySideDiffRow[] {
  if (typeof window === "undefined") {
    return alignedDiffRows(previousSource, currentSource, ignoreWhitespace);
  }
  const key = `${ignoreWhitespace ? 1 : 0}\0${previousSource.length}\0${previousSource}\0${currentSource}`;
  const cached = diffRowCache.get(key);
  if (cached) return cached;
  const rows = alignedDiffRows(previousSource, currentSource, ignoreWhitespace);
  diffRowCache.set(key, rows);
  if (diffRowCache.size > DIFF_CACHE_LIMIT) {
    const oldest = diffRowCache.keys().next().value;
    if (oldest !== undefined) diffRowCache.delete(oldest);
  }
  return rows;
}

/**
 * Collapses long unchanged regions while retaining context around every hunk.
 * This projection is deliberately language-neutral: parsers decide unit
 * boundaries, while the diff decides which unchanged lines initially matter.
 */
export function compactSideBySideDiff(
  rows: readonly SideBySideDiffRow[],
  contextLines = 3,
  options?:
    | { start: number; end: number }
    | {
        requiredRange?: { start: number; end: number };
        /** Rows carrying unit labels stay visible when surrounding context folds. */
        pinnedRowIndexes?: readonly number[];
        /**
         * Only allow collapse inside this half-open range. Rows outside are
         * always shown — used so paged file context never recollapses.
         */
        collapseWithin?: { start: number; end: number };
        /** Keep this many rows pinned at each end of collapseWithin. */
        pinRangeEnds?: number;
        /**
         * The row regions the reviewed declaration actually occupies. A change
         * outside them belongs to another declaration and is only in view
         * because it falls between two of this one's regions, so it collapses
         * like context rather than opening the card on someone else's work.
         */
        ownRegions?: ReadonlyArray<{ start: number; end: number }>;
      },
): CompactSideBySideDiffItem[] {
  const normalized =
    options &&
    ("collapseWithin" in options ||
      "requiredRange" in options ||
      "ownRegions" in options ||
      "pinnedRowIndexes" in options)
      ? options
      : options && "start" in options && "end" in options
        ? { requiredRange: options }
        : {};
  const requiredRange = normalized.requiredRange;
  const collapseWithin = normalized.collapseWithin;
  const pinRangeEnds = normalized.pinRangeEnds ?? 0;
  const ownRegions = normalized.ownRegions;

  const changedIndexes = rows.flatMap((row, index) =>
    row.kind === "unchanged" ? [] : [index],
  );
  if (changedIndexes.length === 0 && !requiredRange && !collapseWithin) {
    return rows.map((row, rowIndex) => ({ kind: "row", row, rowIndex }));
  }

  const visible = new Uint8Array(rows.length);
  for (const index of normalized.pinnedRowIndexes ?? []) {
    if (index >= 0 && index < rows.length) visible[index] = 1;
  }
  if (collapseWithin) {
    const from = Math.max(0, collapseWithin.start);
    const to = Math.min(rows.length, collapseWithin.end);
    // Paged surrounding context is always fully visible.
    visible.fill(1, 0, from);
    visible.fill(1, to, rows.length);
    if (pinRangeEnds > 0 && to > from) {
      visible.fill(1, from, Math.min(to, from + pinRangeEnds));
      visible.fill(1, Math.max(from, to - pinRangeEnds), to);
    }
  }
  if (requiredRange) {
    visible.fill(
      1,
      Math.max(0, requiredRange.start),
      Math.min(rows.length, requiredRange.end),
    );
  }
  for (const changedIndex of changedIndexes) {
    if (
      collapseWithin &&
      (changedIndex < collapseWithin.start ||
        changedIndex >= collapseWithin.end)
    ) {
      continue;
    }
    if (
      ownRegions &&
      changedIndex >= (collapseWithin?.start ?? 0) &&
      changedIndex < (collapseWithin?.end ?? rows.length) &&
      !ownRegions.some(
        ({ start, end }) => changedIndex >= start && changedIndex < end,
      )
    ) {
      continue;
    }
    const start = Math.max(
      collapseWithin?.start ?? 0,
      changedIndex - contextLines,
    );
    const end = Math.min(
      collapseWithin?.end ?? rows.length,
      changedIndex + contextLines + 1,
    );
    visible.fill(1, start, end);
  }
  if (changedIndexes.length === 0 && !requiredRange) {
    // No hunks: keep the full compactable span rather than hiding everything.
    if (collapseWithin) {
      visible.fill(
        1,
        Math.max(0, collapseWithin.start),
        Math.min(rows.length, collapseWithin.end),
      );
    } else {
      visible.fill(1);
    }
  }

  const items: CompactSideBySideDiffItem[] = [];
  let rowIndex = 0;
  while (rowIndex < rows.length) {
    const row = rows[rowIndex];
    if (visible[rowIndex] && row) {
      items.push({ kind: "row", row, rowIndex });
      rowIndex += 1;
      continue;
    }
    const rowStart = rowIndex;
    while (rowIndex < rows.length && !visible[rowIndex]) rowIndex += 1;
    items.push({
      kind: "collapsed",
      rowStart,
      rowEnd: rowIndex,
      count: rowIndex - rowStart,
    });
  }
  return items;
}

/** Returns zero-based head-side line indexes introduced or changed by a diff. */
export function currentChangedLineIndexes(
  previousSource: string,
  currentSource: string,
) {
  const indexes = new Set<number>();
  for (const row of sideBySideDiff(previousSource, currentSource)) {
    if (
      (row.kind === "added" || row.kind === "modified") &&
      row.currentIndex !== undefined
    ) {
      indexes.add(row.currentIndex);
    }
  }
  return indexes;
}

/** The unchanged lines a unified diff shows on either side of a change. */
export const UNIFIED_DIFF_CONTEXT_LINES = 3;

/**
 * Returns the zero-based head-side line indexes a unified diff's hunks show.
 *
 * A hunk holds the changed lines and the unchanged lines within
 * {@link UNIFIED_DIFF_CONTEXT_LINES} of a change, counted in diff order, so
 * the lines around a pure deletion belong to a hunk as well. These are the
 * only lines GitHub accepts an inline comment on.
 */
export function currentHunkLineIndexes(
  previousSource: string,
  currentSource: string,
  contextLines = UNIFIED_DIFF_CONTEXT_LINES,
) {
  const rows = sideBySideDiff(previousSource, currentSource);
  const distance = new Array<number>(rows.length).fill(
    Number.POSITIVE_INFINITY,
  );
  for (const direction of [1, -1] as const) {
    let sinceChange = Number.POSITIVE_INFINITY;
    for (
      let index = direction === 1 ? 0 : rows.length - 1;
      index >= 0 && index < rows.length;
      index += direction
    ) {
      sinceChange = rows[index]?.kind === "unchanged" ? sinceChange + 1 : 0;
      distance[index] = Math.min(distance[index] ?? sinceChange, sinceChange);
    }
  }
  const indexes = new Set<number>();
  rows.forEach((row, index) => {
    if (
      row.currentIndex !== undefined &&
      (distance[index] ?? Number.POSITIVE_INFINITY) <= contextLines
    ) {
      indexes.add(row.currentIndex);
    }
  });
  return indexes;
}

/** Locates a unit's first line inside its complete file revision. */
export function sourceStartLine(
  fileSource: string | undefined,
  unitSource: string,
  fallback: number,
) {
  if (!fileSource || !unitSource) return fallback;
  const offset = fileSource.indexOf(unitSource);
  if (offset < 0) return fallback;
  return fileSource.slice(0, offset).split("\n").length;
}

/**
 * Locates a source excerpt's last line, given the line it starts on.
 *
 * A trailing newline terminates the final line rather than opening another, so
 * counting it would claim the line after the excerpt. Where an insertion
 * follows, a diff aligns that line past the inserted block, and the excerpt
 * would appear to span every added line in between.
 */
export function sourceEndLine(source: string, startLine: number) {
  return (
    startLine + Math.max(0, source.replace(/\n$/, "").split("\n").length - 1)
  );
}

/** Converts an exact UTF-8 byte offset in a file blob to a one-based line. */
export function sourceByteOffsetLine(
  fileSource: string | undefined,
  byteOffset: number | null | undefined,
  fallback: number,
) {
  if (!fileSource || byteOffset === null || byteOffset === undefined) {
    return fallback;
  }
  const bytes = new TextEncoder().encode(fileSource);
  if (byteOffset < 0 || byteOffset > bytes.byteLength) return fallback;
  try {
    return new TextDecoder("utf-8", { fatal: true })
      .decode(bytes.subarray(0, byteOffset))
      .split("\n").length;
  } catch {
    return fallback;
  }
}

export interface FocusedRowSpanInput {
  rows: readonly SideBySideDiffRow[];
  previousStartLine: number;
  currentStartLine: number;
  previousRanges: ReadonlyArray<{ startLine: number; endLine: number }>;
  currentRanges: ReadonlyArray<{ startLine: number; endLine: number }>;
  /** A declaration that states several ranges of its own may skip rows. */
  multiRange: boolean;
}

/** Returns the indexes of the rows a declaration's own ranges cover. */
function focusedRowIndexes({
  rows,
  previousStartLine,
  currentStartLine,
  previousRanges,
  currentRanges,
}: Omit<FocusedRowSpanInput, "multiRange">) {
  /** Returns the base and head line a row carries, where it carries one. */
  const linesAt = (index: number) => {
    const row = rows[index];
    return {
      previousLine:
        row?.previousIndex === undefined
          ? undefined
          : previousStartLine + row.previousIndex,
      currentLine:
        row?.currentIndex === undefined
          ? undefined
          : currentStartLine + row.currentIndex,
    };
  };
  /** Reports whether a line falls inside any focused range. */
  const within = (
    line: number | undefined,
    ranges: FocusedRowSpanInput["previousRanges"],
  ) =>
    line !== undefined &&
    ranges.some(
      ({ startLine, endLine }) => line >= startLine && line <= endLine,
    );
  const focused: number[] = [];
  for (let index = 0; index < rows.length; index += 1) {
    const { previousLine, currentLine } = linesAt(index);
    const insideCurrent = within(currentLine, currentRanges);
    // A base line the declaration owns can be paired with a copy of its own
    // text elsewhere in the head revision — documentation left behind above an
    // inserted declaration, a closing delimiter. The head line it carries then
    // says where that text lives now, and it is not here, so following it back
    // would open the card at another declaration's lines. A row carrying no
    // head line settles nothing and is left alone: that is a deletion, which
    // the declaration still owns.
    const movedOutside =
      currentLine !== undefined && currentRanges.length > 0 && !insideCurrent;
    if (
      insideCurrent ||
      (within(previousLine, previousRanges) && !movedOutside)
    ) {
      focused.push(index);
    }
  }
  return focused;
}

/**
 * Groups the rows a declaration occupies into contiguous regions.
 *
 * A declaration that states several ranges — a body plus the imports it needs
 * — leaves gaps between them holding other declarations. Those rows are not
 * this declaration's work, so a card that shows them needs to know where they
 * are.
 */
export function focusedRowRegions(
  input: Omit<FocusedRowSpanInput, "multiRange">,
) {
  const regions: Array<{ start: number; end: number }> = [];
  for (const index of focusedRowIndexes(input)) {
    const last = regions.at(-1);
    if (last && index === last.end) last.end = index + 1;
    else regions.push({ start: index, end: index + 1 });
  }
  return regions;
}

/**
 * Bounds the diff rows a single declaration owns.
 *
 * A closing delimiter repeats throughout a file, so a diff is free to pair a
 * declaration's last base line with an identical line far below it, past
 * whatever was inserted between. Reaching for the furthest matching row would
 * then draw every one of those inserted lines — which belong to later
 * declarations — into this one.
 *
 * The span therefore walks out from the declaration and stops at the first row
 * that proves it has been left: one carrying a line past the end of its own
 * side. Rows carrying only one side stay ambiguous and never end the span — an
 * insertion between two of the declaration's own lines has no base line to
 * judge, and a deletion has no head line. The rule reads line numbers alone,
 * so it holds for any language and any diff alignment.
 */
export function focusedRowSpan(input: FocusedRowSpanInput) {
  const {
    rows,
    previousStartLine,
    currentStartLine,
    previousRanges,
    currentRanges,
    multiRange,
  } = input;
  /** Returns the base and head line a row carries, where it carries one. */
  const linesAt = (index: number) => {
    const row = rows[index];
    return {
      previousLine:
        row?.previousIndex === undefined
          ? undefined
          : previousStartLine + row.previousIndex,
      currentLine:
        row?.currentIndex === undefined
          ? undefined
          : currentStartLine + row.currentIndex,
    };
  };
  const focused = focusedRowIndexes(input);
  const furthest = focused.at(-1) ?? Math.max(0, rows.length - 1);
  const start = focused[0] ?? 0;
  if (multiRange || focused.length === 0) return { start, end: furthest + 1 };
  const previousEnd = Math.max(...previousRanges.map(({ endLine }) => endLine));
  const currentEnd = Math.max(...currentRanges.map(({ endLine }) => endLine));
  let last = start;
  while (last + 1 <= furthest) {
    const { previousLine, currentLine } = linesAt(last + 1);
    // A row carrying only a side the declaration does not occupy cannot be
    // inside it: a removed declaration has no line in the head revision, and
    // an added one none in the base. Where the declaration occupies both
    // sides, such a row is an edit within it and settles nothing; only a line
    // past that side's end does.
    const outsideDeclaredSide =
      (currentLine !== undefined &&
        previousLine === undefined &&
        currentRanges.length === 0) ||
      (previousLine !== undefined &&
        currentLine === undefined &&
        previousRanges.length === 0);
    const passed =
      outsideDeclaredSide ||
      (currentLine !== undefined &&
        currentRanges.length > 0 &&
        currentLine > currentEnd) ||
      (previousLine !== undefined &&
        previousRanges.length > 0 &&
        previousLine > previousEnd);
    if (passed) break;
    last += 1;
  }
  return { start, end: last + 1 };
}
