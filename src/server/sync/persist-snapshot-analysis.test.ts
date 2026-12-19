import { performance } from "node:perf_hooks";
import { describe, expect, it } from "vitest";
import type { AnalyzedUnit, SourceFile } from "~/server/analysis/types";
import { REPOSITORY_SCALE_TIMEOUT_MS } from "~/test/timeouts";
import {
  prepareSnapshotAnalysis,
  snapshotUnitMembership,
  UNIT_FLAGS,
} from "./persist-snapshot-analysis";

/** Builds one single-function file per unit, each calling the unit `next` names. */
function callingUnits(
  count: number,
  next: (index: number) => number | undefined,
  changedLineCount: number,
) {
  const files: SourceFile[] = [];
  const units: AnalyzedUnit[] = [];
  for (let index = 0; index < count; index += 1) {
    const path = `src/calls/f${index}.ts`;
    const callee = next(index);
    const source = `export function f${index}() {\n  return ${callee === undefined ? "0" : `f${callee}()`};\n}`;
    files.push({ path, content: `${source}\n`, changeType: "added" });
    units.push({
      stableKey: `${path}:function:f${index}`,
      path,
      language: "typescript",
      kind: "function",
      name: `f${index}`,
      startLine: 1,
      endLine: 3,
      source,
      contentHash: `content-${index}`,
      semanticHash: `semantic-${index}`,
      changeType: "added",
      complexity: 1,
      changedLineCount,
      dependencies:
        callee === undefined
          ? []
          : [`src/calls/f${callee}.ts:function:f${callee}`],
      depth: 0,
      reviewOrder: index,
    });
  }
  return { files, units };
}

describe("snapshot analysis preparation", () => {
  it("lays out a 50,000-unit call ring while letting the event loop run", {
    timeout: REPOSITORY_SCALE_TIMEOUT_MS,
  }, async () => {
    // Units with no changed lines may merge, so every merge attempt around
    // the ring asks whether the rest of the ring sits between the two halves.
    const count = 50_000;
    const { files, units } = callingUnits(
      count,
      (index) => (index + 1) % count,
      0,
    );
    let longestPause = 0;
    let lastTick = performance.now();
    const sampler = setInterval(() => {
      const now = performance.now();
      longestPause = Math.max(longestPause, now - lastTick);
      lastTick = now;
    }, 5);

    try {
      const { conceptDefinitions } = await prepareSnapshotAnalysis(
        units,
        files,
        new Map(files.map((file) => [file.path, { file }])),
      );
      expect(conceptDefinitions).toHaveLength(count);
    } finally {
      clearInterval(sampler);
    }
    longestPause = Math.max(longestPause, performance.now() - lastTick);
    expect(longestPause).toBeLessThan(2_000);
  });

  it("lays out 50,000 units that form one dependency chain", {
    timeout: REPOSITORY_SCALE_TIMEOUT_MS,
  }, async () => {
    // Every unit calls the next and comes before it in review order, and each
    // carries enough changed lines that no two merge, so laying out concepts
    // dependencies-first walks a chain 50,000 concepts long.
    const count = 50_000;
    const files: SourceFile[] = [];
    const units: AnalyzedUnit[] = [];
    for (let index = 0; index < count; index += 1) {
      const path = `src/chain/link${index}.ts`;
      const source = `export function link${index}() {\n  return link${index + 1}();\n}`;
      files.push({ path, content: `${source}\n`, changeType: "added" });
      units.push({
        stableKey: `${path}:function:link${index}`,
        path,
        language: "typescript",
        kind: "function",
        name: `link${index}`,
        startLine: 1,
        endLine: 3,
        source,
        contentHash: `content-${index}`,
        semanticHash: `semantic-${index}`,
        changeType: "added",
        complexity: 1,
        changedLineCount: 300,
        dependencies:
          index + 1 < count
            ? [`src/chain/link${index + 1}.ts:function:link${index + 1}`]
            : [],
        depth: count - 1 - index,
        reviewOrder: index,
      });
    }

    const { sourceRanges, conceptDefinitions } = await prepareSnapshotAnalysis(
      units,
      files,
      new Map(files.map((file) => [file.path, { file }])),
    );

    expect(sourceRanges.size).toBe(count);
    expect(conceptDefinitions).toHaveLength(count);
    expect(conceptDefinitions[0]?.memberStableKeys).toEqual([
      units.at(-1)?.stableKey,
    ]);
    expect(conceptDefinitions.at(-1)?.memberStableKeys).toEqual([
      units[0]?.stableKey,
    ]);
  });
});

describe("snapshot unit membership", () => {
  /** Builds a unit of one file with the fields membership reads. */
  const unit = (
    path: string,
    name: string,
    reviewOrder: number,
    extra: Partial<AnalyzedUnit> = {},
  ): AnalyzedUnit => ({
    stableKey: `${path}:function:${name}`,
    path,
    language: "typescript",
    kind: "function",
    name,
    startLine: 1,
    endLine: 2,
    source: "",
    contentHash: `content-${name}`,
    semanticHash: `semantic-${name}`,
    changeType: "modified",
    complexity: 1,
    changedLineCount: 1,
    dependencies: [],
    depth: reviewOrder % 2,
    reviewOrder,
    ...extra,
  });

  it("lists each file's versions in review order with their flags and counts", () => {
    const units = [
      unit("a.ts", "late", 3),
      unit("a.ts", "file", 0, { kind: "file", stableKey: "a.ts:file" }),
      unit("a.ts", "early", 1),
      unit("b.ts", "file", 2, { kind: "file", stableKey: "b.ts:file" }),
      unit("c.ts", "impacted", 4),
    ];
    const versionIdByKey = new Map(
      units.map((item) => [item.stableKey, `version-${item.name}`]),
    );
    const priorByKey = new Map([
      ["a.ts:function:late", { semanticHash: "semantic-late" }],
      ["a.ts:function:early", { semanticHash: "older" }],
      ["a.ts:file", { semanticHash: "older" }],
      ["c.ts:function:impacted", { semanticHash: "semantic-impacted" }],
    ]);
    const reviewImpact = new Map([["c.ts:function:impacted", true]]);

    const { filesByPath, counts } = snapshotUnitMembership(
      units,
      versionIdByKey,
      priorByKey,
      reviewImpact,
    );

    expect(Object.fromEntries(filesByPath)).toEqual({
      "a.ts": {
        unitIds: ["version-file", "version-early", "version-late"],
        unitReviewOrders: [0, 1, 3],
        unitDepths: [0, 1, 1],
        unitFlags: [
          UNIT_FLAGS.fileContext |
            UNIT_FLAGS.existedBefore |
            UNIT_FLAGS.requiresReReview,
          UNIT_FLAGS.existedBefore | UNIT_FLAGS.requiresReReview,
          UNIT_FLAGS.existedBefore,
        ],
      },
      "b.ts": {
        unitIds: ["version-file"],
        unitReviewOrders: [2],
        unitDepths: [0],
        unitFlags: [UNIT_FLAGS.fileContext],
      },
      "c.ts": {
        unitIds: ["version-impacted"],
        unitReviewOrders: [4],
        unitDepths: [0],
        unitFlags: [UNIT_FLAGS.existedBefore | UNIT_FLAGS.requiresReReview],
      },
    });
    // File context units are neither reviewable nor changed, and a file with
    // only a context unit is not a reviewable file.
    expect(counts).toEqual({
      reviewableUnitCount: 3,
      changedUnitCount: 2,
      reviewableFileCount: 2,
    });
  });

  it("refuses a unit without a version", () => {
    expect(() =>
      snapshotUnitMembership(
        [unit("a.ts", "orphan", 0)],
        new Map(),
        new Map(),
        new Map(),
      ),
    ).toThrow(/missing/);
  });
});
