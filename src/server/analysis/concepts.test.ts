import { performance } from "node:perf_hooks";
import { describe, expect, it, vi } from "vitest";
import { REPOSITORY_SCALE_TIMEOUT_MS } from "~/test/timeouts";
import {
  clusterReviewConcepts,
  MAX_CONCEPT_CHANGED_LINES,
  MAX_CONCEPT_FILES,
  type ReviewConceptDefinition,
  validateConceptPartition,
} from "./concepts";
import { analyzeFiles, changedLineCount } from "./engine";
import type { AnalyzedUnit } from "./types";

/** Creates a compact atomic unit for deterministic clustering tests. */
function unit(
  stableKey: string,
  overrides: Partial<AnalyzedUnit> = {},
): AnalyzedUnit {
  const [path = "src/service.ts", name = stableKey] = stableKey.split(":");
  return {
    stableKey,
    path,
    language: "typescript",
    kind: "function",
    name,
    startLine: 1,
    endLine: 3,
    source: "export function value() {}",
    contentHash: stableKey,
    semanticHash: stableKey,
    changeType: "modified",
    complexity: 1,
    changedLineCount: 3,
    dependencies: [],
    depth: 0,
    reviewOrder: 0,
    ...overrides,
  };
}

describe("clusterReviewConcepts", () => {
  it("assigns every changed base/head line to exactly one atomic unit", () => {
    const previous = [
      "import { save } from './store';",
      "export function run(value: string) {",
      "  return save(value);",
      "}",
    ].join("\n");
    const current = [
      "import { persist } from './store';",
      "export function run(value: string) {",
      "  const normalized = value.trim();",
      "  return persist(normalized);",
      "}",
    ].join("\n");
    const atomic = analyzeFiles([
      {
        path: "src/run.ts",
        previousContent: previous,
        content: current,
        changeType: "modified",
      },
    ]).units.filter(({ kind }) => kind !== "file");
    expect(
      atomic.reduce((total, item) => total + item.changedLineCount, 0),
    ).toBe(changedLineCount(previous, current));
    expect(atomic.every(({ changedLineCount }) => changedLineCount >= 0)).toBe(
      true,
    );
  });

  it("titles a concept after the function rather than the interface it takes", () => {
    const previous = [
      "export interface RefreshWindow {",
      "  ttlMs: number;",
      "}",
      "",
      "export function refreshRepository(id: string, window: RefreshWindow) {",
      "  return { id, ttlMs: window.ttlMs };",
      "}",
    ].join("\n");
    const current = [
      "export interface RefreshWindow {",
      "  ttlMs: number;",
      "  staleMs: number;",
      "}",
      "",
      "export function refreshRepository(id: string, window: RefreshWindow) {",
      "  if (window.ttlMs <= 0) throw new Error('ttl must be positive');",
      "  const refreshed = { id, ttlMs: window.ttlMs, staleMs: window.staleMs };",
      "  return refreshed.staleMs > refreshed.ttlMs ? refreshed : undefined;",
      "}",
    ].join("\n");
    const files = [
      {
        path: "src/refresh.ts",
        previousContent: previous,
        content: current,
        changeType: "modified" as const,
      },
    ];
    const units = analyzeFiles(files).units.filter(
      ({ kind }) => kind !== "file",
    );
    expect(units.map(({ name }) => name)).toEqual([
      "RefreshWindow",
      "refreshRepository",
    ]);
    const concepts = clusterReviewConcepts(units);
    expect(concepts).toHaveLength(1);
    expect(concepts[0]?.title).toMatch(/^refreshRepository\b/);
    validateConceptPartition(units, concepts, files);
  });

  it("titles a concept after production code rather than the test asserting it", () => {
    /** Builds the pipe constructor with or without a caller-chosen separator. */
    const production = (separator: boolean) =>
      [
        `export function buildPipe(stages: string[]${separator ? ", separator: string" : ""}) {`,
        "  const cleaned = stages.filter((stage) => stage.length > 0);",
        `  return cleaned.join(${separator ? "separator" : "'|'"});`,
        "}",
      ].join("\n");
    /** Builds the long-named test that exercises the pipe constructor. */
    const specification = (separator: boolean) =>
      [
        "import { buildPipe } from '../src/pipe';",
        "",
        "it('joins every non-empty stage using the separator the caller supplies', () => {",
        `  expect(buildPipe(['a', 'b']${separator ? ", '|'" : ""})).toBe('a|b');`,
        "});",
      ].join("\n");
    const files = [
      {
        path: "src/pipe.ts",
        previousContent: production(false),
        content: production(true),
        changeType: "modified" as const,
      },
      {
        path: "tests/pipe.test.ts",
        previousContent: specification(false),
        content: specification(true),
        changeType: "modified" as const,
      },
    ];
    const units = analyzeFiles(files).units.filter(
      ({ kind }) => kind !== "file",
    );
    const concepts = clusterReviewConcepts(units);
    expect(concepts).toHaveLength(1);
    expect(concepts[0]?.title).toBe("buildPipe and tests");
    validateConceptPartition(units, concepts, files);
  });

  it("reaches an import-only edit through a concept that names it", () => {
    const previous = [
      "import { alpha } from './alpha';",
      "",
      "export function run(value: string) {",
      "  return alpha(value);",
      "}",
    ].join("\n");
    const current = [
      "import { alpha } from './alpha';",
      "import { beta } from './beta';",
      "",
      "export function run(value: string) {",
      "  return alpha(value);",
      "}",
    ].join("\n");
    const files = [
      {
        path: "src/run.ts",
        previousContent: previous,
        content: current,
        changeType: "modified" as const,
      },
    ];
    const units = analyzeFiles(files).units.filter(
      ({ kind }) => kind !== "file",
    );
    const concepts = clusterReviewConcepts(units);
    expect(concepts).toHaveLength(1);
    // The fragment is named after the import it holds, which a reviewer can
    // find in the card, so the concept needs no file to locate it by.
    expect(concepts[0]?.title).toBe("import { beta } from './beta';");
    validateConceptPartition(units, concepts, files);
  });

  it("titles a Markdown section by its heading text, not its heading syntax", () => {
    const files = [
      {
        path: "docs/pricing.md",
        previousContent: "# Pricing\n\nPrices include tax.\n",
        content:
          "# Pricing\n\nPrices include tax.\n\n## Discount codes\n\nCodes take a fixed amount off.\n",
        changeType: "modified" as const,
      },
    ];
    const units = analyzeFiles(files).units.filter(
      ({ kind }) => kind !== "file",
    );
    const concepts = clusterReviewConcepts(units);

    expect(units.map(({ name }) => name)).toContain("## Discount codes");
    expect(concepts.map(({ title }) => title)).toEqual([
      "Discount codes and related changes",
    ]);
    validateConceptPartition(units, concepts, files);
  });

  it("reaches a changed import through the concept holding the unit that uses it", () => {
    const previous = [
      "import { alpha } from './alpha';",
      "",
      "export function run(value: string) {",
      "  return alpha(value);",
      "}",
    ].join("\n");
    const current = [
      "import { alpha } from './alpha';",
      "import { audit } from './audit';",
      "",
      "export function run(value: string) {",
      "  audit(value);",
      "  return alpha(value);",
      "}",
    ].join("\n");
    const files = [
      {
        path: "src/run.ts",
        previousContent: previous,
        content: current,
        changeType: "modified" as const,
      },
    ];
    const units = analyzeFiles(files).units.filter(
      ({ kind }) => kind !== "file",
    );
    expect(units.map(({ name }) => name)).toEqual(["run"]);
    expect(units[0]?.relatedRanges).toContainEqual({
      startLine: 2,
      endLine: 2,
    });
    const concepts = clusterReviewConcepts(units);
    expect(concepts[0]?.memberStableKeys).toEqual([units[0]?.stableKey]);
    validateConceptPartition(units, concepts, files);
  });

  it("rejects a layout that never shows a changed line", () => {
    const files = [
      {
        path: "src/run.ts",
        previousContent: [
          "export const run = 1;",
          "export const kept = 2;",
        ].join("\n"),
        content: ["export const run = 3;", "export const kept = 2;"].join("\n"),
        changeType: "modified" as const,
      },
    ];
    const units = analyzeFiles(files).units.filter(
      ({ kind }) => kind !== "file",
    );
    const hidden = units.map((item) => ({
      ...item,
      startLine: 2,
      endLine: 2,
      previousStartLine: 2,
      previousEndLine: 2,
    }));
    // Unreachable review work is reported rather than raised: refusing the
    // revision outright would leave the reviewer with nothing at all.
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    validateConceptPartition(hidden, clusterReviewConcepts(units), files);
    expect(warn).toHaveBeenCalledWith(
      expect.stringMatching(/never show changed/i),
    );
    warn.mockRestore();
  });

  it("distinguishes concepts that would otherwise carry one title", () => {
    /** Builds the identically named handler that two modules each declare. */
    const handler = (limit: number) =>
      [
        "export function handle(value: string) {",
        `  return value.slice(0, ${limit});`,
        "}",
      ].join("\n");
    const files = ["src/reader/handle.ts", "src/writer/handle.ts"].map(
      (path) => ({
        path,
        previousContent: handler(10),
        content: handler(20),
        changeType: "modified" as const,
      }),
    );
    const units = analyzeFiles(files).units.filter(
      ({ kind }) => kind !== "file",
    );
    const concepts = clusterReviewConcepts(units);
    expect(concepts).toHaveLength(2);
    expect(new Set(concepts.map(({ title }) => title)).size).toBe(2);
    expect(concepts.map(({ title }) => title).sort()).toEqual([
      "handle (src/reader/handle.ts:1)",
      "handle (src/writer/handle.ts:1)",
    ]);
    validateConceptPartition(units, concepts, files);
  });

  it("groups dependency-connected production and test changes", () => {
    const production = unit("src/token-usage.ts:TokenUsage.save", {
      name: "TokenUsage.save",
    });
    const test = unit("tests/token-usage.test.ts:saves token usage", {
      path: "tests/token-usage.test.ts",
      name: "saves token usage",
      kind: "test",
      reviewOrder: 1,
      dependencies: [production.stableKey],
    });
    const concepts = clusterReviewConcepts([production, test]);
    expect(concepts).toHaveLength(1);
    expect(concepts[0]?.memberStableKeys).toEqual([
      production.stableKey,
      test.stableKey,
    ]);
    expect(concepts[0]?.title).toContain("tests");
    validateConceptPartition([production, test], concepts, []);
  });

  it("is byte-identical when input order changes", () => {
    const units = Array.from({ length: 30 }, (_, index) =>
      unit(`src/model.ts:Usage.field${index}`, {
        name: `Usage.field${index}`,
        startLine: index * 4 + 1,
        endLine: index * 4 + 2,
        reviewOrder: index,
      }),
    );
    const expected = JSON.stringify(clusterReviewConcepts(units));
    const shuffled = [...units].sort((left, right) =>
      right.stableKey.localeCompare(left.stableKey),
    );
    expect(JSON.stringify(clusterReviewConcepts(shuffled))).toBe(expected);
  });

  it("keeps unrelated adjacent edits separate", () => {
    const concepts = clusterReviewConcepts([
      unit("src/settings.ts:parseBillingAddress", {
        name: "parseBillingAddress",
        startLine: 10,
        endLine: 20,
      }),
      unit("src/settings.ts:rotateWebhookSecret", {
        name: "rotateWebhookSecret",
        startLine: 24,
        endLine: 31,
        reviewOrder: 1,
      }),
    ]);
    expect(concepts).toHaveLength(2);
  });

  it("orders dependency cycles deterministically without forcing a merge", () => {
    const first = unit("src/a.ts:alpha", {
      dependencies: ["src/b.ts:beta"],
      changedLineCount: 300,
    });
    const second = unit("src/b.ts:beta", {
      dependencies: ["src/a.ts:alpha"],
      changedLineCount: 300,
      reviewOrder: 1,
    });
    const expected = clusterReviewConcepts([first, second]);
    expect(expected).toHaveLength(2);
    expect(clusterReviewConcepts([second, first])).toEqual(expected);
    validateConceptPartition([first, second], expected, []);
  });

  it("never merges two changes that depend on each other through a third concept", () => {
    // `useCart` calls `computeTotals`, which calls `validateCode`. Merging the
    // hook with the validator would make the totals both a dependency and a
    // dependent of the merged concept, so it could not be ordered first.
    const validateCode = unit("src/lib/discountCodes.ts:validateCode", {
      name: "validateCode",
      changedLineCount: 10,
    });
    const computeTotals = unit("src/lib/pricing.ts:computeTotals", {
      name: "computeTotals",
      changedLineCount: MAX_CONCEPT_CHANGED_LINES - 5,
      dependencies: [validateCode.stableKey],
      reviewOrder: 1,
    });
    const useCart = unit("src/hooks/useCart.ts:useCart", {
      name: "useCart",
      changedLineCount: 10,
      dependencies: [computeTotals.stableKey, validateCode.stableKey],
      reviewOrder: 2,
    });
    const units = [validateCode, computeTotals, useCart];
    const concepts = clusterReviewConcepts(units);

    expect(concepts.map(({ memberStableKeys }) => memberStableKeys)).toEqual([
      [validateCode.stableKey],
      [computeTotals.stableKey],
      [useCart.stableKey],
    ]);
    const position = new Map(
      concepts.map((concept, index) => [concept.stableKey, index]),
    );
    for (const [index, concept] of concepts.entries()) {
      for (const dependency of concept.dependencies) {
        expect(position.get(dependency)).toBeLessThan(index);
      }
    }
    validateConceptPartition(units, concepts, []);
  });

  it("keeps an intrinsically oversized atomic unit as a flagged singleton", () => {
    const oversized = unit("generated/schema.ts:Schema", {
      changedLineCount: MAX_CONCEPT_CHANGED_LINES + 1,
    });
    const companion = unit("generated/schema.ts:Schema.parse", {
      name: "Schema.parse",
      changedLineCount: 2,
      dependencies: [oversized.stableKey],
      reviewOrder: 1,
    });
    const concepts = clusterReviewConcepts([oversized, companion]);
    expect(concepts).toHaveLength(2);
    expect(
      concepts.find(({ memberStableKeys }) =>
        memberStableKeys.includes(oversized.stableKey),
      )?.oversized,
    ).toBe(true);
    validateConceptPartition([oversized, companion], concepts, []);
  });

  it("rejects duplicate and missing memberships", () => {
    const first = unit("src/a.ts:a");
    const second = unit("src/b.ts:b");
    expect(() =>
      validateConceptPartition(
        [first, second],
        [{ memberStableKeys: [first.stableKey] }],
        [],
      ),
    ).toThrow(/missing/i);
    expect(() =>
      validateConceptPartition(
        [first, second],
        [
          { memberStableKeys: [first.stableKey] },
          { memberStableKeys: [first.stableKey, second.stableKey] },
        ],
        [],
      ),
    ).toThrow(/duplicate/i);
  });

  it("clusters 1,000 sparse units without quadratic growth", () => {
    const units = Array.from({ length: 1_000 }, (_, index) =>
      unit(
        `src/module-${Math.floor(index / 10)}/item-${index}.ts:item${index}`,
        {
          name: `Module${Math.floor(index / 10)}.item${index}`,
          reviewOrder: index,
          startLine: (index % 10) * 5 + 1,
        },
      ),
    );
    const startedAt = performance.now();
    const concepts = clusterReviewConcepts(units);
    expect(performance.now() - startedAt).toBeLessThan(1_000);
    validateConceptPartition(units, concepts, []);
  });

  it("orders a repository-sized dependency chain without exhausting the stack", () => {
    // Each unit depends on the next, the way a depth-first walk over a large
    // repository's cross-references runs, and carries enough changed lines
    // that no two can merge, so the chain is ordered concept by concept.
    const count = 50_000;
    /** Names the unit at one position in the chain. */
    const key = (index: number) => `src/chain/m${index}.ts:link${index}`;
    const units = Array.from({ length: count }, (_, index) =>
      unit(key(index), {
        reviewOrder: index,
        changedLineCount: MAX_CONCEPT_CHANGED_LINES / 2 + 1,
        dependencies: index + 1 < count ? [key(index + 1)] : [],
      }),
    );

    const concepts = clusterReviewConcepts(units);

    validateConceptPartition(units, concepts, []);
    expect(concepts.map(({ memberStableKeys }) => memberStableKeys)).toEqual(
      units.map((_, index) => [key(count - 1 - index)]),
    );
  });

  /**
   * Builds units with no changed lines, one per file, so nothing but the file
   * limit and the dependency rules stops them from merging.
   */
  function unchangedUnits(
    count: number,
    dependencies: (index: number) => number[],
  ) {
    /** Names the unit at one position. */
    const key = (index: number) => `src/shape/m${index}.ts:unit${index}`;
    return Array.from({ length: count }, (_, index) =>
      unit(key(index), {
        reviewOrder: index,
        changedLineCount: 0,
        dependencies: dependencies(index).map(key),
      }),
    );
  }

  /** Checks that every concept comes after the concepts it depends on. */
  function expectDependenciesFirst(concepts: ReviewConceptDefinition[]) {
    const position = new Map(
      concepts.map(({ stableKey, reviewOrder }) => [stableKey, reviewOrder]),
    );
    for (const concept of concepts) {
      for (const dependency of concept.dependencies) {
        expect(position.get(dependency)).toBeLessThan(concept.reviewOrder);
      }
    }
  }

  it("merges a 50,000-unit chain of unchanged units in near-linear time", {
    timeout: REPOSITORY_SCALE_TIMEOUT_MS,
  }, () => {
    const count = 50_000;
    const units = unchangedUnits(count, (index) =>
      index + 1 < count ? [index + 1] : [],
    );

    const concepts = clusterReviewConcepts(units);

    validateConceptPartition(units, concepts, []);
    expect(concepts.length).toBeLessThan(count / 2);
    expectDependenciesFirst(concepts);
  });

  it("keeps apart every unit of a 50,000-unit dependency ring", {
    timeout: REPOSITORY_SCALE_TIMEOUT_MS,
  }, () => {
    // Merging any two neighbours would leave the rest of the ring both before
    // and after them, so none may merge, and each merge attempt must see that
    // without walking round the ring.
    const count = 50_000;
    const units = unchangedUnits(count, (index) => [(index + 1) % count]);

    const concepts = clusterReviewConcepts(units);

    validateConceptPartition(units, concepts, []);
    expect(concepts).toHaveLength(count);
  });

  it("clusters 50,000 chained units that all depend on one hub", {
    timeout: REPOSITORY_SCALE_TIMEOUT_MS,
  }, () => {
    // Every attempt to merge a unit into the hub is refused, because the next
    // unit in the chain already leads there, and each refusal must cost far
    // less than the hub's 50,000 dependents.
    const count = 50_000;
    const units = unchangedUnits(count, (index) =>
      index === 0 ? [] : index + 1 < count ? [0, index + 1] : [0],
    );

    const concepts = clusterReviewConcepts(units);

    validateConceptPartition(units, concepts, []);
    expectDependenciesFirst(concepts);
  });

  it("clusters a 4,000-declaration file whose declarations all call one another", {
    timeout: REPOSITORY_SCALE_TIMEOUT_MS,
  }, () => {
    // A large bundled file: every declaration calls sixty of the two hundred
    // before it. Groups grow to the changed-line limit and each has hundreds
    // of neighbours, every one of which proposes a merge.
    const count = 4_000;
    /** Names the declaration at one position. */
    const key = (index: number) => `public/vendor/bundle.js:fn${index}`;
    const next = (() => {
      let state = 17;
      return () => {
        state = (state * 1_664_525 + 1_013_904_223) >>> 0;
        return state;
      };
    })();
    const units = Array.from({ length: count }, (_, index) =>
      unit(key(index), {
        kind: "function",
        changeType: "added",
        reviewOrder: index,
        startLine: index * 3 + 1,
        endLine: index * 3 + 2,
        changedLineCount: 2,
        dependencies: Array.from({ length: index === 0 ? 0 : 60 }, () =>
          key(index - 1 - (next() % Math.min(200, index))),
        ),
      }),
    );

    const concepts = clusterReviewConcepts(units);

    validateConceptPartition(units, concepts, []);
    expect(concepts.length).toBeLessThan(count / 10);
    expectDependenciesFirst(concepts);
  });

  it("substantially reduces a 139-unit dependency-rich review fixture", () => {
    const units = Array.from({ length: 139 }, (_, index) => {
      const concern = Math.floor(index / 8);
      const prior = index % 8 === 0 ? undefined : index - 1;
      return unit(
        `src/concern-${concern}/part-${index % 8}.ts:Concern${concern}.part${index % 8}`,
        {
          name: `Concern${concern}.part${index % 8}`,
          path: `src/concern-${concern}/part-${index % 8}.ts`,
          reviewOrder: index,
          dependencies:
            prior === undefined
              ? []
              : [
                  `src/concern-${concern}/part-${prior % 8}.ts:Concern${concern}.part${prior % 8}`,
                ],
        },
      );
    });
    const concepts = clusterReviewConcepts(units);
    expect(concepts.length).toBeLessThan(70);
    expect(
      concepts.flatMap(({ memberStableKeys }) => memberStableKeys),
    ).toHaveLength(139);
    expect(
      concepts.every(
        ({ fileCount, changedLineCount, memberStableKeys }) =>
          memberStableKeys.length === 1 ||
          (fileCount <= MAX_CONCEPT_FILES &&
            changedLineCount <= MAX_CONCEPT_CHANGED_LINES),
      ),
    ).toBe(true);
    validateConceptPartition(units, concepts, []);
  });
});
