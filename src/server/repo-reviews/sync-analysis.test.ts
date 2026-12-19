import { describe, expect, it } from "vitest";
import type { SourceFile } from "~/server/analysis/types";
import { REPOSITORY_SCALE_TIMEOUT_MS } from "~/test/timeouts";
import { repositoryAnalysis } from "./repository-analysis";

/** A whole-repository file as the branch sync downloads it. */
function repositoryFile(path: string, content: string): SourceFile {
  return { path, content, changeType: "added", reviewWholeFile: true };
}

/** Files whose single function calls the function in the next file. */
function callChain(length: number, closesCycle = false) {
  return Array.from({ length }, (_, index) => {
    const callee = closesCycle ? (index + 1) % length : index + 1;
    return repositoryFile(
      `src/chain/link${index}.ts`,
      `export function link${index}() {\n  return link${callee}();\n}\n`,
    );
  });
}

/** Reports each unit's position in review order, keyed by its stable key. */
function reviewPositions(units: { stableKey: string; reviewOrder: number }[]) {
  return new Map(units.map((unit) => [unit.stableKey, unit.reviewOrder]));
}

describe("repository analysis of large and deep input", () => {
  it("orders a dependency chain running through 20,000 files", {
    timeout: REPOSITORY_SCALE_TIMEOUT_MS,
  }, async () => {
    const files = callChain(20_000);

    const { units } = await repositoryAnalysis(files);

    const functions = units.filter(({ kind }) => kind === "function");
    expect(functions).toHaveLength(files.length);
    const position = reviewPositions(functions);
    for (const unit of functions) {
      for (const dependency of unit.dependencies) {
        expect(position.get(dependency)).toBeLessThan(unit.reviewOrder);
      }
    }
  });

  it("settles dependency depths around a cycle through 3,000 files", {
    timeout: REPOSITORY_SCALE_TIMEOUT_MS,
  }, async () => {
    const files = callChain(3_000, true);

    const { units } = await repositoryAnalysis(files);

    const functions = units.filter(({ kind }) => kind === "function");
    expect(functions).toHaveLength(files.length);
    // Each function's depth counts every call on the way round the cycle
    // back to itself.
    expect(new Set(functions.map(({ depth }) => depth))).toEqual(
      new Set([files.length]),
    );
  });
});
