import type {
  AnalysisResult,
  AnalyzedUnit,
  SourceFile,
} from "~/server/analysis/types";

/**
 * Where in its file's text one unit's source lies: the unit's index, the
 * offset its source starts at, and its length, for each unit in turn.
 */
type TextSpans = number[];

/**
 * An analysis on its way out of the worker that produced it.
 *
 * Nearly every unit's source is a span of its file's text, and the receiving
 * thread already holds every file's text. Such a source travels as its span
 * and is taken from that text again on arrival, which shares the text's memory
 * the way the analysis's own sources do; a copy of each would hold the whole
 * tree a second time through every stage after analysis.
 */
export interface PackedAnalysis extends AnalysisResult {
  /** Spans of units' sources within their files' current text. */
  currentSpans: TextSpans;
  /** Spans of units' previous sources within their files' previous text. */
  previousSpans: TextSpans;
}

/** Returns the UTF-16 offset at which each line of a text starts. */
function lineStarts(text: string) {
  const starts = [0];
  for (
    let index = text.indexOf("\n");
    index !== -1;
    index = text.indexOf("\n", index + 1)
  ) {
    starts.push(index + 1);
  }
  return starts;
}

/**
 * Finds a unit source within its file's text, starting on its first line.
 *
 * A declaration can start partway along that line, so the search covers the
 * whole line, and only it: the window ends where a source starting at the
 * line's last character would end, which keeps the cost of a source that is
 * not there proportional to the line rather than to the file.
 */
function spanWithin(
  text: string | undefined,
  starts: () => number[],
  source: string | undefined,
  startLine: number | undefined,
) {
  if (text === undefined || !source || startLine === undefined) return;
  if (source === text) return 0;
  const lines = starts();
  const lineStart = lines[startLine - 1];
  if (lineStart === undefined) return;
  const lineEnd = lines[startLine] ?? text.length;
  if (text.startsWith(source, lineStart)) return lineStart;
  const found = text.slice(lineStart, lineEnd + source.length).indexOf(source);
  return found === -1 ? undefined : lineStart + found;
}

/**
 * Replaces each unit source found in its file's text with its span there.
 *
 * The emptied fields keep their place, so the unpacked units have the very
 * shape the analysis produced. A source not found verbatim travels as is.
 */
export function packAnalysis(
  files: readonly SourceFile[],
  analysis: AnalysisResult,
): PackedAnalysis {
  const byPath = new Map(files.map((file) => [file.path, file]));
  const lineStartsByText = new Map<string, number[]>();
  /** Indexes one text's lines once, however many units it holds. */
  const startsOf = (text: string) => () => {
    let starts = lineStartsByText.get(text);
    if (!starts) {
      starts = lineStarts(text);
      lineStartsByText.set(text, starts);
    }
    return starts;
  };
  const currentSpans: TextSpans = [];
  const previousSpans: TextSpans = [];
  analysis.units.forEach((unit, index) => {
    const file = byPath.get(unit.path);
    if (!file) return;
    const current = spanWithin(
      file.content,
      startsOf(file.content),
      unit.source,
      unit.startLine,
    );
    if (current !== undefined) {
      currentSpans.push(index, current, unit.source.length);
      unit.source = "";
    }
    const previous =
      file.previousContent === undefined
        ? undefined
        : spanWithin(
            file.previousContent,
            startsOf(file.previousContent),
            unit.previousSource,
            unit.previousStartLine,
          );
    if (previous !== undefined && unit.previousSource !== undefined) {
      previousSpans.push(index, previous, unit.previousSource.length);
      unit.previousSource = "";
    }
  });
  return {
    units: analysis.units,
    unsupportedFiles: analysis.unsupportedFiles,
    currentSpans,
    previousSpans,
  };
}

/** Restores each unit source a packed analysis sent as a span. */
export function unpackAnalysis(
  files: readonly SourceFile[],
  packed: PackedAnalysis,
): AnalysisResult {
  const byPath = new Map(files.map((file) => [file.path, file]));
  /** Takes each span's text from the side of its unit's file it names. */
  const restore = (
    spans: TextSpans,
    side: "content" | "previousContent",
    assign: (unit: AnalyzedUnit, source: string) => void,
  ) => {
    for (let at = 0; at < spans.length; at += 3) {
      const unit = packed.units[spans[at] ?? -1];
      const text = unit && byPath.get(unit.path)?.[side];
      if (!unit || text === undefined) {
        throw new Error(
          "Repository analysis referred to a file it was not given",
        );
      }
      const offset = spans[at + 1] ?? 0;
      const length = spans[at + 2] ?? 0;
      assign(
        unit,
        offset === 0 && length === text.length
          ? text
          : text.slice(offset, offset + length),
      );
    }
  };
  restore(packed.currentSpans, "content", (unit, source) => {
    unit.source = source;
  });
  restore(packed.previousSpans, "previousContent", (unit, source) => {
    unit.previousSource = source;
  });
  return { units: packed.units, unsupportedFiles: packed.unsupportedFiles };
}
