import { describe, expect, it } from "vitest";
import {
  analyzeFiles,
  calculateRevisionDepths,
  extractFileAnalysis,
} from "./engine";
import type { SourceFile } from "./types";

const files: SourceFile[] = [
  {
    path: "src/a.ts",
    changeType: "added",
    content: "export function work() { return 1; }\n",
  },
  {
    path: "src/b.ts",
    changeType: "added",
    content:
      "import { work } from './a';\nexport function caller() { return work(); }\n",
  },
];

describe("incremental file extraction", () => {
  it("is identical to full analysis while rebuilding changed imports and symbol ambiguity", () => {
    const cached = new Map(
      files.map((file) => [file.path, extractFileAnalysis(file)]),
    );
    expect(analyzeFiles(files, undefined, cached)).toEqual(analyzeFiles(files));
    const next = [
      ...files,
      {
        path: "src/c.ts",
        changeType: "added" as const,
        content: "export function work() { return 2; }\n",
      },
    ];
    expect(analyzeFiles(next, undefined, cached)).toEqual(analyzeFiles(next));
    next[1] = {
      path: "src/b.ts",
      changeType: "added",
      content:
        "import { work } from './c';\nexport function caller() { return work(); }\n",
    };
    cached.delete("src/b.ts");
    const result = analyzeFiles(next, undefined, cached);
    expect(result).toEqual(analyzeFiles(next));
    const caller = result.units.find((unit) => unit.name === "caller");
    const target = result.units.find(
      (unit) => unit.path === "src/c.ts" && unit.name === "work",
    );
    expect(caller?.dependencies).toContain(target?.stableKey);
  });

  it("preserves base-side ranges and deletions when unchanged file facts are reused", () => {
    const changed: SourceFile[] = [
      {
        path: "renamed.ts",
        previousPath: "original.ts",
        changeType: "renamed",
        previousContent: "export function oldName() { return '🦆'; }\n",
        content: "export function newName() { return '🦆'; }\n",
      },
    ];
    const cached = new Map(
      changed.map((file) => [file.path, extractFileAnalysis(file)]),
    );
    expect(analyzeFiles(changed, undefined, cached)).toEqual(
      analyzeFiles(changed),
    );
  });
});

describe("shared dependency depths", () => {
  /** Matches the original depth traversal, including root-dependent cycle cuts. */
  function originalDepth(
    key: string,
    graph: Map<string, string[]>,
    visiting = new Set<string>(),
    memo = new Map<string, number>(),
  ): number {
    const cached = memo.get(key);
    if (cached !== undefined) return cached;
    if (visiting.has(key)) return 0;
    visiting.add(key);
    const depth = Math.max(
      0,
      ...(graph.get(key) ?? []).map(
        (dependency) =>
          1 + originalDepth(dependency, graph, new Set(visiting), memo),
      ),
    );
    memo.set(key, depth);
    return depth;
  }

  it("matches the original algorithm for cyclic and branching graphs", () => {
    for (let seed = 1; seed <= 100; seed++) {
      const keys = Array.from({ length: 12 }, (_, index) => String(index));
      const graph = new Map(
        keys.map((key, index) => [
          key,
          keys.filter(
            (_target, target) =>
              target !== index &&
              (seed * 17 + index * 13 + target * 7) % 11 === 0,
          ),
        ]),
      );
      const depths = calculateRevisionDepths(graph);
      for (const key of keys)
        expect(depths.get(key)).toBe(originalDepth(key, graph));
    }
  });

  it("matches the original algorithm with self-dependencies, repeats and unknown keys", () => {
    let state = 11;
    /** Draws the next number of a small deterministic sequence. */
    const next = () => {
      state = (state * 1_103_515_245 + 12_345) % 2_147_483_648;
      return state / 2_147_483_648;
    };
    for (let round = 0; round < 300; round += 1) {
      const count = 2 + Math.floor(next() * 50);
      const density = next() * 3;
      const keys = Array.from({ length: count }, (_, index) => `k${index}`);
      const graph = new Map(
        keys.map((key) => [
          key,
          [...keys, "unknown"].filter(() => next() < density / count),
        ]),
      );
      for (const dependencies of graph.values()) {
        if (dependencies.length > 0 && next() < 0.2) {
          dependencies.push(dependencies[0] as string);
        }
      }
      const depths = calculateRevisionDepths(graph);
      for (const key of keys)
        expect(depths.get(key)).toBe(originalDepth(key, graph));
    }
  });

  it("settles every unit of a 50,000-unit cycle in one pass", () => {
    const count = 50_000;
    const graph = new Map(
      Array.from({ length: count }, (_, index) => [
        String(index),
        [String((index + 1) % count)],
      ]),
    );
    const depths = calculateRevisionDepths(graph);
    // Each unit counts every hop round the cycle back to itself.
    expect(new Set(depths.values())).toEqual(new Set([count]));
  });

  it("settles a 50,000-unit chain resting on a two-unit cycle in one pass", () => {
    const count = 50_000;
    const graph = new Map(
      Array.from({ length: count }, (_, index) => [
        String(index),
        [String(index === 0 ? 1 : index - 1)],
      ]),
    );
    const depths = calculateRevisionDepths(graph);
    expect(depths.get("0")).toBe(2);
    for (let index = 1; index < count; index += 1) {
      expect(depths.get(String(index))).toBe(index + 1);
    }
  });

  it("takes component depths once the exact walks exceed their allowance", () => {
    // `a` and `b` form a cycle, and `a` also rests on the chain `c` -> `d`.
    const graph = new Map([
      ["a", ["b", "c"]],
      ["b", ["a"]],
      ["c", ["d"]],
      ["d", []],
      ["e", ["a"]],
    ]);
    // Walked from `a` (or from `e`, through `a`), the cycle closes at `a`
    // before the chain is reached from `b`; walked from `b`, the chain lies
    // one hop further away.
    expect(Object.fromEntries(calculateRevisionDepths(graph))).toEqual({
      a: 2,
      b: 3,
      c: 1,
      d: 0,
      e: 3,
    });
    // A component counts its size plus the deepest path leaving it, the
    // same for every unit on it.
    expect(Object.fromEntries(calculateRevisionDepths(graph, 0))).toEqual({
      a: 3,
      b: 3,
      c: 1,
      d: 0,
      e: 4,
    });
  });

  it("handles a large acyclic chain without per-root recursive traversals", () => {
    const graph = new Map(
      Array.from({ length: 10000 }, (_, index) => [
        String(index),
        index === 0 ? [] : [String(index - 1)],
      ]),
    );
    expect(calculateRevisionDepths(graph).get("9999")).toBe(9999);
  });
});
