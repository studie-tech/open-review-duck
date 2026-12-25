import { sideBySideDiff } from "~/lib/side-by-side-diff";
import type { DeepReviewContext } from "./context";

const DIFF_CONTEXT_LINES = 3;
const MAX_DIFF_LINES = 1_200;
/** The largest revision of a file whose diff is worth computing. */
const MAX_DIFFED_BYTES = 512_000;

export interface DiffHunk {
  previousStart: number;
  previousLines: number;
  currentStart: number;
  currentLines: number;
  lines: string[];
}

/** Splits source into lines without inventing one for empty text. */
export function sourceLines(source: string): string[] {
  return source === "" ? [] : source.split("\n");
}

/** Renders every line of a wholly added or wholly deleted file as one hunk. */
function wholeFileHunk(source: string, marker: "+" | "-"): DiffHunk[] {
  const lines = sourceLines(source);
  if (lines.length === 0) return [];
  const rendered = lines
    .slice(0, MAX_DIFF_LINES)
    .map((line) => `${marker}${line}`);
  return [
    {
      previousStart: marker === "-" ? 1 : 0,
      previousLines: marker === "-" ? rendered.length : 0,
      currentStart: marker === "+" ? 1 : 0,
      currentLines: marker === "+" ? rendered.length : 0,
      lines: rendered,
    },
  ];
}

/**
 * Builds context-bounded hunks from the same diff the reviewer UI displays.
 *
 * The scout anchors findings by quoting code, so the diff it reads has to be
 * the diff the anchor tiers search rather than a separately computed one.
 */
export function diffHunks(
  previousSource: string | undefined,
  currentSource: string | undefined,
): DiffHunk[] {
  if (!previousSource) return wholeFileHunk(currentSource ?? "", "+");
  if (!currentSource) return wholeFileHunk(previousSource, "-");
  const previousLines = sourceLines(previousSource);
  const currentLines = sourceLines(currentSource);
  const rows = sideBySideDiff(previousSource, currentSource);
  const kept = rows.map((_, index) =>
    rows
      .slice(
        Math.max(0, index - DIFF_CONTEXT_LINES),
        index + DIFF_CONTEXT_LINES + 1,
      )
      .some((row) => row.kind !== "unchanged"),
  );
  const hunks: DiffHunk[] = [];
  let hunk: DiffHunk | undefined;
  let rendered = 0;
  // A hunk that opens on an inserted line has no line number of its own on the
  // previous side, so each side carries the index its next line would take.
  let nextPrevious = 0;
  let nextCurrent = 0;
  for (const [index, row] of rows.entries()) {
    const previous =
      row.previousIndex === undefined
        ? undefined
        : (previousLines[row.previousIndex] ?? "");
    const current =
      row.currentIndex === undefined
        ? undefined
        : (currentLines[row.currentIndex] ?? "");
    if (!kept[index] || rendered >= MAX_DIFF_LINES) {
      hunk = undefined;
    } else {
      if (!hunk) {
        hunk = {
          previousStart: (row.previousIndex ?? nextPrevious) + 1,
          previousLines: 0,
          currentStart: (row.currentIndex ?? nextCurrent) + 1,
          currentLines: 0,
          lines: [],
        };
        hunks.push(hunk);
      }
      if (row.kind === "unchanged") {
        hunk.lines.push(` ${current ?? previous ?? ""}`);
        rendered += 1;
      } else {
        if (previous !== undefined) hunk.lines.push(`-${previous}`);
        if (current !== undefined) hunk.lines.push(`+${current}`);
        rendered +=
          (previous === undefined ? 0 : 1) + (current === undefined ? 0 : 1);
      }
      if (previous !== undefined) hunk.previousLines += 1;
      if (current !== undefined) hunk.currentLines += 1;
    }
    if (row.previousIndex !== undefined) nextPrevious = row.previousIndex + 1;
    if (row.currentIndex !== undefined) nextCurrent = row.currentIndex + 1;
  }
  return hunks;
}

/** Renders hunks as the unified patch text the model reads. */
export function renderHunks(hunks: readonly DiffHunk[]): string {
  return hunks
    .map((hunk) =>
      [
        `@@ -${hunk.previousStart},${hunk.previousLines} +${hunk.currentStart},${hunk.currentLines} @@`,
        ...hunk.lines,
      ].join("\n"),
    )
    .join("\n");
}

/**
 * Reads the diff of one changed file as a model may see it. A file the source
 * policy protects, or one too large to read, has none.
 */
export async function readFileDiff(
  context: DeepReviewContext,
  path: string,
): Promise<{ text: string; truncated: boolean } | undefined> {
  const [current, previous] = await Promise.all([
    context.readFile(path, MAX_DIFFED_BYTES),
    context.readPreviousSource(path),
  ]);
  const removed = !context.changedFile(path)?.currentBlob;
  if (!current && (!removed || previous === undefined)) return undefined;
  const { allowed } = await context.sourceDecision(
    path,
    `${current?.source ?? ""}\n${previous ?? ""}`,
  );
  if (!allowed) return undefined;
  const hunks = diffHunks(previous, current?.source);
  return {
    text: renderHunks(hunks),
    truncated:
      hunks.reduce((total, { lines }) => total + lines.length, 0) >=
      MAX_DIFF_LINES,
  };
}
