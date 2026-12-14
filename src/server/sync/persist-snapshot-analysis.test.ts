import { describe, expect, it } from "vitest";
import type { AnalyzedUnit, SourceFile } from "~/server/analysis/types";
import { prepareSnapshotAnalysis } from "./persist-snapshot-analysis";

describe("snapshot analysis preparation", () => {
  it("lays out 50,000 units that form one dependency chain", () => {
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

    const { sourceRanges, conceptDefinitions } = prepareSnapshotAnalysis(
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
