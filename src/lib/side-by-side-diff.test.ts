import { performance } from "node:perf_hooks";
import { describe, expect, it, vi } from "vitest";
import {
  compactSideBySideDiff,
  currentChangedLineIndexes,
  currentHunkLineIndexes,
  diffComparisonLines,
  focusedRowRegions,
  focusedRowSpan,
  lineDiffOperations,
  sideBySideDiff,
  sourceByteOffsetLine,
  sourceEndLine,
  sourceLineCount,
  sourceLines,
  sourceStartLine,
} from "./side-by-side-diff";

describe("sideBySideDiff", () => {
  it("ignores horizontal whitespace while preserving real edits and source indexes", () => {
    const previous = "  const value = 1;\r\n\treturn value;\n";
    const current = "    const value = 2;\n  return  value;  \n";
    expect(sideBySideDiff(previous, current, true)).toEqual([
      { kind: "modified", previousIndex: 0, currentIndex: 0 },
      { kind: "unchanged", previousIndex: 1, currentIndex: 1 },
    ]);
    expect(sideBySideDiff(previous, current)[1]?.kind).toBe("modified");
  });

  it("keeps inserted lines and blank-line changes when ignoring whitespace", () => {
    expect(sideBySideDiff("  start\n  end", "start\nnew\n\nend", true)).toEqual(
      [
        { kind: "unchanged", previousIndex: 0, currentIndex: 0 },
        { kind: "added", previousIndex: undefined, currentIndex: 1 },
        { kind: "added", previousIndex: undefined, currentIndex: 2 },
        { kind: "unchanged", previousIndex: 1, currentIndex: 3 },
      ],
    );
  });

  it("caches whitespace-sensitive and filtered browser diffs separately", () => {
    vi.stubGlobal("window", {});
    try {
      const previous = "  return value;";
      const current = "    return value;";
      const exact = sideBySideDiff(previous, current);
      const filtered = sideBySideDiff(previous, current, true);
      expect(exact[0]?.kind).toBe("modified");
      expect(filtered[0]?.kind).toBe("unchanged");
      expect(sideBySideDiff(previous, current)).toBe(exact);
      expect(sideBySideDiff(previous, current, true)).toBe(filtered);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("aligns replacements and preserves surrounding lines", () => {
    expect(sideBySideDiff("one\nold\nthree", "one\nnew\nextra\nthree")).toEqual(
      [
        { kind: "unchanged", previousIndex: 0, currentIndex: 0 },
        { kind: "modified", previousIndex: 1, currentIndex: 1 },
        { kind: "added", previousIndex: undefined, currentIndex: 2 },
        { kind: "unchanged", previousIndex: 2, currentIndex: 3 },
      ],
    );
  });

  it("reuses the rows already aligned for the same pair in a browser", () => {
    const previous = "one\nold\nthree";
    const current = "one\nnew\nextra\nthree";
    vi.stubGlobal("window", {});

    try {
      expect(sideBySideDiff(previous, current)).toBe(
        sideBySideDiff(previous, current),
      );
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("drops the oldest pair once the browser cache is full", () => {
    /** Builds the sources of the nth pair in a run of distinct pairs. */
    const pair = (index: number) =>
      [`alpha ${index}\nold ${index}`, `alpha ${index}\nnew ${index}`] as const;
    vi.stubGlobal("window", {});

    try {
      const first = sideBySideDiff(...pair(0));
      for (let index = 1; index < 8; index += 1) {
        sideBySideDiff(...pair(index));
      }
      const last = sideBySideDiff(...pair(8));
      const refreshed = sideBySideDiff(...pair(0));

      expect(sideBySideDiff(...pair(8))).toBe(last);
      expect(refreshed).not.toBe(first);
      expect(refreshed).toEqual(first);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("holds on to no source it aligned on the server", () => {
    const previous = "one\nold\nthree";
    const current = "one\nnew\nextra\nthree";

    expect(sideBySideDiff(previous, current)).not.toBe(
      sideBySideDiff(previous, current),
    );
  });

  it("keeps pairs apart when a source carries a null byte", () => {
    expect(sideBySideDiff("one\u0000two\nextra", "three")).not.toEqual(
      sideBySideDiff("one", "two\nextra\u0000three"),
    );
  });

  it("never shows the empty element a trailing newline leaves as a line", () => {
    expect(sideBySideDiff("", "added\n")).toEqual([
      { kind: "added", previousIndex: undefined, currentIndex: 0 },
    ]);
    expect(sideBySideDiff("same\nold\n", "same\nnew\n")).toEqual([
      { kind: "unchanged", previousIndex: 0, currentIndex: 0 },
      { kind: "modified", previousIndex: 1, currentIndex: 1 },
    ]);
  });

  it("reports a final line that gained its newline as changed, like git", () => {
    expect(sideBySideDiff("first\nlast", "first\nlast\n")).toEqual([
      { kind: "unchanged", previousIndex: 0, currentIndex: 0 },
      { kind: "modified", previousIndex: 1, currentIndex: 1 },
    ]);
  });

  it("represents complete deletion without inventing current lines", () => {
    expect(sideBySideDiff("removed", "")).toEqual([
      { kind: "deleted", previousIndex: 0, currentIndex: undefined },
    ]);
  });

  it("aligns anchors nested as deep as the file is long", {
    timeout: 30_000,
  }, () => {
    // Every line repeats once, one position later, on the current side. Each
    // region then holds exactly one unique line, at its end, so every anchor
    // opens a region one line shorter than the one before.
    const count = 6_000;
    const previous = Array.from({ length: count }, (_, index) => `l${index}`);
    const current = ["l0"];
    for (let index = 1; index < count; index += 1) {
      current.push(`l${index}`, `l${index - 1}`);
    }

    const operations = lineDiffOperations(previous, current);

    const previousIndexes = operations.flatMap(({ previousIndex }) =>
      previousIndex === undefined ? [] : [previousIndex],
    );
    const currentIndexes = operations.flatMap(({ currentIndex }) =>
      currentIndex === undefined ? [] : [currentIndex],
    );
    expect(previousIndexes).toEqual(previous.map((_, index) => index));
    expect(currentIndexes).toEqual(current.map((_, index) => index));
    expect(
      operations.every(
        ({ side, previousIndex, currentIndex }) =>
          side !== "both" ||
          previous[previousIndex ?? -1] === current[currentIndex ?? -1],
      ),
    ).toBe(true);
    expect(operations.filter(({ side }) => side === "both")).toHaveLength(
      count,
    );
  });

  it("aligns 30,000 lines nested a level per line in near-linear time", {
    timeout: 10_000,
  }, () => {
    // The shape above at a size where counting every nested region afresh
    // takes minutes: each region is one line shorter than the one before.
    const count = 30_000;
    const previous = Array.from({ length: count }, (_, index) => `l${index}`);
    const current = ["l0"];
    for (let index = 1; index < count; index += 1) {
      current.push(`l${index}`, `l${index - 1}`);
    }

    const startedAt = performance.now();
    const operations = lineDiffOperations(previous, current);

    expect(performance.now() - startedAt).toBeLessThan(2_000);
    expect(operations.filter(({ side }) => side === "both")).toHaveLength(
      count,
    );
    expect(operations).toHaveLength(current.length);
  });

  it("uses unique anchors around repeated documentation markers", () => {
    const previous = [
      "/**",
      " * Existing declaration.",
      " */",
      "export const existing = true;",
    ].join("\n");
    const current = [
      "/**",
      " * Inserted declaration.",
      " */",
      "export const inserted = true;",
      "",
      "/**",
      " * Existing declaration.",
      " */",
      "export const existing = true;",
    ].join("\n");
    const rows = sideBySideDiff(previous, current);

    expect(rows.filter(({ kind }) => kind === "added")).toHaveLength(5);
    expect(rows.filter(({ kind }) => kind === "unchanged")).toHaveLength(4);
    expect(
      rows.some(({ kind }) => kind === "modified" || kind === "deleted"),
    ).toBe(false);
    expect(rows.at(-1)).toEqual({
      kind: "unchanged",
      previousIndex: 3,
      currentIndex: 8,
    });
  });

  it("does not consume a repeated doc opener before an inserted declaration", () => {
    const existing = [
      "/**",
      " * Checks if the given item is in the given array.",
      " */",
      "export const isInArray = () => true;",
    ];
    const inserted = [
      "/**",
      " * Splits an array into bounded batches.",
      " */",
      "export const chunkArray = () => [];",
      "",
    ];
    const rows = sideBySideDiff(
      ["export const before = true;", "", ...existing].join("\n"),
      ["export const before = true;", "", ...inserted, ...existing].join("\n"),
    );

    expect(rows.filter(({ kind }) => kind === "added")).toHaveLength(
      inserted.length,
    );
    expect(
      rows.some(
        ({ kind, currentIndex }) =>
          kind !== "unchanged" && currentIndex === inserted.length + 2,
      ),
    ).toBe(false);
    expect(
      rows.some(({ kind }) => kind === "modified" || kind === "deleted"),
    ).toBe(false);
  });

  it("keeps a declaration docstring unchanged when another documented declaration is inserted before it", () => {
    const previous = [
      "/**",
      " * Selects a random item.",
      " */",
      "export const getRandomElement = () => {",
      "  if (Math.random()) {",
      "    return undefined;",
      "  }",
      "};",
      "",
      "/**",
      " * Checks if the given item is in the given array.",
      " */",
      "export const isInArray = () => {",
      "  return true;",
      "};",
      "",
      "/**",
      " * Gets the most common element.",
      " */",
      "export const getMostCommonElement = () => undefined;",
    ];
    const insertion = [
      "/**",
      " * Splits an array into bounded batches without mutating the input.",
      " */",
      "export const chunkArray = () => {",
      "  const result = [];",
      "  return result;",
      "};",
      "",
    ];
    const current = [
      ...previous.slice(0, 9),
      ...insertion,
      ...previous.slice(9),
    ];
    const rows = sideBySideDiff(previous.join("\n"), current.join("\n"));

    expect(rows.filter(({ kind }) => kind === "added")).toHaveLength(
      insertion.length,
    );
    expect(
      rows.some(({ kind }) => kind === "modified" || kind === "deleted"),
    ).toBe(false);
    expect(
      rows.filter(
        ({ kind, currentIndex }) =>
          kind !== "unchanged" && currentIndex === insertion.length + 9,
      ),
    ).toHaveLength(0);
  });

  it.each([
    [
      "TypeScript",
      "export const before = 1;",
      ["export const inserted = <T>(value: T) => value;"],
      "export const after = 2;",
    ],
    [
      "JavaScript",
      "export const before = 1;",
      ["export const inserted = (value) => value;"],
      "export const after = 2;",
    ],
    [
      "Python",
      "before = 1",
      ["def inserted(value):", "    return value"],
      "after = 2",
    ],
    [
      "Java",
      "static int before = 1;",
      ["static int inserted(int value) {", "  return value;", "}"],
      "static int after = 2;",
    ],
    [
      "C#",
      "static int Before = 1;",
      ["static int Inserted(int value) {", "  return value;", "}"],
      "static int After = 2;",
    ],
    [
      "C++",
      "constexpr int before = 1;",
      ["int inserted(int value) {", "  return value;", "}"],
      "constexpr int after = 2;",
    ],
    [
      "PHP",
      "$before = 1;",
      ["function inserted($value) {", "  return $value;", "}"],
      "$after = 2;",
    ],
    [
      "Shell",
      "before=1",
      ["inserted() {", "  printf '%s\\n' \"$1\"", "}"],
      "after=2",
    ],
    [
      "C",
      "static const int before = 1;",
      ["int inserted(int value) {", "  return value;", "}"],
      "static const int after = 2;",
    ],
    [
      "Ruby",
      "BEFORE = 1",
      ["def inserted(value)", "  value", "end"],
      "AFTER = 2",
    ],
    [
      "HCL",
      'before = "one"',
      ["locals {", '  inserted = "value"', "}"],
      'after = "two"',
    ],
    [
      "Rust",
      "const BEFORE: i32 = 1;",
      ["fn inserted(value: i32) -> i32 {", "  value", "}"],
      "const AFTER: i32 = 2;",
    ],
    [
      "Lua",
      "local before = 1",
      ["local function inserted(value)", "  return value", "end"],
      "local after = 2",
    ],
    [
      "Go",
      "const before = 1",
      ["func inserted(value int) int {", "  return value", "}"],
      "const after = 2",
    ],
    [
      "Makefile",
      "BEFORE := 1",
      ["inserted:", "\t@echo inserted"],
      "AFTER := 2",
    ],
    [
      "Kotlin",
      "const val BEFORE = 1",
      ["fun inserted(value: Int): Int {", "  return value", "}"],
      "const val AFTER = 2",
    ],
  ])(
    "aligns a %s insertion without modifying its unchanged neighbors",
    (_language, before, inserted, after) => {
      const rows = sideBySideDiff(
        [before, after].join("\n"),
        [before, ...inserted, after].join("\n"),
      );

      expect(rows.filter(({ kind }) => kind === "added")).toHaveLength(
        inserted.length,
      );
      expect(rows.filter(({ kind }) => kind === "unchanged")).toHaveLength(2);
      expect(
        rows.some(({ kind }) => kind === "modified" || kind === "deleted"),
      ).toBe(false);
    },
  );

  it.each([
    "TypeScript",
    "JavaScript",
    "Python",
    "Java",
    "C#",
    "C++",
    "PHP",
    "Shell",
    "C",
    "Ruby",
    "HCL",
    "Rust",
    "Lua",
    "Go",
    "Makefile",
    "Kotlin",
  ])("focuses a large %s unit on its changed hunk", (language) => {
    const before = Array.from(
      { length: 12 },
      (_, index) => `${language} unchanged before ${index}`,
    );
    const after = Array.from(
      { length: 12 },
      (_, index) => `${language} unchanged after ${index}`,
    );
    const rows = sideBySideDiff(
      [...before, `${language} old behavior`, ...after].join("\n"),
      [...before, `${language} new behavior`, ...after].join("\n"),
    );
    const compact = compactSideBySideDiff(rows);

    expect(compact.filter(({ kind }) => kind === "collapsed")).toEqual([
      { kind: "collapsed", rowStart: 0, rowEnd: 9, count: 9 },
      { kind: "collapsed", rowStart: 16, rowEnd: 25, count: 9 },
    ]);
    expect(
      compact.some(
        (item) => item.kind === "row" && item.row.kind === "modified",
      ),
    ).toBe(true);
  });

  it("keeps the selected review range visible when another hunk drives compaction", () => {
    const rows = sideBySideDiff(
      [
        "one",
        "old",
        ...Array.from({ length: 20 }, (_, index) => `line ${index}`),
      ].join("\n"),
      [
        "one",
        "new",
        ...Array.from({ length: 20 }, (_, index) => `line ${index}`),
      ].join("\n"),
    );
    const compact = compactSideBySideDiff(rows, 3, { start: 16, end: 18 });

    expect(
      compact.some(
        (item) =>
          item.kind === "collapsed" && item.rowStart <= 16 && item.rowEnd >= 18,
      ),
    ).toBe(false);
    expect(
      compact.filter(
        (item) =>
          item.kind === "row" && item.rowIndex >= 16 && item.rowIndex < 18,
      ),
    ).toHaveLength(2);
  });

  it("never collapses paged surrounding context outside the unit window", () => {
    const before = Array.from({ length: 10 }, (_, index) => `before ${index}`);
    const after = Array.from({ length: 10 }, (_, index) => `after ${index}`);
    const rows = sideBySideDiff(
      [...before, "old", ...after].join("\n"),
      [...before, "new", ...after].join("\n"),
    );
    const compact = compactSideBySideDiff(rows, 3, {
      collapseWithin: { start: 10, end: 11 },
      pinRangeEnds: 1,
    });

    expect(
      compact.filter(
        (item) =>
          item.kind === "collapsed" &&
          (item.rowEnd <= 10 || item.rowStart >= 11),
      ),
    ).toHaveLength(0);
    expect(
      compact.filter((item) => item.kind === "row" && item.rowIndex < 10),
    ).toHaveLength(10);
    expect(
      compact.filter((item) => item.kind === "row" && item.rowIndex >= 11),
    ).toHaveLength(10);
  });
});

describe("sourceLines", () => {
  it("counts the lines a reader sees, not the newline after the last", () => {
    expect(sourceLines("")).toEqual([]);
    expect(sourceLines("one\ntwo\n")).toEqual(["one", "two"]);
    expect(sourceLines("one\ntwo")).toEqual(["one", "two"]);
    expect(sourceLines("one\n\n")).toEqual(["one", ""]);
    expect(sourceLineCount("one\ntwo\n")).toBe(2);
  });

  it("keeps compared lines apart only where the final newline differs", () => {
    expect(diffComparisonLines("a\nb\n", "a\nc\n")).toEqual({
      previous: ["a", "b"],
      current: ["a", "c"],
    });
    const { previous, current } = diffComparisonLines("a\nb", "a\nb\n");
    expect(previous[1]).not.toBe(current[1]);
    expect(diffComparisonLines("", "a").current).toEqual(["a"]);
  });
});

describe("sourceStartLine", () => {
  it("derives base line numbers from the retained base file", () => {
    expect(sourceStartLine("first\nsecond\nunit\nlast", "unit", 99)).toBe(3);
  });

  it("uses the exact UTF-8 byte offset when source text repeats", () => {
    const source = "å unit\nmiddle\nå unit\nlast";
    const second = new TextEncoder().encode("å unit\nmiddle\n").byteLength;
    expect(sourceByteOffsetLine(source, second, 99)).toBe(3);
  });
});

describe("currentChangedLineIndexes", () => {
  it("returns only added and modified pull-request lines", () => {
    expect([
      ...currentChangedLineIndexes("one\nold\nthree", "one\nnew\nextra\nthree"),
    ]).toEqual([1, 2]);
  });
});

describe("sourceEndLine", () => {
  it("does not count a terminating newline as another line", () => {
    // A unit of three lines ending in a newline occupies 10-12, never 10-13:
    // claiming line 13 would reach past the unit into whatever follows it.
    expect(
      sourceEndLine("const a = 1;\nconst b = 2;\nconst c = 3;\n", 10),
    ).toBe(12);
    expect(sourceEndLine("const a = 1;\nconst b = 2;\nconst c = 3;", 10)).toBe(
      12,
    );
  });

  it("keeps a single line on its own start line", () => {
    expect(sourceEndLine("const a = 1;", 7)).toBe(7);
    expect(sourceEndLine("", 7)).toBe(7);
  });
});

describe("focusedRowSpan", () => {
  /** Builds diff rows from a compact "prev/curr" description, "-" for absent. */
  function rowsFrom(pairs: Array<[number | null, number | null]>) {
    return pairs.map(([previous, current]) => ({
      kind:
        previous === null
          ? ("added" as const)
          : current === null
            ? ("deleted" as const)
            : ("unchanged" as const),
      previousIndex: previous === null ? undefined : previous - 1,
      currentIndex: current === null ? undefined : current - 1,
    }));
  }

  /** Computes the span for one declaration range on each side. */
  const span = (
    rows: ReturnType<typeof rowsFrom>,
    previous: { startLine: number; endLine: number },
    current: { startLine: number; endLine: number },
    multiRange = false,
  ) =>
    focusedRowSpan({
      rows,
      previousStartLine: 1,
      currentStartLine: 1,
      previousRanges: [previous],
      currentRanges: [current],
      multiRange,
    });

  it("ends at the declaration when its closer is paired far below", () => {
    // The declaration is base 1-3 / head 1-3. Lines 4-6 are a second
    // declaration inserted whole. The diff paired the first declaration's
    // closing base line 3 with head line 6 — the second declaration's
    // identical closer — leaving head 4 and 5 as insertions in between.
    const rows = rowsFrom([
      [1, 1],
      [2, 2],
      [null, 3],
      [null, 4],
      [null, 5],
      [3, 6],
      [4, 7],
    ]);
    expect(
      span(rows, { startLine: 1, endLine: 3 }, { startLine: 1, endLine: 3 }),
    ).toEqual({ start: 0, end: 3 });
  });

  it("starts past a base line whose text now sits outside the declaration", () => {
    // The declaration is base 1-4 / head 6-9, and base 1 is its documentation.
    // A copy of that documentation was left behind above a block inserted at
    // head 2-5, so the diff pairs base 1 with head 1. Reaching back for it
    // would open the card five lines above the declaration and draw the whole
    // inserted block in as its leading context.
    const rows = rowsFrom([
      [1, 1],
      [null, 2],
      [null, 3],
      [null, 4],
      [null, 5],
      [null, 6],
      [2, 7],
      [3, 8],
      [4, 9],
    ]);
    expect(
      span(rows, { startLine: 1, endLine: 4 }, { startLine: 6, endLine: 9 }),
    ).toEqual({ start: 5, end: 9 });
  });

  it("groups a multi-range declaration into the regions it occupies", () => {
    // Base 1-2 / head 1-2 are the imports the declaration needs; base 6-7 /
    // head 6-7 are its body. Rows 2-4 hold another declaration entirely.
    const rows = rowsFrom([
      [1, 1],
      [2, 2],
      [3, 3],
      [4, 4],
      [5, 5],
      [6, 6],
      [7, 7],
    ]);

    expect(
      focusedRowRegions({
        rows,
        previousStartLine: 1,
        currentStartLine: 1,
        previousRanges: [
          { startLine: 1, endLine: 2 },
          { startLine: 6, endLine: 7 },
        ],
        currentRanges: [
          { startLine: 1, endLine: 2 },
          { startLine: 6, endLine: 7 },
        ],
      }),
    ).toEqual([
      { start: 0, end: 2 },
      { start: 5, end: 7 },
    ]);
  });

  it("keeps a deletion inside the declaration from ending it early", () => {
    // Row 2 is a removed line: it carries no head line, so it cannot show the
    // declaration has been left, and rows 3-4 still belong to it.
    const rows = rowsFrom([
      [1, 1],
      [2, null],
      [3, 2],
      [4, 3],
      [5, 4],
    ]);
    expect(
      span(rows, { startLine: 1, endLine: 4 }, { startLine: 1, endLine: 3 }),
    ).toEqual({ start: 0, end: 4 });
  });

  it("keeps an insertion inside the declaration from ending it early", () => {
    const rows = rowsFrom([
      [1, 1],
      [null, 2],
      [2, 3],
      [3, 4],
    ]);
    expect(
      span(rows, { startLine: 1, endLine: 3 }, { startLine: 1, endLine: 4 }),
    ).toEqual({ start: 0, end: 4 });
  });

  it("ends a removed declaration before the block that replaced it", () => {
    // The declaration exists only in the base revision. A block was inserted
    // where it stood, and the diff paired its closing base line with an
    // identical line below that insertion. Nothing the inserted rows carry can
    // be compared against a head range, since the declaration has none — but
    // they are plainly not part of a declaration that was removed.
    const rows: Array<{
      kind: "unchanged" | "added" | "deleted";
      previousIndex?: number;
      currentIndex?: number;
    }> = [];
    for (let base = 3; base <= 17; base += 1) {
      rows.push({ kind: "deleted", previousIndex: base - 1 });
    }
    for (let head = 1; head <= 12; head += 1) {
      rows.push({ kind: "added", currentIndex: head - 1 });
    }
    rows.push({ kind: "unchanged", previousIndex: 17, currentIndex: 12 });
    rows.push({ kind: "unchanged", previousIndex: 18, currentIndex: 13 });

    expect(
      focusedRowSpan({
        rows,
        previousStartLine: 1,
        currentStartLine: 1,
        previousRanges: [{ startLine: 3, endLine: 18 }],
        currentRanges: [],
        multiRange: false,
      }),
    ).toEqual({ start: 0, end: 15 });
  });

  it("ends an added declaration before the block it replaced", () => {
    const rows: Array<{
      kind: "unchanged" | "added" | "deleted";
      previousIndex?: number;
      currentIndex?: number;
    }> = [];
    for (let head = 3; head <= 17; head += 1) {
      rows.push({ kind: "added", currentIndex: head - 1 });
    }
    for (let base = 1; base <= 12; base += 1) {
      rows.push({ kind: "deleted", previousIndex: base - 1 });
    }
    rows.push({ kind: "unchanged", previousIndex: 12, currentIndex: 17 });

    expect(
      focusedRowSpan({
        rows,
        previousStartLine: 1,
        currentStartLine: 1,
        previousRanges: [],
        currentRanges: [{ startLine: 3, endLine: 18 }],
        multiRange: false,
      }),
    ).toEqual({ start: 0, end: 15 });
  });

  it("lets a declaration of several ranges skip the rows between them", () => {
    const rows = rowsFrom([
      [1, 1],
      [2, 2],
      [3, 3],
      [4, 4],
    ]);
    expect(
      span(
        rows,
        { startLine: 1, endLine: 4 },
        { startLine: 1, endLine: 4 },
        true,
      ).end,
    ).toBe(4);
  });
});

describe("compactSideBySideDiff with a multi-range declaration", () => {
  /** Builds rows where only the given zero-based indexes changed. */
  function rowsWithChangesAt(total: number, changed: readonly number[]) {
    return Array.from({ length: total }, (_, index) => ({
      kind: changed.includes(index)
        ? ("modified" as const)
        : ("unchanged" as const),
      previousIndex: index,
      currentIndex: index,
    }));
  }

  it("collapses a change that belongs to another declaration", () => {
    // The card shows an import at row 0 and the declaration's body at rows
    // 18-19. Row 9 changed too, but it sits in the gap between them, so it is
    // another declaration's work and has its own card elsewhere.
    const rows = rowsWithChangesAt(20, [0, 9, 18]);
    const ownRegions = [
      { start: 0, end: 1 },
      { start: 18, end: 20 },
    ];

    const items = compactSideBySideDiff(rows, 3, { ownRegions });
    const shown = items.flatMap((item) =>
      item.kind === "row" ? [item.rowIndex] : [],
    );

    expect(shown).not.toContain(9);
    expect(shown).toContain(0);
    expect(shown).toContain(18);
  });

  it("still shows every change when the declaration states one region", () => {
    const rows = rowsWithChangesAt(20, [0, 9, 18]);

    const shown = compactSideBySideDiff(rows, 3).flatMap((item) =>
      item.kind === "row" ? [item.rowIndex] : [],
    );

    expect(shown).toEqual(expect.arrayContaining([0, 9, 18]));
  });
});

describe("currentHunkLineIndexes", () => {
  const previous = Array.from(
    { length: 20 },
    (_, index) => `line ${index + 1}`,
  );

  it("holds the changed lines and the three unchanged lines around them", () => {
    const current = [...previous];
    current[9] = "changed";
    expect(
      [...currentHunkLineIndexes(previous.join("\n"), current.join("\n"))].sort(
        (left, right) => left - right,
      ),
    ).toEqual([6, 7, 8, 9, 10, 11, 12]);
  });

  it("shows the lines around a pure deletion", () => {
    const current = previous.filter((_, index) => index !== 9);
    expect(
      [...currentHunkLineIndexes(previous.join("\n"), current.join("\n"))].sort(
        (left, right) => left - right,
      ),
    ).toEqual([6, 7, 8, 9, 10, 11]);
  });

  it("joins two changes whose context touches into one hunk", () => {
    const current = [...previous];
    current[2] = "first";
    current[9] = "second";
    const lines = currentHunkLineIndexes(
      previous.join("\n"),
      current.join("\n"),
    );
    expect(lines.has(5)).toBe(true);
    expect(lines.has(6)).toBe(true);
    expect(lines.has(13)).toBe(false);
  });
});
