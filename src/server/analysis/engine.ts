import { basename } from "node:path";
import {
  type ImportPathContext,
  importMapsFromProjectFiles,
  mergeImportPathContexts,
  PROJECT_IMPORT_CONFIG_NAMES,
} from "~/lib/import-maps";
import {
  type ImportStatement,
  resolveImportPath,
  resolvePythonImportedSubmodulePath,
} from "~/lib/import-navigation";
import { appendToIndex } from "~/lib/keyed-index";
import { reviewFoundationPriority } from "~/lib/review-priority";
import {
  diffComparisonLines,
  lineDiffOperations,
  sourceLineCount,
} from "~/lib/side-by-side-diff";
import { languageAdapterForFile } from "./adapters";
import {
  foldReachable,
  maximumOf,
  minimumOf,
  stronglyConnectedComponents,
  visitDependenciesFirst,
} from "./graph-traversal";
import { semanticSource, sha256, stableReviewKey } from "./hash";
import {
  isImportOnlySource,
  parseImportReferences,
  parseImportStatements,
} from "./imports";
import {
  type SemanticSymbolOccurrence,
  semanticSymbolOccurrences,
} from "./parsers/tree-sitter-adapter";
import {
  blockCloserLines,
  syntaxNestsDeeperThan,
  type TreeSitterLanguage,
  withSyntaxTree,
} from "./tree-sitter";
import type {
  AnalysisResult,
  AnalyzedUnit,
  RawUnit,
  ReviewUnitRange,
  SourceFile,
  SupportedLanguage,
} from "./types";

// Stored units rebuild whenever this changes. Their complexity counts the
// branches of every language with a parser of its own.
export const CURRENT_ANALYSIS_VERSION = 50;

type CountedUnit = Omit<AnalyzedUnit, "depth" | "reviewOrder">;

interface LineChangeMasks {
  previous: boolean[];
  current: boolean[];
}

interface LineChangeHunk {
  previousStart?: number;
  previousEnd?: number;
  currentStart?: number;
  currentEnd?: number;
}

/**
 * Computes changed-line masks from the shared language-neutral patience diff.
 *
 * Each mask holds one entry per displayed line, so the empty element a
 * trailing newline leaves behind is never reported as a changed line.
 */
export function changedLineMasks(
  previousSource: string,
  currentSource: string,
) {
  const { previous: previousLines, current: currentLines } =
    diffComparisonLines(previousSource, currentSource);
  const masks: LineChangeMasks = {
    previous: new Array<boolean>(previousLines.length).fill(false),
    current: new Array<boolean>(currentLines.length).fill(false),
  };
  for (const operation of lineDiffOperations(previousLines, currentLines)) {
    if (
      operation.side === "previous" &&
      operation.previousIndex !== undefined
    ) {
      masks.previous[operation.previousIndex] = true;
    }
    if (operation.side === "current" && operation.currentIndex !== undefined) {
      masks.current[operation.currentIndex] = true;
    }
  }
  return masks;
}

/** Returns the changed base/head line total used by coverage accounting. */
export function changedLineCount(
  previousSource: string,
  currentSource: string,
) {
  const masks = changedLineMasks(previousSource, currentSource);
  return (
    masks.previous.filter(Boolean).length + masks.current.filter(Boolean).length
  );
}

/**
 * Counts the lines a revision added to and deleted from one file.
 *
 * A file the revision compares on both sides is diffed, so a moved file that
 * kept its content counts nothing and an edit inside a move counts only the
 * edit. A one-sided revision counts every line it introduced or removed, and a
 * file without readable source counts nothing.
 */
export function changedFileLineCounts(
  file: Pick<
    SourceFile,
    "changeType" | "content" | "isBinary" | "previousContent" | "skipReason"
  >,
) {
  if (file.isBinary || file.skipReason) return { additions: 0, deletions: 0 };
  if (file.changeType === "deleted") {
    return { additions: 0, deletions: sourceLineCount(file.content) };
  }
  if (file.changeType === "added" || file.previousContent === undefined) {
    return { additions: sourceLineCount(file.content), deletions: 0 };
  }
  const masks = changedLineMasks(file.previousContent, file.content);
  return {
    additions: masks.current.filter(Boolean).length,
    deletions: masks.previous.filter(Boolean).length,
  };
}

/** The subset of a review unit that decides which lines it renders. */
export type UnitRangeSource = Pick<
  AnalyzedUnit,
  | "changeType"
  | "endLine"
  | "previousEndLine"
  | "previousStartLine"
  | "relatedRanges"
  | "startLine"
>;

/** Lists the side-specific source ranges through which a unit owns lines. */
export function unitOwnershipRanges(
  unit: UnitRangeSource,
  side: "previous" | "current",
) {
  const related = unit.relatedRanges?.flatMap((range) => {
    const startLine =
      side === "previous" ? range.previousStartLine : range.startLine;
    const endLine = side === "previous" ? range.previousEndLine : range.endLine;
    return startLine !== undefined && endLine !== undefined
      ? [{ startLine, endLine }]
      : [];
  });
  if (related?.length) return related;
  if (side === "previous") {
    const startLine =
      unit.previousStartLine ??
      (unit.changeType === "deleted" ? unit.startLine : undefined);
    const endLine =
      unit.previousEndLine ??
      (unit.changeType === "deleted" ? unit.endLine : undefined);
    return startLine !== undefined && endLine !== undefined
      ? [{ startLine, endLine }]
      : [];
  }
  return unit.changeType === "deleted"
    ? []
    : [{ startLine: unit.startLine, endLine: unit.endLine }];
}

/** Assigns every changed base/head line to exactly one atomic review unit. */
function assignChangedLineCounts(file: SourceFile, units: RawUnit[]) {
  if (units.length === 0) return [];
  if (file.isBinary || file.skipReason) {
    return units.map(
      (unit, index): CountedUnit => ({
        ...unit,
        changedLineCount: index === 0 ? 1 : 0,
      }),
    );
  }
  const previousSource =
    file.changeType === "added" ? "" : (file.previousContent ?? file.content);
  const currentSource = file.changeType === "deleted" ? "" : file.content;
  const masks = changedLineMasks(previousSource, currentSource);
  if (file.changeType === "added") masks.previous = [];
  if (file.changeType === "deleted") masks.current = [];
  const counts = new Map(units.map((unit) => [unit.stableKey, 0]));

  for (const side of ["previous", "current"] as const) {
    const changed = masks[side];
    const candidates = units.map((unit) => ({
      unit,
      ranges: unitOwnershipRanges(unit, side),
    }));
    for (let lineIndex = 0; lineIndex < changed.length; lineIndex += 1) {
      if (!changed[lineIndex]) continue;
      const line = lineIndex + 1;
      const containing = candidates
        .filter(({ ranges }) =>
          ranges.some(
            ({ startLine, endLine }) => line >= startLine && line <= endLine,
          ),
        )
        .sort((left, right) => {
          const leftSize = Math.min(
            ...left.ranges.map(({ startLine, endLine }) => endLine - startLine),
          );
          const rightSize = Math.min(
            ...right.ranges.map(
              ({ startLine, endLine }) => endLine - startLine,
            ),
          );
          return (
            leftSize - rightSize ||
            left.unit.stableKey.localeCompare(right.unit.stableKey)
          );
        });
      const owner =
        containing[0]?.unit ??
        candidates
          .filter(({ ranges }) => ranges.length > 0)
          .sort((left, right) => {
            /** Measures one changed line's distance from candidate ownership. */
            const distance = (ranges: typeof left.ranges) =>
              Math.min(
                ...ranges.map(({ startLine, endLine }) =>
                  line < startLine
                    ? startLine - line
                    : line > endLine
                      ? line - endLine
                      : 0,
                ),
              );
            return (
              distance(left.ranges) - distance(right.ranges) ||
              left.unit.stableKey.localeCompare(right.unit.stableKey)
            );
          })[0]?.unit ??
        [...units].sort((left, right) =>
          left.stableKey.localeCompare(right.stableKey),
        )[0];
      if (!owner) {
        throw new Error(
          `Changed ${side} line ${line} in ${file.path} has no atomic owner`,
        );
      }
      counts.set(owner.stableKey, (counts.get(owner.stableKey) ?? 0) + 1);
    }
  }
  const result = units.map(
    (unit): CountedUnit => ({
      ...unit,
      changedLineCount: counts.get(unit.stableKey) ?? 0,
    }),
  );
  const assigned = result.reduce(
    (total, unit) => total + unit.changedLineCount,
    0,
  );
  const expected =
    masks.previous.filter(Boolean).length +
    masks.current.filter(Boolean).length;
  if (assigned !== expected) {
    throw new Error(
      `Changed-line ownership mismatch for ${file.path}: ${assigned}/${expected}`,
    );
  }
  return result;
}

/** Groups adjacent base/head operations so renamed declarations can be paired. */
function changedLineHunks(previousSource: string, currentSource: string) {
  const hunks: LineChangeHunk[] = [];
  let hunk: LineChangeHunk | undefined;
  /** Commits the in-progress changed hunk. */
  const finish = () => {
    if (hunk) hunks.push(hunk);
    hunk = undefined;
  };
  const { previous, current } = diffComparisonLines(
    previousSource,
    currentSource,
  );
  for (const operation of lineDiffOperations(previous, current)) {
    if (operation.side === "both") {
      finish();
      continue;
    }
    hunk ??= {};
    if (operation.previousIndex !== undefined) {
      hunk.previousStart ??= operation.previousIndex;
      hunk.previousEnd = operation.previousIndex;
    }
    if (operation.currentIndex !== undefined) {
      hunk.currentStart ??= operation.currentIndex;
      hunk.currentEnd = operation.currentIndex;
    }
  }
  finish();
  return hunks;
}

/** Returns whether a one-based unit range overlaps a zero-based hunk range. */
function unitIntersectsHunk(
  unit: RawUnit,
  hunk: LineChangeHunk,
  side: "previous" | "current",
) {
  const start = hunk[`${side}Start`];
  const end = hunk[`${side}End`];
  return (
    start !== undefined &&
    end !== undefined &&
    unit.startLine - 1 <= end &&
    unit.endLine - 1 >= start
  );
}

/** Pairs renamed declarations occupying the same changed hunk across revisions. */
function renamedUnitPairs(
  currentUnits: RawUnit[],
  previousUnits: RawUnit[],
  currentByKey: ReadonlyMap<string, RawUnit>,
  previousByKey: ReadonlyMap<string, RawUnit>,
  hunks: readonly LineChangeHunk[],
) {
  const pairs = new Map<string, RawUnit>();
  const matchedPrevious = new Set<string>();
  const unmatchedCurrent = currentUnits
    .filter(({ stableKey }) => !previousByKey.has(stableKey))
    .sort(
      (left, right) =>
        left.endLine - left.startLine - (right.endLine - right.startLine) ||
        left.startLine - right.startLine,
    );
  for (const current of unmatchedCurrent) {
    const currentHunks = hunks.flatMap((hunk, index) =>
      unitIntersectsHunk(current, hunk, "current") ? [index] : [],
    );
    if (currentHunks.length === 0) continue;
    const candidates = previousUnits
      .filter(
        (previous) =>
          // A declaration keeps its identity when it is rewritten in a
          // different form - a constant becoming a function, a function
          // becoming a class. Recognising only the same kind leaves it as a
          // removal beside an unrelated-looking addition, so the reviewer is
          // shown the old text and the new text as two separate changes with
          // no before and after between them. Either the kind or the name
          // carrying over is enough to consider the pair, and the shared hunk
          // required below still has to place them in the same edit.
          (previous.kind === current.kind || previous.name === current.name) &&
          !currentByKey.has(previous.stableKey) &&
          !matchedPrevious.has(previous.stableKey),
      )
      .flatMap((previous) => {
        const sharedHunks = currentHunks.filter((index) => {
          const hunk = hunks[index];
          return hunk ? unitIntersectsHunk(previous, hunk, "previous") : false;
        });
        if (sharedHunks.length === 0) return [];
        const currentLength = current.endLine - current.startLine;
        const previousLength = previous.endLine - previous.startLine;
        return [
          {
            previous,
            score:
              sharedHunks.length * 1_000 -
              Math.abs(currentLength - previousLength) * 10 -
              Math.abs(current.startLine - previous.startLine),
          },
        ];
      })
      .sort(
        (left, right) =>
          right.score - left.score ||
          left.previous.startLine - right.previous.startLine ||
          left.previous.stableKey.localeCompare(right.previous.stableKey),
      );
    const best = candidates[0];
    if (!best || best.score === candidates[1]?.score) continue;
    pairs.set(current.stableKey, best.previous);
    matchedPrevious.add(best.previous.stableKey);
  }
  return { pairs, matchedPrevious };
}

/**
 * Represents a file that is signed off as a whole rather than piece by piece.
 *
 * A file is read this way when its text has no supported grammar, its grammar
 * declares that the content is data rather than behaviour, or it contains no
 * semantic declarations at all. All three are confirmed by reading the file,
 * so the file itself is the review unit.
 *
 * A lexical identity hashes the text as it stands instead of its syntax,
 * for a minified bundle whose syntax tree costs more than it tells.
 */
function wholeFileDeclaration(
  file: SourceFile,
  language: SupportedLanguage = "text",
  lexical = false,
) {
  const changeType = file.changeType ?? "modified";
  const binary = Boolean(file.isBinary);
  const oversized = file.skipReason === "too_large";
  const source = binary
    ? "Binary file — content is not displayed."
    : oversized
      ? "File content is too large to display safely."
      : file.content;
  const kind = binary ? ("binary" as const) : ("module" as const);
  const semanticContent =
    binary || oversized
      ? (file.binaryHash ?? `${file.path}:${changeType}`)
      : semanticSource(source, lexical ? "text" : language);
  return {
    stableKey: stableReviewKey(file.path, kind, "<whole-file>"),
    path: file.path,
    language,
    kind,
    name: oversized
      ? `${basename(file.path)} · too large`
      : basename(file.path),
    signature: binary
      ? `Binary file ${file.path}`
      : oversized
        ? `Large file ${file.path}`
        : `File ${file.path}`,
    startLine: 1,
    endLine: binary ? 1 : Math.max(1, sourceLineCount(source)),
    source,
    previousSource: binary || oversized ? undefined : file.previousContent,
    previousStartLine: file.previousContent === undefined ? undefined : 1,
    previousEndLine:
      file.previousContent === undefined
        ? undefined
        : Math.max(1, sourceLineCount(file.previousContent)),
    contentHash: sha256(binary ? semanticContent : source),
    semanticHash: sha256(`${changeType}:${semanticContent}`),
    changeType,
    complexity: 1,
    dependencies: [],
  } satisfies RawUnit;
}

/**
 * The reserved words languages use to end a block instead of a brace.
 *
 * The list is written out rather than matched with an `end` prefix, because a
 * prefix also swallows ordinary identifiers — `endpoint`, `endless`, `ending`
 * — and a lone `endpoint,` in an object literal would then be trimmed off the
 * module card that should have carried it.
 */
const blockCloseWords = new Set([
  "end",
  "endassociate",
  "endblock",
  "endcase",
  "endclass",
  "endclocking",
  "enddeclare",
  "enddo",
  "endenum",
  "endfor",
  "endforall",
  "endforeach",
  "endfunction",
  "endgenerate",
  "endgroup",
  "endif",
  "endinterface",
  "endmodule",
  "endpackage",
  "endprimitive",
  "endprogram",
  "endproperty",
  "endrecord",
  "endselect",
  "endsequence",
  "endspecify",
  "endstruct",
  "endsubroutine",
  "endswitch",
  "endtable",
  "endtask",
  "endtry",
  "endtype",
  "endunion",
  "endwhere",
  "endwhile",
  "endwith",
  "esac",
  "done",
  "fi",
]);

/**
 * Detects a line that only closes a block a reviewed declaration already owns.
 *
 * A block ends either in punctuation (`}`, `});`, `];`) or in a reserved word,
 * and neither is reviewable work once the declaration it belongs to is its own
 * card. The test is lexical because a syntax tree cannot classify these tokens
 * once they are detached from their opening construct: a lone Ruby `end` parses
 * as an ordinary identifier and a lone brace parses as an error node. One
 * shared vocabulary therefore serves every language rather than a per-grammar
 * rule, and anything it does not recognize stays visible as a review unit.
 */
function isBlockDelimiterOnly(line: string | undefined) {
  if (!line?.trim()) return false;
  return line
    .replace(/[)\]};,]/g, " ")
    .split(/\s+/)
    .every((token) => !token || blockCloseWords.has(token.toLowerCase()));
}

/** Measures a line's indentation, treating a blank line as absent. */
function lineIndent(line: string | undefined) {
  return line?.trim() ? line.length - line.trimStart().length : undefined;
}

/**
 * Detects a line that only opens a block whose body a declaration already owns.
 *
 * A sweep range stops as soon as a covered line begins, so a range that ends on
 * a construct header means everything that header introduces is already its own
 * review card and the header is chrome around reviewed work. Indentation
 * decides the nesting, which keeps the rule free of a per-language list of
 * opening tokens (`{`, `:`, `do`, `then`, …).
 */
function opensReviewedBlock(lines: readonly string[], index: number) {
  const indent = lineIndent(lines[index]);
  if (indent === undefined) return false;
  for (let next = index + 1; next < lines.length; next += 1) {
    const nextIndent = lineIndent(lines[next]);
    if (nextIndent !== undefined) return nextIndent > indent;
  }
  return false;
}

/** Extracts reviewable module-level source not owned by a declaration unit. */
function moduleReviewUnits(
  file: SourceFile,
  language: SupportedLanguage,
  declarations: RawUnit[],
  isContextOnly: (source: string) => boolean,
) {
  const changeType = file.changeType ?? "modified";
  if (declarations.length === 0) {
    if (isContextOnly(file.content)) return [];
    return [
      {
        stableKey: stableReviewKey(file.path, "module", "<module>"),
        path: file.path,
        language,
        kind: "module" as const,
        name: basename(file.path),
        signature: `Module ${file.path}`,
        startLine: 1,
        endLine: Math.max(1, sourceLineCount(file.content)),
        source: file.content,
        previousSource: file.previousContent,
        previousStartLine: file.previousContent === undefined ? undefined : 1,
        previousEndLine:
          file.previousContent === undefined
            ? undefined
            : Math.max(1, sourceLineCount(file.previousContent)),
        contentHash: sha256(file.content),
        semanticHash: sha256(
          `${changeType}:${semanticSource(file.content, language)}`,
        ),
        changeType,
        complexity: 1,
        dependencies: [],
      },
    ];
  }

  const lines = file.content.split("\n");
  const covered = new Array<boolean>(lines.length).fill(false);
  for (const declaration of declarations) {
    for (
      let index = Math.max(0, declaration.startLine - 1);
      index < Math.min(lines.length, declaration.endLine);
      index += 1
    ) {
      covered[index] = true;
    }
  }
  const ranges: Array<{ start: number; end: number }> = [];
  let rangeStart: number | undefined;
  for (let index = 0; index <= lines.length; index += 1) {
    if (index < lines.length && !covered[index]) {
      rangeStart ??= index;
      continue;
    }
    if (rangeStart !== undefined) {
      ranges.push({ start: rangeStart, end: index - 1 });
      rangeStart = undefined;
    }
  }
  const firstDeclarationLine = minimumOf(
    declarations.map(({ startLine }) => startLine),
  );
  return ranges.flatMap((range, rangeIndex) => {
    while (
      range.start <= range.end &&
      (!lines[range.start]?.trim() || isBlockDelimiterOnly(lines[range.start]))
    ) {
      range.start += 1;
    }
    while (
      range.end >= range.start &&
      (!lines[range.end]?.trim() || opensReviewedBlock(lines, range.end))
    ) {
      range.end -= 1;
    }
    if (range.start > range.end) return [];
    const source = lines.slice(range.start, range.end + 1).join("\n");
    const firstContentLine = source.split("\n").find((line) => line.trim());
    if (language === "python" && /^[ \t]+/.test(firstContentLine ?? "")) {
      return [];
    }
    if (isContextOnly(source)) return [];
    // Lines a declaration left behind when its members were reviewed one by
    // one close that declaration rather than stating anything of their own.
    if (isBlockDelimiterOnly(source)) return [];
    const setup = range.end + 1 < firstDeclarationLine;
    const name = setup ? "Module setup" : "Module statements";
    return [
      {
        stableKey: stableReviewKey(
          file.path,
          "module",
          `<module:${setup ? "setup" : "statements"}:${rangeIndex}>`,
        ),
        path: file.path,
        language,
        kind: "module" as const,
        name,
        invented: true,
        signature: `${name} in ${file.path}`,
        startLine: range.start + 1,
        endLine: range.end + 1,
        source,
        contentHash: sha256(source),
        semanticHash: sha256(
          `${changeType}:${semanticSource(source, language)}`,
        ),
        changeType,
        complexity: 1,
        dependencies: setup
          ? []
          : declarations.map(({ stableKey }) => stableKey),
      },
    ];
  });
}

/** Gives colliding parser identities a deterministic source discriminator. */
function disambiguateStableKeys(units: RawUnit[]) {
  const keyCounts = new Map<string, number>();
  for (const unit of units) {
    keyCounts.set(unit.stableKey, (keyCounts.get(unit.stableKey) ?? 0) + 1);
  }
  const collisionCounts = new Map<string, number>();
  return units.map((unit) => {
    if ((keyCounts.get(unit.stableKey) ?? 0) === 1) return unit;
    const discriminator = sha256(unit.signature ?? unit.source).slice(0, 12);
    const candidate = `${unit.stableKey}:${discriminator}`;
    const occurrence = collisionCounts.get(candidate) ?? 0;
    collisionCounts.set(candidate, occurrence + 1);
    return {
      ...unit,
      stableKey: occurrence === 0 ? candidate : `${candidate}:${occurrence}`,
    };
  });
}

/** Parses one file without deciding which declarations belong to the PR diff. */
function rawFileReviewUnits(
  file: SourceFile,
  reviewWhole?: boolean,
  lexical = false,
) {
  const adapter =
    file.isBinary || file.skipReason ? undefined : languageAdapterForFile(file);
  if (reviewWhole ?? adapter?.reviewsWholeFile) {
    // The file already covers every line, so there is no uncovered remainder
    // for module units to pick up and no preamble to set aside as context.
    return {
      adapter,
      reviewUnits: [wholeFileDeclaration(file, adapter?.language, lexical)],
    };
  }
  const analyzed = adapter
    ? adapter.analyze(file)
    : [wholeFileDeclaration(file)];
  const isContextOnly =
    adapter?.isContextOnly ??
    ((source: string) =>
      isImportOnlySource(source, adapter?.language ?? "text"));
  const hasLogicalDeclaration = analyzed.some(
    ({ source }) => !isContextOnly(source),
  );
  const declarations = disambiguateStableKeys(
    hasLogicalDeclaration
      ? analyzed.filter(({ source }) => !isContextOnly(source))
      : analyzed,
  );
  const moduleUnits = moduleReviewUnits(
    file,
    adapter?.language ?? "text",
    declarations,
    isContextOnly,
  );
  const reviewUnits = [...declarations, ...moduleUnits];
  return {
    adapter,
    reviewUnits:
      reviewUnits.length > 0
        ? reviewUnits
        : [wholeFileDeclaration(file, adapter?.language ?? "text")],
  };
}

/** Collects contiguous uncovered changed-line ranges on one diff side. */
function uncoveredLineRanges(changed: boolean[], covered: boolean[]) {
  const ranges: Array<{ start: number; end: number }> = [];
  let start: number | undefined;
  for (let index = 0; index <= changed.length; index += 1) {
    if (index < changed.length && changed[index] && !covered[index]) {
      start ??= index;
      continue;
    }
    if (start !== undefined) {
      ranges.push({ start, end: index - 1 });
      start = undefined;
    }
  }
  return ranges;
}

/** Returns whether a zero-based range intersects an optional hunk span. */
function rangeIntersectsHunkSpan(
  range: { start: number; end: number },
  spanStart: number | undefined,
  spanEnd: number | undefined,
) {
  return (
    spanStart !== undefined &&
    spanEnd !== undefined &&
    range.start <= spanEnd &&
    range.end >= spanStart
  );
}

/** Builds a human-readable line-range label for a change fragment. */
function changeLineLabel(startIndex: number, endIndex: number) {
  return startIndex === endIndex
    ? `line ${startIndex + 1}`
    : `lines ${startIndex + 1}–${endIndex + 1}`;
}

/** The longest a fragment's name may run before it stops being scannable. */
const CHANGE_FRAGMENT_NAME_LIMIT = 64;

/**
 * Names a fragment after the code it holds rather than the lines it sits on.
 *
 * These are the changes no declaration claimed — a directive, a preprocessor
 * branch, a call at the top of a module — and a card called "Changed lines
 * 1–2" says only where to look, never what is being decided. The first line
 * carrying a word says it instead: `"use client"`, `#ifdef DEBUG`,
 * `app.use(rateLimit())`. Punctuation-only lines are stepped over because an
 * opening brace or a comment fence names nothing, and the line span is still
 * there in the card's own header for anyone who wants it.
 */
function changeFragmentName(source: string, lineLabel: string) {
  const first = source
    .split("\n")
    .map((line) => line.trim())
    .find((line) => /\w/.test(line));
  if (!first) return `Changed ${lineLabel}`;
  const condensed = first.replace(/\s+/g, " ");
  return condensed.length > CHANGE_FRAGMENT_NAME_LIMIT
    ? `${condensed.slice(0, CHANGE_FRAGMENT_NAME_LIMIT - 1)}…`
    : condensed;
}

/** Creates an explicit unit for changed lines not owned by a parsed declaration. */
function changeFragment(
  file: SourceFile,
  language: SupportedLanguage,
  options: {
    currentLines?: readonly string[];
    currentStart?: number;
    currentEnd?: number;
    previousLines?: readonly string[];
    previousStart?: number;
    previousEnd?: number;
  },
): RawUnit {
  const currentStart = options.currentStart;
  const currentEnd = options.currentEnd;
  const previousStart = options.previousStart;
  const previousEnd = options.previousEnd;
  const hasCurrent =
    options.currentLines !== undefined &&
    currentStart !== undefined &&
    currentEnd !== undefined;
  const hasPrevious =
    options.previousLines !== undefined &&
    previousStart !== undefined &&
    previousEnd !== undefined;
  const currentSource =
    hasCurrent && options.currentLines
      ? options.currentLines.slice(currentStart, currentEnd + 1).join("\n")
      : "";
  const previousSource =
    hasPrevious && options.previousLines
      ? options.previousLines.slice(previousStart, previousEnd + 1).join("\n")
      : undefined;
  const changeType = hasCurrent
    ? hasPrevious
      ? ("modified" as const)
      : ("added" as const)
    : ("deleted" as const);
  const labelStart = hasCurrent ? currentStart : (previousStart ?? 0);
  const labelEnd = hasCurrent ? currentEnd : (previousEnd ?? 0);
  const lineLabel = changeLineLabel(labelStart, labelEnd);
  const identitySource = hasCurrent
    ? currentSource
    : (previousSource ?? currentSource);
  const identity = `<pr-change:${changeType}:${labelStart + 1}:${sha256(identitySource).slice(0, 12)}>`;
  return {
    stableKey: stableReviewKey(file.path, "module", identity),
    path: file.path,
    language,
    kind: "module",
    name: changeFragmentName(identitySource, lineLabel),
    invented: true,
    signature: `Changed ${lineLabel} in ${file.path}`,
    startLine: labelStart + 1,
    endLine: labelEnd + 1,
    source: hasCurrent ? currentSource : (previousSource ?? ""),
    previousSource,
    previousStartLine: hasPrevious ? previousStart + 1 : undefined,
    previousEndLine: hasPrevious ? previousEnd + 1 : undefined,
    contentHash: sha256(hasCurrent ? currentSource : (previousSource ?? "")),
    semanticHash: sha256(
      `${changeType}:${semanticSource(
        hasCurrent ? currentSource : (previousSource ?? ""),
        language,
      )}`,
    ),
    changeType,
    complexity: 1,
    dependencies: [],
  };
}

/**
 * Converts uncovered changed-line ranges into review units, pairing base/head
 * ranges that share a replace hunk so rewrites surface as modifications.
 */
function uncoveredChangeFragments(
  file: SourceFile,
  language: SupportedLanguage,
  previousLines: readonly string[],
  currentLines: readonly string[],
  previousChanged: boolean[],
  currentChanged: boolean[],
  previousCovered: boolean[],
  currentCovered: boolean[],
) {
  const previousRanges = uncoveredLineRanges(previousChanged, previousCovered);
  const currentRanges = uncoveredLineRanges(currentChanged, currentCovered);
  const previousUsed = new Array<boolean>(previousRanges.length).fill(false);
  const currentUsed = new Array<boolean>(currentRanges.length).fill(false);
  const fragments: RawUnit[] = [];

  /** Marks a zero-based inclusive range as covered on one side. */
  const cover = (covered: boolean[], start: number, end: number) => {
    for (
      let index = Math.max(0, start);
      index <= Math.min(covered.length - 1, end);
      index += 1
    ) {
      covered[index] = true;
    }
  };

  for (const hunk of changedLineHunks(
    previousLines.join("\n"),
    currentLines.join("\n"),
  )) {
    const previousIndexes = previousRanges.flatMap((range, index) =>
      !previousUsed[index] &&
      rangeIntersectsHunkSpan(range, hunk.previousStart, hunk.previousEnd)
        ? [index]
        : [],
    );
    const currentIndexes = currentRanges.flatMap((range, index) =>
      !currentUsed[index] &&
      rangeIntersectsHunkSpan(range, hunk.currentStart, hunk.currentEnd)
        ? [index]
        : [],
    );
    if (previousIndexes.length === 0 || currentIndexes.length === 0) continue;

    const previousStart = minimumOf(
      previousIndexes.map((index) => previousRanges[index]?.start ?? 0),
    );
    const previousEnd = maximumOf(
      previousIndexes.map((index) => previousRanges[index]?.end ?? 0),
    );
    const currentStart = minimumOf(
      currentIndexes.map((index) => currentRanges[index]?.start ?? 0),
    );
    const currentEnd = maximumOf(
      currentIndexes.map((index) => currentRanges[index]?.end ?? 0),
    );
    for (const index of previousIndexes) previousUsed[index] = true;
    for (const index of currentIndexes) currentUsed[index] = true;
    cover(previousCovered, previousStart, previousEnd);
    cover(currentCovered, currentStart, currentEnd);
    fragments.push(
      changeFragment(file, language, {
        previousLines,
        previousStart,
        previousEnd,
        currentLines,
        currentStart,
        currentEnd,
      }),
    );
  }

  for (const [index, range] of currentRanges.entries()) {
    if (currentUsed[index] || !range) continue;
    cover(currentCovered, range.start, range.end);
    fragments.push(
      changeFragment(file, language, {
        currentLines,
        currentStart: range.start,
        currentEnd: range.end,
      }),
    );
  }
  for (const [index, range] of previousRanges.entries()) {
    if (previousUsed[index] || !range) continue;
    cover(previousCovered, range.start, range.end);
    fragments.push(
      changeFragment(file, language, {
        previousLines,
        previousStart: range.start,
        previousEnd: range.end,
      }),
    );
  }
  return fragments;
}

/** Fails closed when parser output leaves a changed PR line unreviewable. */
function assertChangedLinesCovered(
  path: string,
  side: "base" | "head",
  changed: boolean[],
  covered: boolean[],
) {
  const missing = changed.flatMap((isChanged, index) =>
    isChanged && !covered[index] ? [index + 1] : [],
  );
  if (missing.length > 0) {
    throw new Error(
      `Analysis did not cover changed ${side} lines in ${path}: ${missing.join(", ")}`,
    );
  }
}

/** Returns whether a one-based line span holds at least one line changed by the PR. */
function intersectsChangedLines(
  span: { startLine: number; endLine: number },
  changed: boolean[],
) {
  const start = Math.max(0, span.startLine - 1);
  const end = Math.min(changed.length, span.endLine);
  for (let index = start; index < end; index += 1) {
    if (changed[index]) return true;
  }
  return false;
}

/** Reports whether a span still holds a changed line no unit has claimed. */
function ownsUnclaimedChange(
  span: { startLine: number; endLine: number },
  changed: readonly boolean[],
  covered: readonly boolean[],
) {
  const start = Math.max(0, span.startLine - 1);
  const end = Math.min(covered.length, span.endLine);
  for (let index = start; index < end; index += 1) {
    if (changed[index] && !covered[index]) return true;
  }
  return false;
}

/** Records every line of a span as answered by the unit that claimed it. */
function markSpanCovered(
  span: { startLine: number; endLine: number },
  covered: boolean[],
) {
  const start = Math.max(0, span.startLine - 1);
  const end = Math.min(covered.length, span.endLine);
  for (let index = start; index < end; index += 1) covered[index] = true;
}

const importedIdentifier = /^[\w$][\w$.]*$/;

/**
 * Escapes every character a regular expression would otherwise read as syntax.
 *
 * The names reaching this are already narrowed to word characters, `$` and
 * `.`, so only the dot can occur in practice. Escaping the whole set anyway
 * keeps the pattern correct where it is built rather than resting on a test
 * several lines above it.
 */
function escapeRegExp(value: string) {
  return value.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&");
}

/** Compiles whole-word matchers for the names one import statement binds. */
function importedNamePatterns(statement: ImportStatement) {
  return statement.references.flatMap(({ local, specifier }) => {
    // Wildcard and whole-module imports bind no local identifier, so a body
    // reaches them through the specifier's final segment instead — Go spells
    // `import "fmt"` as `fmt.Sprint`. Requiring an identifier also stops the
    // placeholder itself from matching arbitrary punctuation in a body.
    const name = importedIdentifier.test(local)
      ? local
      : (specifier.split(/[/.]/).at(-1) ?? "");
    return importedIdentifier.test(name)
      ? [new RegExp(`(^|[^\\w$])${escapeRegExp(name)}([^\\w$]|$)`)]
      : [];
  });
}

/** Records one contextual range on a unit without dropping the range it owns. */
function addRelatedRange(unit: RawUnit, range: ReviewUnitRange) {
  const [current] = unitOwnershipRanges(unit, "current");
  const [previous] = unitOwnershipRanges(unit, "previous");
  unit.relatedRanges = [
    ...(unit.relatedRanges ?? [
      {
        startLine: current?.startLine,
        endLine: current?.endLine,
        previousStartLine: previous?.startLine,
        previousEndLine: previous?.endLine,
      },
    ]),
    range,
  ].sort(
    (left, right) =>
      (left.startLine ?? left.previousStartLine ?? Number.MAX_SAFE_INTEGER) -
      (right.startLine ?? right.previousStartLine ?? Number.MAX_SAFE_INTEGER),
  );
}

/**
 * Folds each changed import statement into the changed units that use it.
 *
 * An import exists for the declarations that reference it, so the declaration
 * spelling a newly imported symbol is the only card on which a reviewer can
 * judge the import. Recording the statement's range on that unit keeps the edit
 * inside a reviewable card — and therefore inside a review concept — instead of
 * leaving it as whole-file context that no card renders. A statement no changed
 * unit references is deliberately left uncovered so it surfaces as its own
 * change unit rather than silently re-opening declarations that never used it.
 *
 * Matching on the bound name keeps the rule language-neutral, because every
 * adapter reports import references through the shared statement model rather
 * than through per-language syntax.
 */
function foldContextualImportChanges(
  source: string,
  language: SupportedLanguage,
  changed: boolean[],
  covered: boolean[],
  units: Array<{ unit: RawUnit; source: string }>,
  side: "current" | "previous",
) {
  return parseImportStatements(source, language).flatMap((statement) => {
    if (!intersectsChangedLines(statement, changed)) return [];
    const patterns = importedNamePatterns(statement);
    const users = units.filter((candidate) =>
      patterns.some((pattern) => pattern.test(candidate.source)),
    );
    if (users.length === 0) return [];
    for (
      let index = Math.max(0, statement.startLine - 1);
      index < Math.min(changed.length, statement.endLine);
      index += 1
    ) {
      if (changed[index]) covered[index] = true;
    }
    for (const { unit } of users) {
      addRelatedRange(
        unit,
        side === "current"
          ? { startLine: statement.startLine, endLine: statement.endLine }
          : {
              previousStartLine: statement.startLine,
              previousEndLine: statement.endLine,
            },
      );
    }
    return [statement];
  });
}

/** Hashes the import statements intentionally absorbed as unit context. */
function contextualImportHash(
  statements: ImportStatement[],
  language: SupportedLanguage,
) {
  return statements.length > 0
    ? sha256(
        statements
          .map((statement) =>
            statement.references.length > 0
              ? JSON.stringify(
                  statement.references.map(
                    ({ specifier, imported, local, kind }) => ({
                      specifier,
                      imported,
                      local,
                      kind,
                    }),
                  ),
                )
              : semanticSource(statement.source, language),
          )
          .join("\n"),
      )
    : "";
}

/** Treats changed blank separators as layout belonging to nearby logical units. */
function markContextualBlankChanges(
  lines: readonly string[],
  changed: boolean[],
  covered: boolean[],
) {
  for (let index = 0; index < changed.length; index += 1) {
    if (changed[index] && !lines[index]?.trim()) covered[index] = true;
  }
}

/**
 * Treats a changed block-closing line as punctuation owned by the construct it
 * terminates, so a reflowed `});` never becomes a line-numbered review card of
 * its own. The source is only parsed once an uncovered changed line remains.
 */
function markContextualBlockCloserChanges(
  source: string,
  language: SupportedLanguage,
  changed: boolean[],
  covered: boolean[],
) {
  if (language === "text") return;
  if (!changed.some((isChanged, index) => isChanged && !covered[index])) return;
  for (const line of blockCloserLines(language, source)) {
    if (changed[line - 1]) covered[line - 1] = true;
  }
}

/**
 * Gives a declaration this revision introduces the members it introduced with it.
 *
 * A container is normally truncated to its header so that each member can be
 * signed off on its own, which is the right reading of a class that gained a
 * field. It is the wrong reading of a class that did not exist: its ten fields
 * are not ten decisions, they are one — the class — and nobody can judge a
 * field of a type they have not read. So a declaration absent from the previous
 * revision is restored to its full extent and answers for everything inside it,
 * while one that was already there keeps reviewing its members separately.
 *
 * Nesting needs no special case: an outer declaration absorbs an inner one the
 * same way it absorbs a field, because the inner one is inside its extent.
 */
function absorbNewDeclarationMembers(
  file: SourceFile,
  units: RawUnit[],
  previousKeys: ReadonlySet<string>,
) {
  const introduced = units.filter(
    ({ stableKey }) => !previousKeys.has(stableKey),
  );
  if (introduced.length === 0) return units;
  /** How far a declaration reaches, past the header a card may show. */
  const extentOf = (unit: RawUnit) => unit.bodyEndLine ?? unit.endLine;
  const absorbed = new Set<string>();
  for (const container of introduced) {
    // A range the analyzer invented stands for itself and for nothing around
    // it, and a file's context record is not a declaration either.
    if (container.invented || container.kind === "file") continue;
    for (const member of introduced) {
      if (member === container) continue;
      const inside =
        member.startLine >= container.startLine &&
        member.endLine <= extentOf(container);
      // Equal spans are the same declaration read twice, and neither can
      // stand for the other.
      const encloses =
        container.startLine < member.startLine ||
        extentOf(container) > member.endLine;
      if (inside && encloses) absorbed.add(member.stableKey);
    }
  }
  const lines = file.content.split("\n");
  return units
    .filter(({ stableKey }) => !absorbed.has(stableKey))
    .map((unit) => {
      if (unit.bodyEndLine === undefined || previousKeys.has(unit.stableKey)) {
        return unit;
      }
      const source = lines
        .slice(unit.startLine - 1, unit.bodyEndLine)
        .join("\n");
      return {
        ...unit,
        endLine: unit.bodyEndLine,
        complexity: unit.bodyComplexity ?? unit.complexity,
        source,
        contentHash: sha256(source),
        semanticHash: sha256(
          `${unit.changeType}:${semanticSource(source, unit.language)}`,
        ),
      };
    });
}

/** Reports whether a source holds a comment among its top-level nodes. */
function holdsComment(source: string, language: TreeSitterLanguage) {
  return withSyntaxTree(language, source, (tree) =>
    tree.rootNode.namedChildren.some((node) =>
      Boolean(node?.type.includes("comment")),
    ),
  );
}

/**
 * Gives the comments a new file adds outside every declaration a card of their own.
 *
 * Declarations and module statements already hold a new file's code, and its
 * imports, package header and blank separators are the context those cards
 * are read with. A comment outside them — one closing the file, a banner
 * between sections — is text no card renders, and crediting it to the nearest
 * declaration would count a line the reviewer is never shown and keep that
 * declaration signed off when a later revision appends to the file.
 */
function withAddedFileRemainder(
  file: SourceFile,
  language: SupportedLanguage,
  units: RawUnit[],
) {
  if (language === "text" || file.isBinary || file.skipReason) return units;
  const lines = file.content.split("\n");
  const { current: changed } = changedLineMasks("", file.content);
  const covered = new Array<boolean>(lines.length).fill(false);
  for (const unit of units) {
    for (const range of unitOwnershipRanges(unit, "current")) {
      markSpanCovered(range, covered);
    }
  }
  if (!changed.some((isChanged, index) => isChanged && !covered[index])) {
    return units;
  }
  markContextualBlankChanges(lines, changed, covered);
  for (const statement of parseImportStatements(file.content, language)) {
    markSpanCovered(statement, covered);
  }
  markContextualBlockCloserChanges(file.content, language, changed, covered);
  const isContextOnly =
    languageAdapterForFile(file)?.isContextOnly ??
    ((source: string) => isImportOnlySource(source, language));
  const comments = uncoveredChangeFragments(
    file,
    language,
    [],
    lines,
    [],
    changed,
    [],
    covered,
  ).filter(
    ({ source }) => !isContextOnly(source) || holdsComment(source, language),
  );
  return [...units, ...comments];
}

/**
 * Whether a revision's two sides describe the same file, so its declarations
 * can be scoped to what actually changed between them.
 *
 * A rename is such a revision: the file kept its content and took a new path,
 * so a byte-identical move contributes nothing to review, and a move that
 * also edits the file asks only for the edits. Only an addition or a deletion
 * has a single side to show.
 */
function revisionComparesSides(file: SourceFile) {
  return file.changeType === "modified" || file.changeType === "renamed";
}

/** Scopes parsed units to the actual base-to-head changes in one modified or moved file. */
function prScopedReviewUnits(
  file: SourceFile,
  language: SupportedLanguage,
  currentUnits: RawUnit[],
) {
  if (
    !revisionComparesSides(file) ||
    file.previousContent === undefined ||
    file.isBinary ||
    file.skipReason
  ) {
    // Only a file the revision adds introduces its declarations whole. An
    // unstated change type means a revision whose previous side was not
    // supplied, which is read as a modification and keeps its members.
    const whole =
      file.changeType === "added"
        ? withAddedFileRemainder(
            file,
            language,
            absorbNewDeclarationMembers(file, currentUnits, new Set()),
          )
        : currentUnits;
    return whole.length > 0 ||
      file.changeType === undefined ||
      language !== "text"
      ? whole
      : [wholeFileDeclaration(file, language)];
  }

  const previousFile: SourceFile = {
    ...file,
    content: file.previousContent,
    previousContent: undefined,
  };
  const previousUnits = rawFileReviewUnits(previousFile).reviewUnits;
  const previousByKey = new Map(
    previousUnits.map((unit) => [unit.stableKey, unit]),
  );
  const scopedUnits = absorbNewDeclarationMembers(
    file,
    currentUnits,
    new Set(previousByKey.keys()),
  );
  const currentByKey = new Map(
    scopedUnits.map((unit) => [unit.stableKey, unit]),
  );
  const renamed = renamedUnitPairs(
    scopedUnits,
    previousUnits,
    currentByKey,
    previousByKey,
    changedLineHunks(file.previousContent, file.content),
  );
  const masks = changedLineMasks(file.previousContent, file.content);
  const currentLines = file.content.split("\n");
  const previousLines = file.previousContent.split("\n");
  const currentCovered = new Array<boolean>(currentLines.length).fill(false);
  const previousCovered = new Array<boolean>(previousLines.length).fill(false);

  const changedCandidates = scopedUnits
    .flatMap((unit) => {
      const previous =
        previousByKey.get(unit.stableKey) ?? renamed.pairs.get(unit.stableKey);
      // A revision that only removes lines leaves the head side untouched, so
      // a declaration that lost one is invisible to the head mask alone. Its
      // own base span is where that edit shows.
      if (
        !intersectsChangedLines(unit, masks.current) &&
        !(previous && intersectsChangedLines(previous, masks.previous))
      ) {
        return [];
      }
      if (previous?.contentHash === unit.contentHash) return [];
      return [{ unit, previous }];
    })
    .sort(
      (left, right) =>
        left.unit.endLine -
          left.unit.startLine -
          (right.unit.endLine - right.unit.startLine) ||
        left.unit.startLine - right.unit.startLine ||
        left.unit.stableKey.localeCompare(right.unit.stableKey),
    );
  const changedCurrent: RawUnit[] = [];
  for (const { unit, previous } of changedCandidates) {
    // Candidates are sorted smallest first, so the innermost declaration
    // claims a changed line and the ones enclosing it find nothing left.
    const ownsChangedLine =
      ownsUnclaimedChange(unit, masks.current, currentCovered) ||
      (previous !== undefined &&
        ownsUnclaimedChange(previous, masks.previous, previousCovered));
    if (!ownsChangedLine) continue;
    markSpanCovered(unit, currentCovered);
    if (previous) markSpanCovered(previous, previousCovered);
    changedCurrent.push({
      ...unit,
      previousSource: previous?.source,
      previousStartLine: previous?.startLine,
      previousEndLine: previous?.endLine,
      semanticHash: previous
        ? unit.semanticHash
        : sha256(`added:${semanticSource(unit.source, language)}`),
      changeType: previous ? ("modified" as const) : ("added" as const),
    });
  }

  const deletedUnits = previousUnits.flatMap((unit) => {
    if (
      currentByKey.has(unit.stableKey) ||
      renamed.matchedPrevious.has(unit.stableKey)
    ) {
      return [];
    }
    if (!intersectsChangedLines(unit, masks.previous)) return [];
    for (
      let index = Math.max(0, unit.startLine - 1);
      index < Math.min(previousCovered.length, unit.endLine);
      index += 1
    ) {
      previousCovered[index] = true;
    }
    return [
      {
        ...unit,
        previousSource: unit.source,
        previousStartLine: unit.startLine,
        previousEndLine: unit.endLine,
        semanticHash: sha256(
          `deleted:${semanticSource(unit.source, language)}`,
        ),
        changeType: "deleted" as const,
      },
    ];
  });

  const currentLogicalUnits = changedCurrent.flatMap((unit) =>
    isImportOnlySource(unit.source, language)
      ? []
      : [{ unit, source: unit.source }],
  );
  const previousLogicalUnits = [
    ...deletedUnits.flatMap((unit) =>
      isImportOnlySource(unit.source, language)
        ? []
        : [{ unit, source: unit.source }],
    ),
    ...changedCurrent.flatMap((unit) =>
      unit.previousSource !== undefined &&
      !isImportOnlySource(unit.previousSource, language)
        ? [{ unit, source: unit.previousSource }]
        : [],
    ),
  ];
  const absorbedCurrentImports =
    currentLogicalUnits.length > 0
      ? foldContextualImportChanges(
          file.content,
          language,
          masks.current,
          currentCovered,
          currentLogicalUnits,
          "current",
        )
      : [];
  if (currentLogicalUnits.length > 0) {
    markContextualBlankChanges(currentLines, masks.current, currentCovered);
    markContextualBlockCloserChanges(
      file.content,
      language,
      masks.current,
      currentCovered,
    );
  }
  const absorbedPreviousImports =
    previousLogicalUnits.length > 0
      ? foldContextualImportChanges(
          file.previousContent,
          language,
          masks.previous,
          previousCovered,
          previousLogicalUnits,
          "previous",
        )
      : [];
  if (previousLogicalUnits.length > 0) {
    markContextualBlankChanges(previousLines, masks.previous, previousCovered);
    markContextualBlockCloserChanges(
      file.previousContent,
      language,
      masks.previous,
      previousCovered,
    );
  }
  const currentImportHash = contextualImportHash(
    absorbedCurrentImports,
    language,
  );
  const previousImportHash = contextualImportHash(
    absorbedPreviousImports,
    language,
  );
  if (
    (currentImportHash || previousImportHash) &&
    currentImportHash !== previousImportHash
  ) {
    for (const unit of [...changedCurrent, ...deletedUnits]) {
      unit.semanticHash = sha256(
        `${unit.semanticHash}:contextual-imports:${currentImportHash}:${previousImportHash}`,
      );
    }
  }
  const fragments = uncoveredChangeFragments(
    file,
    language,
    previousLines,
    currentLines,
    masks.previous,
    masks.current,
    previousCovered,
    currentCovered,
  );
  assertChangedLinesCovered(file.path, "head", masks.current, currentCovered);
  assertChangedLinesCovered(file.path, "base", masks.previous, previousCovered);
  return [...changedCurrent, ...deletedUnits, ...fragments];
}

interface UnitSymbolProfile {
  unit: RawUnit;
  currentRange?: { startLine: number; endLine: number };
  previousRange?: { startLine: number; endLine: number };
  current: Map<string, SemanticSymbolOccurrence[]>;
  previous: Map<string, SemanticSymbolOccurrence[]>;
  added: Set<string>;
  removed: Set<string>;
}

const conceptSymbolStopWords = new Set([
  "args",
  "boolean",
  "data",
  "error",
  "false",
  "index",
  "item",
  "null",
  "number",
  "object",
  "props",
  "result",
  "self",
  "state",
  "string",
  "super",
  "this",
  "true",
  "undefined",
  "value",
]);

/**
 * Bounds the material a merge may add on top of the largest change it already
 * holds. A concept is one card and one sign-off: the engine cannot split an
 * oversized declaration, but it must not manufacture one either. Roughly half a
 * screen of extra code — the other members plus the untouched lines the merged
 * span drags in — is what a reviewer absorbs in the same pass as the change the
 * card is named after. Past that the members read better as their own named
 * cards, which dependency ordering already keeps adjacent.
 */
const conceptMergeLineBudget = 40;

/**
 * Bounds how many atomic cards one concept may replace. The merged title names a
 * single member and counts the rest, so it can only honestly stand for a
 * handful; beyond that the swallowed declarations lose the titles a reviewer
 * navigates and signs off by.
 */
const conceptMemberBudget = 4;

/** Indexes semantic occurrences whose source coordinates overlap one range. */
function symbolsWithinRange(
  occurrences: SemanticSymbolOccurrence[],
  range?: { startLine: number; endLine: number },
) {
  const symbols = new Map<string, SemanticSymbolOccurrence[]>();
  if (!range) return symbols;
  for (const occurrence of occurrences) {
    if (
      occurrence.endLine < range.startLine ||
      occurrence.startLine > range.endLine
    ) {
      continue;
    }
    appendToIndex(symbols, occurrence.name, occurrence);
  }
  return symbols;
}

/** Finds symbol counts that changed inside the corresponding unit slices. */
function changedProfileNames(
  before: Map<string, SemanticSymbolOccurrence[]>,
  after: Map<string, SemanticSymbolOccurrence[]>,
  direction: "added" | "removed",
) {
  const names = new Set([...before.keys(), ...after.keys()]);
  return new Set(
    [...names].filter((name) => {
      const previousCount = before.get(name)?.length ?? 0;
      const currentCount = after.get(name)?.length ?? 0;
      return direction === "removed"
        ? previousCount > currentCount
        : currentCount > previousCount;
    }),
  );
}

/** Checks whether a definition's lexical scope can contain an occurrence. */
function scopesResolve(
  definitions: SemanticSymbolOccurrence[],
  occurrences: SemanticSymbolOccurrence[],
) {
  return definitions.some((definition) => {
    const specificScopes = definition.scopeChain.filter(
      (scope) => scope !== "<file>",
    );
    if (specificScopes.length === 0) return true;
    return occurrences.some((occurrence) =>
      specificScopes.some((scope) => occurrence.scopeChain.includes(scope)),
    );
  });
}

/** Pairs members with their range on one diff side, skipping absent sides. */
function conceptSideRanges(
  members: readonly UnitSymbolProfile[],
  side: "currentRange" | "previousRange",
) {
  return members.flatMap((member) => {
    const range = member[side];
    return range ? [{ member, range }] : [];
  });
}

/**
 * Returns the member whose declaration opens the merged card.
 *
 * A concept renders its head-side source whenever any member survives into the
 * head revision, so the card literally starts on the earliest range of that
 * side; naming the concept after any other member would title the card with a
 * symbol a reviewer never reads at its first line.
 */
function conceptOpeningMember(members: readonly UnitSymbolProfile[]) {
  const current = conceptSideRanges(members, "currentRange");
  const rendered =
    current.length > 0 ? current : conceptSideRanges(members, "previousRange");
  return rendered
    .sort(
      (left, right) =>
        left.range.startLine - right.range.startLine ||
        right.range.endLine - left.range.endLine ||
        left.member.unit.stableKey.localeCompare(right.member.unit.stableKey),
    )
    .at(0)?.member;
}

/**
 * Checks that related changes still read as a single reviewable card.
 *
 * Merging is discretionary, so it has to earn the atomic cards it consumes:
 * the concept stays within its member and line budgets, and it opens on a
 * declaration whose own name can title it. Module units are named after a line
 * range or the file itself, which names nothing a reviewer can sign off.
 */
function conceptRemainsAtomic(members: readonly UnitSymbolProfile[]) {
  if (members.length > conceptMemberBudget) return false;
  const opening = conceptOpeningMember(members);
  if (!opening || opening.unit.kind === "module") return false;
  return (["currentRange", "previousRange"] as const).every((side) => {
    const ranges = conceptSideRanges(members, side).map(({ range }) => range);
    if (ranges.length === 0) return true;
    const span =
      Math.max(...ranges.map(({ endLine }) => endLine)) -
      Math.min(...ranges.map(({ startLine }) => startLine));
    const largestMember = Math.max(
      ...ranges.map(({ startLine, endLine }) => endLine - startLine),
    );
    return span - largestMember <= conceptMergeLineBudget;
  });
}

/** Creates one deterministic multi-range concept from related atomic units. */
function mergeConceptUnits(file: SourceFile, members: UnitSymbolProfile[]) {
  const currentRanges = members.flatMap(({ currentRange }) =>
    currentRange ? [currentRange] : [],
  );
  const previousRanges = members.flatMap(({ previousRange }) =>
    previousRange ? [previousRange] : [],
  );
  const relatedRanges = members
    // A member that already renders disjoint ranges — a declaration holding the
    // import statement it uses — keeps them, so merging never hides a line the
    // member alone would have shown.
    .flatMap(
      ({ unit, currentRange, previousRange }): ReviewUnitRange[] =>
        unit.relatedRanges ?? [
          {
            startLine: currentRange?.startLine,
            endLine: currentRange?.endLine,
            previousStartLine: previousRange?.startLine,
            previousEndLine: previousRange?.endLine,
          },
        ],
    )
    .sort(
      (left, right) =>
        (left.startLine ?? left.previousStartLine ?? Number.MAX_SAFE_INTEGER) -
        (right.startLine ?? right.previousStartLine ?? Number.MAX_SAFE_INTEGER),
    );
  const currentStart = Math.min(
    ...currentRanges.map(({ startLine }) => startLine),
  );
  const currentEnd = Math.max(...currentRanges.map(({ endLine }) => endLine));
  const previousStart = Math.min(
    ...previousRanges.map(({ startLine }) => startLine),
  );
  const previousEnd = Math.max(...previousRanges.map(({ endLine }) => endLine));
  const currentSource =
    currentRanges.length > 0
      ? file.content
          .split("\n")
          .slice(currentStart - 1, currentEnd)
          .join("\n")
      : "";
  const previousSource =
    previousRanges.length > 0
      ? (file.previousContent ?? "")
          .split("\n")
          .slice(previousStart - 1, previousEnd)
          .join("\n")
      : undefined;
  const anchor = conceptOpeningMember(members)?.unit;
  if (!anchor) throw new Error("A review concept must contain an anchor");
  const memberKeys = members
    .map(({ unit }) => unit.stableKey)
    .sort((left, right) => left.localeCompare(right));
  const changeTypes = new Set(members.map(({ unit }) => unit.changeType));
  const changeType =
    changeTypes.size === 1
      ? (members[0]?.unit.changeType ?? "modified")
      : ("modified" as const);
  const stableKey = stableReviewKey(
    file.path,
    anchor.kind,
    `<concept:${sha256(memberKeys.join("\0"))}>`,
  );
  return {
    ...anchor,
    stableKey,
    name: `${anchor.name} · ${members.length} related changes`,
    signature: `Related changes for ${anchor.name}`,
    startLine:
      currentRanges.length > 0 ? currentStart : Math.max(1, previousStart),
    endLine: currentRanges.length > 0 ? currentEnd : Math.max(1, previousEnd),
    source: currentRanges.length > 0 ? currentSource : (previousSource ?? ""),
    previousSource,
    previousStartLine: previousRanges.length > 0 ? previousStart : undefined,
    previousEndLine: previousRanges.length > 0 ? previousEnd : undefined,
    contentHash: sha256(
      members
        .map(({ unit }) => unit.contentHash)
        .sort()
        .join("\0"),
    ),
    semanticHash: sha256(
      `${changeType}:${members
        .map(({ unit }) => unit.semanticHash)
        .sort()
        .join("\0")}`,
    ),
    changeType,
    complexity: members.reduce(
      (total, { unit }) => total + unit.complexity - 1,
      1,
    ),
    dependencies: [
      ...new Set(members.flatMap(({ unit }) => unit.dependencies)),
    ].filter((dependency) => !memberKeys.includes(dependency)),
    relatedRanges,
  } satisfies RawUnit;
}

/**
 * Clusters high-confidence definition/reference changes into review concepts.
 *
 * The algorithm is language-neutral after Tree-sitter adapters normalize
 * identifiers, definitions, references, and lexical scope chains.
 *
 * A file reviewed whole is read declaration by declaration, not as a diff, so
 * its units must not depend on whether a previous revision exists: the same
 * source has to segment the same way in every snapshot.
 */
function clusterRelatedChangeUnits(
  file: SourceFile,
  language: SupportedLanguage,
  units: RawUnit[],
) {
  if (
    language === "text" ||
    file.reviewWholeFile ||
    !revisionComparesSides(file) ||
    !file.previousContent ||
    units.length < 2
  ) {
    return units;
  }
  const treeLanguage = language as TreeSitterLanguage;
  const currentOccurrences = semanticSymbolOccurrences(
    treeLanguage,
    file.content,
  );
  const previousOccurrences = semanticSymbolOccurrences(
    treeLanguage,
    file.previousContent,
  );
  const profiles: UnitSymbolProfile[] = units.map((unit) => {
    const currentRange =
      unit.changeType === "deleted"
        ? undefined
        : { startLine: unit.startLine, endLine: unit.endLine };
    const previousRange =
      unit.previousStartLine !== undefined && unit.previousEndLine !== undefined
        ? {
            startLine: unit.previousStartLine,
            endLine: unit.previousEndLine,
          }
        : undefined;
    const current = symbolsWithinRange(currentOccurrences, currentRange);
    const previous = symbolsWithinRange(previousOccurrences, previousRange);
    return {
      unit,
      currentRange,
      previousRange,
      current,
      previous,
      added: changedProfileNames(previous, current, "added"),
      removed: changedProfileNames(previous, current, "removed"),
    };
  });
  const parents = profiles.map((_, index) => index);
  /** Resolves one profile's concept root, compressing the path it walked. */
  const find = (index: number) => {
    let root = index;
    while ((parents[root] ?? root) !== root) root = parents[root] ?? root;
    let node = index;
    while (node !== root) {
      const next = parents[node] ?? node;
      parents[node] = root;
      node = next;
    }
    return root;
  };
  /** Joins two profiles into the same deterministic concept set. */
  const union = (left: number, right: number) => {
    const leftRoot = find(left);
    const rightRoot = find(right);
    if (leftRoot !== rightRoot) parents[rightRoot] = leftRoot;
  };
  const fullCounts = new Map<string, number>();
  for (const occurrence of [...currentOccurrences, ...previousOccurrences]) {
    fullCounts.set(occurrence.name, (fullCounts.get(occurrence.name) ?? 0) + 1);
  }
  for (const direction of ["removed", "added"] as const) {
    const side = direction === "removed" ? "previous" : "current";
    const names = new Set(
      profiles.flatMap((profile) => [...profile[direction]]),
    );
    for (const name of names) {
      if (
        name.length < 3 ||
        conceptSymbolStopWords.has(name.toLowerCase()) ||
        (fullCounts.get(name) ?? 0) > 48
      ) {
        continue;
      }
      const owners = profiles
        .flatMap((profile, index) => {
          if (!profile[direction].has(name)) return [];
          const definitions = (profile[side].get(name) ?? []).filter(
            ({ role }) => role === "definition",
          );
          const range =
            side === "previous" ? profile.previousRange : profile.currentRange;
          return definitions.length > 0 && range
            ? [
                {
                  index,
                  definitions,
                  rangeSize: range.endLine - range.startLine,
                },
              ]
            : [];
        })
        .sort(
          (left, right) =>
            left.rangeSize - right.rangeSize || left.index - right.index,
        );
      if (
        owners.length === 0 ||
        (owners[1] && owners[0]?.rangeSize === owners[1].rangeSize)
      ) {
        continue;
      }
      const owner = owners[0];
      if (!owner) continue;
      const related = profiles.flatMap((profile, index) => {
        if (index === owner.index || !profile[direction].has(name)) return [];
        const occurrences = profile[side].get(name) ?? [];
        return scopesResolve(owner.definitions, occurrences) ? [index] : [];
      });
      if (related.length === 0 || related.length > 24) continue;
      for (const index of related) union(owner.index, index);
    }
  }
  const grouped = new Map<number, UnitSymbolProfile[]>();
  profiles.forEach((profile, index) => {
    const root = find(index);
    appendToIndex(grouped, root, profile);
  });
  const aliases = new Map<string, string>();
  const merged = [...grouped.values()].flatMap((members) => {
    if (members.length === 1 || !conceptRemainsAtomic(members)) {
      return members.map(({ unit }) => unit);
    }
    const concept = mergeConceptUnits(file, members);
    for (const { unit } of members)
      aliases.set(unit.stableKey, concept.stableKey);
    return [concept];
  });
  return merged.map((unit) => ({
    ...unit,
    dependencies: [
      ...new Set(
        unit.dependencies
          .map((dependency) => aliases.get(dependency) ?? dependency)
          .filter((dependency) => dependency !== unit.stableKey),
      ),
    ],
  }));
}

/**
 * How many units the exact cyclic depth walks may enter in one revision.
 *
 * The exact definition walks everything reachable from each unit on or behind
 * a cycle, once per unit, so its cost grows with the square of a tangle's size.
 * The allowance takes well under a second to spend and covers a ring of about
 * 3,000 units, so ordinary repositories stay far inside it; a revision past it
 * takes the component depths instead, which cost one pass over the graph.
 */
const EXACT_CYCLE_DEPTH_STEPS = 10_000_000;

/** Signals that the exact cyclic depth walks would exceed their allowance. */
class CycleDepthBudgetExceeded extends Error {}

/**
 * Calculates dependency depths: the longest dependency path below each unit.
 *
 * Units clear of every cycle take the longest path in one topological pass.
 * A unit on or behind a cycle takes the walk from that unit alone, where a
 * dependency that closes a cycle back onto the walked path counts as depth 0,
 * so each unit of a ring counts every hop back to itself. That walk depends on
 * where it starts, so it is repeated for every such unit; when the repetitions
 * would exceed `EXACT_CYCLE_DEPTH_STEPS`, every unit of a cycle instead takes
 * its component's size plus the deepest path leaving the component, and every
 * unit behind one the longest path over those component depths.
 */
export function calculateRevisionDepths(
  dependencies: Map<string, string[]>,
  exactSteps = EXACT_CYCLE_DEPTH_STEPS,
) {
  const remaining = new Map(
    [...dependencies].map(([key, values]) => [key, values.length]),
  );
  const parents = new Map<string, string[]>();
  for (const [key, values] of dependencies)
    for (const dependency of values) appendToIndex(parents, dependency, key);
  const depths = new Map<string, number>();
  const queue = [...remaining]
    .filter(([, count]) => count === 0)
    .map(([key]) => key);
  for (const key of queue) depths.set(key, 0);
  for (let index = 0; index < queue.length; index++) {
    const key = queue[index];
    if (key === undefined) continue;
    for (const parent of parents.get(key) ?? []) {
      depths.set(
        parent,
        Math.max(depths.get(parent) ?? 0, (depths.get(key) ?? 0) + 1),
      );
      const count = (remaining.get(parent) ?? 0) - 1;
      remaining.set(parent, count);
      if (count === 0) queue.push(parent);
    }
  }
  parents.clear();
  const pending = [...dependencies.keys()].filter(
    (key) => remaining.get(key) !== 0,
  );
  if (pending.length === 0) return depths;
  // Everything a pending unit reaches outside the pending set is acyclic, so
  // its depth is settled and folds straight into the unit's starting value.
  // Only the pending units themselves are walked.
  const position = new Map(pending.map((key, index) => [key, index]));
  const base = new Int32Array(pending.length);
  const children: number[][] = pending.map((key, index) => {
    const pendingChildren: number[] = [];
    let settled = 0;
    for (const dependency of dependencies.get(key) ?? []) {
      const child = position.get(dependency);
      if (child !== undefined) pendingChildren.push(child);
      else settled = Math.max(settled, 1 + (depths.get(dependency) ?? 0));
    }
    base[index] = settled;
    return pendingChildren;
  });
  remaining.clear();
  position.clear();
  const resolved =
    exactCycleDepths(children, base, exactSteps) ??
    componentCycleDepths(children, base);
  pending.forEach((key, index) => {
    depths.set(key, resolved[index] as number);
  });
  return depths;
}

interface DepthFrame {
  node: number;
  next: number;
  value: number;
}

/**
 * Walks every pending unit on its own, as the depth definition reads, or
 * returns undefined once the walks would enter more than `steps` units.
 */
function exactCycleDepths(
  children: readonly (readonly number[])[],
  base: Int32Array,
  steps: number,
) {
  const count = children.length;
  const result = new Int32Array(count);
  // A unit's memoized value belongs to the walk whose number it carries, so a
  // new walk starts from an empty memo without clearing one.
  const memoWalk = new Int32Array(count).fill(-1);
  const memoValue = new Int32Array(count);
  const onPath = new Uint8Array(count);
  const stack: DepthFrame[] = [];
  let entered = 0;
  /** Returns a known depth, or pushes the unit as a frame still to be walked. */
  const enter = (node: number, walk: number) => {
    if (memoWalk[node] === walk) return memoValue[node] as number;
    if (onPath[node]) return 0;
    entered += 1;
    if (entered > steps) throw new CycleDepthBudgetExceeded();
    onPath[node] = 1;
    stack.push({ node, next: 0, value: base[node] as number });
    return undefined;
  };
  try {
    for (let root = 0; root < count; root += 1) {
      enter(root, root);
      while (stack.length > 0) {
        const frame = stack[stack.length - 1] as DepthFrame;
        const nodeChildren = children[frame.node] as readonly number[];
        if (frame.next < nodeChildren.length) {
          const child = nodeChildren[frame.next] as number;
          frame.next += 1;
          const value = enter(child, root);
          if (value !== undefined)
            frame.value = Math.max(frame.value, 1 + value);
          continue;
        }
        stack.pop();
        onPath[frame.node] = 0;
        memoWalk[frame.node] = root;
        memoValue[frame.node] = frame.value;
        const parent = stack[stack.length - 1];
        if (parent) parent.value = Math.max(parent.value, 1 + frame.value);
        else result[root] = frame.value;
      }
    }
  } catch (error) {
    if (error instanceof CycleDepthBudgetExceeded) return undefined;
    throw error;
  }
  return result;
}

/**
 * Gives every unit of a cycle its component's size plus the deepest path
 * leaving the component, and every other pending unit the longest path over
 * those depths, in one pass over the condensed graph.
 */
function componentCycleDepths(
  children: readonly (readonly number[])[],
  base: Int32Array,
) {
  const result = new Int32Array(children.length);
  const component = new Int32Array(children.length).fill(-1);
  stronglyConnectedComponents(
    children.length,
    (node) => children[node] as readonly number[],
  ).forEach((members, index) => {
    for (const member of members) component[member] = index;
    let below = 0;
    let cyclic = members.length > 1;
    for (const member of members) {
      below = Math.max(below, base[member] as number);
      for (const child of children[member] as readonly number[]) {
        if (component[child] !== index) {
          below = Math.max(below, 1 + (result[child] as number));
        } else if (child === member) {
          cyclic = true;
        }
      }
    }
    const depth = cyclic ? members.length - 1 + Math.max(1, below) : below;
    for (const member of members) result[member] = depth;
  });
  return result;
}

/** Orders coherent dependency concepts depth-first while keeping test files contiguous. */
function clusterConceptUnits(units: AnalyzedUnit[]) {
  const fileContexts = units
    .filter(({ kind }) => kind === "file")
    .sort(
      (left, right) =>
        left.path.localeCompare(right.path) ||
        left.stableKey.localeCompare(right.stableKey),
    );
  const reviewableUnits = units.filter(({ kind }) => kind !== "file");
  const testPaths = new Set(
    reviewableUnits
      .filter(({ kind }) => kind === "test" || kind === "test_hook")
      .map(({ path }) => path),
  );
  const grouped = new Map<string, AnalyzedUnit[]>();
  for (const unit of reviewableUnits) {
    const groupKey = testPaths.has(unit.path)
      ? `test-file:${unit.path}`
      : `unit:${unit.stableKey}`;
    appendToIndex(grouped, groupKey, unit);
  }
  const clusters = [...grouped.entries()].map(([id, members]) => {
    return {
      id,
      members,
      dependencies: new Set<string>(),
      ownPriority: minimumOf(
        members.map((unit) => reviewFoundationPriority(unit).rank),
      ),
      depth: maximumOf(
        members.map(({ depth }) => depth),
        0,
      ),
      complexity: minimumOf(members.map(({ complexity }) => complexity)),
      path: members[0]?.path ?? "",
      startLine: minimumOf(members.map(({ startLine }) => startLine)),
      testFile: members.length > 1 && testPaths.has(members[0]?.path ?? ""),
    };
  });
  const clusterByUnit = new Map(
    clusters.flatMap((cluster) =>
      cluster.members.map((unit) => [unit.stableKey, cluster.id] as const),
    ),
  );
  const clusterById = new Map(clusters.map((cluster) => [cluster.id, cluster]));
  for (const cluster of clusters) {
    for (const dependency of cluster.members.flatMap(
      (unit) => unit.dependencies,
    )) {
      const dependencyCluster = clusterByUnit.get(dependency);
      if (dependencyCluster && dependencyCluster !== cluster.id) {
        cluster.dependencies.add(dependencyCluster);
      }
    }
  }
  const dependents = new Map<string, Set<string>>();
  for (const cluster of clusters) {
    for (const dependency of cluster.dependencies) {
      const current = dependents.get(dependency) ?? new Set<string>();
      current.add(cluster.id);
      dependents.set(dependency, current);
    }
  }
  const priorityMemo = new Map<string, number>();
  /** Lists the clusters one cluster depends on, in insertion order. */
  const dependencyClusters = (cluster: (typeof clusters)[number]) =>
    [...cluster.dependencies]
      .map((dependency) => clusterById.get(dependency))
      .filter((dependency): dependency is (typeof clusters)[number] =>
        Boolean(dependency),
      );

  /** Returns the strongest foundation priority reachable within a concept branch. */
  const branchPriority = (cluster: (typeof clusters)[number]) =>
    foldReachable(cluster, {
      key: ({ id }) => id,
      children: dependencyClusters,
      initial: ({ ownPriority }) => ownPriority,
      combine: Math.min,
      revisited: ({ ownPriority }) => ownPriority,
      memo: priorityMemo,
    });
  /** Orders clusters by their earliest transitive review foundation. */
  const compareFoundationPriority = (
    left: (typeof clusters)[number],
    right: (typeof clusters)[number],
  ) =>
    branchPriority(left) - branchPriority(right) ||
    left.ownPriority - right.ownPriority;
  /** Applies deterministic dependency, complexity, and source-order ranking. */
  const compareClusters = (
    left: (typeof clusters)[number],
    right: (typeof clusters)[number],
  ) =>
    compareFoundationPriority(left, right) ||
    left.complexity - right.complexity ||
    left.path.localeCompare(right.path) ||
    left.startLine - right.startLine ||
    left.id.localeCompare(right.id);
  const orderedClusters: typeof clusters = [];
  // Each concept branch is emitted after its prerequisites.
  const prerequisitesFirst = {
    key: ({ id }: (typeof clusters)[number]) => id,
    dependencies: (cluster: (typeof clusters)[number]) =>
      dependencyClusters(cluster).sort(
        (left, right) =>
          compareFoundationPriority(left, right) ||
          left.depth - right.depth ||
          compareClusters(left, right),
      ),
    emitted: new Set<string>(),
    emit: (cluster: (typeof clusters)[number]) => {
      orderedClusters.push(cluster);
    },
  };

  visitDependenciesFirst(
    clusters
      .filter((cluster) => (dependents.get(cluster.id)?.size ?? 0) === 0)
      .sort(compareClusters),
    prerequisitesFirst,
  );
  visitDependenciesFirst(clusters.sort(compareClusters), prerequisitesFirst);

  const orderedReviewable = orderedClusters.flatMap((cluster) => {
    if (!cluster.testFile) return cluster.members;
    return cluster.members.sort((left, right) => {
      const leftRank =
        left.kind === "file"
          ? 2
          : left.kind === "module" &&
              ["Test setup", "Test module setup"].includes(left.name)
            ? 0
            : 1;
      const rightRank =
        right.kind === "file"
          ? 2
          : right.kind === "module" &&
              ["Test setup", "Test module setup"].includes(right.name)
            ? 0
            : 1;
      return (
        leftRank - rightRank ||
        left.startLine - right.startLine ||
        left.endLine - right.endLine ||
        left.stableKey.localeCompare(right.stableKey)
      );
    });
  });
  return [...orderedReviewable, ...fileContexts];
}

/** Builds import maps from living project files already in the analysis set. */
function importMapsFromAnalyzedFiles(files: SourceFile[]) {
  return importMapsFromProjectFiles(
    files.flatMap((file) => {
      if (file.changeType === "deleted") return [];
      const name = basename(file.path);
      return PROJECT_IMPORT_CONFIG_NAMES.has(name)
        ? [{ path: file.path, content: file.content }]
        : [];
    }),
  );
}

/**
 * How deep a file's syntax may nest before it is no longer split into
 * declarations.
 *
 * Handwritten code stays within a few dozen levels. Generated code — a
 * concatenation of thousands of terms, a fluent chain of thousands of calls,
 * an `else if` ladder per enum member — nests one level per term, and the
 * declaration extractor's cost grows with the cube of that depth.
 */
export const MAXIMUM_DECLARATION_SYNTAX_DEPTH = 500;

/** Reports whether either side of a file nests too deeply to split. */
function nestsTooDeeply(file: SourceFile, language: SupportedLanguage) {
  if (language === "text") return false;
  return [file.content, file.previousContent].some(
    (source) =>
      source !== undefined &&
      syntaxNestsDeeperThan(language, source, MAXIMUM_DECLARATION_SYNTAX_DEPTH),
  );
}

/** Reports whether an error is the engine refusing to grow the call stack. */
function isCallStackExhaustion(error: unknown) {
  return (
    error instanceof RangeError && /maximum call stack/i.test(error.message)
  );
}

/**
 * The size from which a file made mostly of very long lines is taken to be a
 * minified bundle, and the line length that counts as very long.
 *
 * Minifiers write a whole module, or a whole library, on a line or a few;
 * handwritten and formatted generated code stays below a few hundred
 * characters a line apart from the odd embedded literal. A bundle split into
 * declarations yields cards titled with one-letter names, while parsing it
 * costs seconds and gigabytes per few megabytes, every time the tree is read.
 */
export const MINIFIED_FILE_MIN_LENGTH = 256 * 1024;
export const MINIFIED_LINE_LENGTH = 1_000;

/** Reports whether at least half of a large source sits on very long lines. */
function isMinifiedSource(source: string) {
  if (source.length < MINIFIED_FILE_MIN_LENGTH) return false;
  let longLineCharacters = 0;
  for (let start = 0; start <= source.length; ) {
    const newline = source.indexOf("\n", start);
    const end = newline === -1 ? source.length : newline;
    if (end - start > MINIFIED_LINE_LENGTH) longLineCharacters += end - start;
    start = end + 1;
  }
  return longLineCharacters * 2 >= source.length;
}

/** Reports whether either side of a file is a minified bundle. */
function isMinified(file: SourceFile) {
  return [file.content, file.previousContent].some(
    (source) => source !== undefined && isMinifiedSource(source),
  );
}

/** Explains why a file is reviewed whole instead of declaration by declaration. */
function warnReviewedWhole(file: SourceFile, reason: string) {
  console.warn(`${file.path} ${reason}; it is reviewed as a whole file`);
}

/**
 * Extracts file-local facts before cross-file dependency resolution.
 *
 * A minified bundle, and a file whose syntax nests too deeply to follow —
 * generated code thousands of levels deep — is reviewed as one whole-file
 * unit, the way a data document is, rather than stalling or failing the
 * revision it belongs to.
 */
export function extractFileAnalysis(file: SourceFile): CountedUnit[] {
  const adapter =
    file.isBinary || file.skipReason ? undefined : languageAdapterForFile(file);
  if (adapter?.reviewsWholeFile) return extractFileUnits(file, true);
  if (adapter && adapter.language !== "text" && isMinified(file)) {
    warnReviewedWhole(file, "is minified");
    return extractFileUnits(file, true, true);
  }
  if (adapter && nestsTooDeeply(file, adapter.language)) {
    warnReviewedWhole(file, "nests too deeply to split into declarations");
    return extractFileUnits(file, true);
  }
  try {
    return extractFileUnits(file, false);
  } catch (error) {
    if (!isCallStackExhaustion(error)) throw error;
    warnReviewedWhole(file, "nests too deeply to split into declarations");
    return extractFileUnits(file, true);
  }
}

/**
 * Extracts one file's review units, either declaration by declaration or
 * whole, and with either a syntactic or a lexical identity.
 */
function extractFileUnits(
  file: SourceFile,
  reviewWhole: boolean,
  lexical = false,
): CountedUnit[] {
  const { adapter, reviewUnits: unscopedReviewUnits } = rawFileReviewUnits(
    file,
    reviewWhole,
    lexical,
  );
  const changeType = file.changeType ?? "modified";
  // Scoping exists to decide which of a file's declarations a revision
  // touched. A file reviewed whole has one, and it answers for every line on
  // both sides, so the only question left is whether the revision touched
  // the file at all — a mode change and some rebases report a file as
  // modified with both sides identical, and scoping is what drops those.
  const scopedReviewUnits = reviewWhole
    ? !file.reviewWholeFile &&
      revisionComparesSides(file) &&
      file.previousContent === file.content
      ? []
      : unscopedReviewUnits
    : file.reviewWholeFile
      ? unscopedReviewUnits
      : prScopedReviewUnits(
          file,
          adapter?.language ?? "text",
          unscopedReviewUnits,
        );
  // Preserve the analyzer's existing high-confidence atomic units. Broader
  // multi-file concepts are built as a separate presentation layer.
  const atomicReviewUnits = clusterRelatedChangeUnits(
    file,
    adapter?.language ?? "text",
    scopedReviewUnits,
  );
  const reviewUnitsForPr = assignChangedLineCounts(file, atomicReviewUnits);
  const fileContextSource =
    file.isBinary || file.skipReason
      ? wholeFileDeclaration(file).source
      : file.content;
  const fileContext: CountedUnit = {
    stableKey: stableReviewKey(file.path, "file", "<file-context>"),
    path: file.path,
    language: adapter?.language ?? "text",
    kind: "file",
    name: basename(file.path),
    signature: `Module ${file.path}`,
    startLine: 1,
    endLine: Math.max(1, sourceLineCount(file.content)),
    source: fileContextSource,
    previousSource: file.isBinary ? undefined : file.previousContent,
    previousStartLine:
      file.isBinary || file.previousContent === undefined ? undefined : 1,
    previousEndLine:
      file.isBinary || file.previousContent === undefined
        ? undefined
        : Math.max(1, sourceLineCount(file.previousContent)),
    contentHash: sha256(file.binaryHash ?? fileContextSource),
    semanticHash: sha256(
      `${changeType}:${
        file.isBinary
          ? (file.binaryHash ?? file.path)
          : semanticSource(
              file.content,
              lexical ? "text" : (adapter?.language ?? "text"),
            )
      }`,
    ),
    changeType,
    complexity:
      1 + reviewUnitsForPr.reduce((total, unit) => total + unit.complexity, 0),
    changedLineCount: 0,
    dependencies: reviewUnitsForPr.map((unit) => unit.stableKey),
  };
  return [...reviewUnitsForPr, fileContext];
}

/**
 * Extracts unresolved import references alongside cached file-local
 * declarations.
 *
 * A file's imports only resolve the dependencies of its own declarations, so
 * a minified bundle, reviewed whole without any, has none worth parsing for.
 */
export function extractFileImports(file: SourceFile) {
  const language = languageAdapterForFile(file)?.language ?? "text";
  return file.isBinary ||
    file.skipReason ||
    language === "text" ||
    isMinified(file)
    ? []
    : parseImportReferences(file.content, language);
}

/** Resolves extracted file facts against the complete revision and orders review units. */
export function analyzeFiles(
  files: SourceFile[],
  importMaps?: ImportPathContext,
  cachedUnits?: ReadonlyMap<string, ReturnType<typeof extractFileAnalysis>>,
  cachedImports?: ReadonlyMap<string, ReturnType<typeof extractFileImports>>,
): AnalysisResult {
  const rawUnits = files.flatMap(
    (file) => cachedUnits?.get(file.path) ?? extractFileAnalysis(file),
  );
  const byShortKey = new Map<string, string[]>();
  const stableKeys = new Set(rawUnits.map((unit) => unit.stableKey));
  const byName = new Map<string, string[]>();
  for (const unit of rawUnits) {
    const shortKey = `${unit.path}:${unit.name}`;
    appendToIndex(byShortKey, shortKey, unit.stableKey);
    appendToIndex(byName, unit.name, unit.stableKey);
  }
  const importAliases = buildImportAliases(
    files,
    rawUnits,
    mergeImportPathContexts(importMapsFromAnalyzedFiles(files), importMaps),
    cachedImports,
  );
  const dependencies = new Map(
    rawUnits.map((unit) => [
      unit.stableKey,
      [
        ...new Set(
          unit.dependencies
            .map((key) => {
              if (stableKeys.has(key)) return key;
              const name = key.slice(key.lastIndexOf(":") + 1);
              const importedMatches =
                importAliases.get(unit.path)?.get(name) ?? [];
              if (importedMatches.length === 1) return importedMatches[0];
              const localMatches = byShortKey.get(key) ?? [];
              if (localMatches.length === 1) return localMatches[0];
              const globalMatches = byName.get(name) ?? [];
              return globalMatches.length === 1 ? globalMatches[0] : undefined;
            })
            .filter((value): value is string => Boolean(value)),
        ),
      ],
    ]),
  );
  const depths = calculateRevisionDepths(dependencies);
  const withDepth = rawUnits.map((unit) => ({
    ...unit,
    dependencies: dependencies.get(unit.stableKey) ?? [],
    depth: depths.get(unit.stableKey) ?? 0,
    reviewOrder: 0,
  }));
  const sorted = clusterConceptUnits(withDepth).map(
    (unit, reviewOrder): AnalyzedUnit => ({ ...unit, reviewOrder }),
  );
  return {
    units: sorted,
    unsupportedFiles: files
      .filter((file) => Boolean(file.skipReason))
      .map(({ path }) => path),
  };
}

/** Builds import aliases used to connect references across source files. */
function buildImportAliases(
  files: SourceFile[],
  units: Array<Pick<AnalyzedUnit, "stableKey" | "path" | "name" | "kind">>,
  importMaps?: ImportPathContext,
  cachedImports?: ReadonlyMap<string, ReturnType<typeof extractFileImports>>,
) {
  const paths = new Set(files.map(({ path }) => path));
  const unitsByPathAndName = new Map<string, string[]>();
  for (const unit of units) {
    const key = `${unit.path}:${unit.name}`;
    appendToIndex(unitsByPathAndName, key, unit.stableKey);
  }
  const result = new Map<string, Map<string, string[]>>();
  for (const file of files) {
    const aliases = new Map<string, string[]>();
    const language = languageAdapterForFile(file)?.language ?? "text";
    if (language === "text") {
      result.set(file.path, aliases);
      continue;
    }
    for (const item of cachedImports?.get(file.path) ??
      extractFileImports(file)) {
      const targetPath = resolveImportPath(
        file.path,
        item.specifier,
        paths,
        language,
        importMaps,
      );
      if (item.kind === "named") {
        const matches = targetPath
          ? (unitsByPathAndName.get(`${targetPath}:${item.imported}`) ?? [])
          : [];
        if (matches.length > 0) {
          aliases.set(item.local, matches);
          continue;
        }
        if (language !== "python") continue;
        const submodulePath = resolvePythonImportedSubmodulePath(
          file.path,
          item.specifier,
          item.imported,
          paths,
        );
        if (!submodulePath) continue;
        for (const unit of units.filter(
          ({ path, kind }) =>
            path === submodulePath && kind !== "file" && kind !== "module",
        )) {
          aliases.set(`${item.local}.${unit.name}`, [unit.stableKey]);
        }
        continue;
      }
      if (!targetPath || item.local === "*") continue;
      for (const unit of units.filter(
        ({ path, kind }) =>
          path === targetPath && kind !== "file" && kind !== "module",
      )) {
        aliases.set(`${item.local}.${unit.name}`, [unit.stableKey]);
      }
    }
    result.set(file.path, aliases);
  }
  return result;
}

/** Carries forward sign-offs whose semantic source has not changed. */
export function reconcileSignOffs(
  previous: AnalyzedUnit[],
  next: AnalyzedUnit[],
) {
  const previousByKey = new Map(previous.map((unit) => [unit.stableKey, unit]));
  return next.map((unit) => {
    const prior = previousByKey.get(unit.stableKey);
    return {
      unit,
      // A sign-off belongs to this semantic unit. Dependency changes are
      // reviewed where they occurred; propagating them through the graph makes
      // identical callers require another sign-off and can fan one edit across
      // most of a review path.
      requiresReview: prior?.semanticHash !== unit.semanticHash,
      previousUnit: prior,
    };
  });
}
