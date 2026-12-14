import { describe, expect, it } from "vitest";
import {
  analyzeFiles,
  extractFileImports,
  MINIFIED_FILE_MIN_LENGTH,
  MINIFIED_LINE_LENGTH,
} from "./engine";
import type { SourceFile } from "./types";

/** Writes `count` small functions, `perLine` of them to a line, the way a minifier does. */
function bundle(count: number, perLine: number) {
  const lines: string[] = [];
  for (let first = 0; first < count; first += perLine) {
    const functions: string[] = [];
    for (
      let index = first;
      index < Math.min(count, first + perLine);
      index += 1
    ) {
      functions.push(`function f${index}(a){return g${index % 7}(a)+${index}}`);
    }
    lines.push(functions.join(";"));
  }
  return `import{g0,g1,g2,g3,g4,g5,g6}from"./helpers.js";\n${lines.join("\n")}\n`;
}

/** A whole-repository file as the branch sync downloads it. */
function repositoryFile(path: string, content: string): SourceFile {
  return { path, content, changeType: "added", reviewWholeFile: true };
}

describe("analysis of minified bundles", () => {
  it("reviews a large file written on very long lines as one whole file", () => {
    const content = bundle(9_000, 60);
    expect(content.length).toBeGreaterThan(MINIFIED_FILE_MIN_LENGTH);
    expect(content.split("\n")[1]?.length).toBeGreaterThan(
      MINIFIED_LINE_LENGTH,
    );
    const file = repositoryFile("public/vendor/bundle.min.js", content);

    const units = analyzeFiles([file]).units;

    expect(
      units.map(({ kind, name, startLine, endLine }) => ({
        kind,
        name,
        startLine,
        endLine,
      })),
    ).toEqual([
      { kind: "module", name: "bundle.min.js", startLine: 1, endLine: 151 },
      { kind: "file", name: "bundle.min.js", startLine: 1, endLine: 151 },
    ]);
    expect(units[0]?.source).toBe(content);
    expect(extractFileImports(file)).toEqual([]);
  }, 10_000);

  it("reviews a modified bundle whole when either side is minified", () => {
    const previous = bundle(9_000, 60);
    const units = analyzeFiles([
      {
        path: "public/vendor/bundle.min.js",
        previousContent: previous,
        content: "export const replaced = true;\n",
        changeType: "modified",
        reviewWholeFile: true,
      },
    ]).units.filter(({ kind }) => kind !== "file");

    expect(units.map(({ kind, name }) => ({ kind, name }))).toEqual([
      { kind: "module", name: "bundle.min.js" },
    ]);
  }, 10_000);

  it("still splits a small file written on long lines into declarations", () => {
    const content = bundle(120, 60);
    const file = repositoryFile("src/generated/helpers.js", content);

    const units = analyzeFiles([file]).units.filter(
      ({ kind }) => kind !== "file",
    );

    expect(units.filter(({ kind }) => kind === "function")).toHaveLength(120);
    expect(extractFileImports(file)).not.toEqual([]);
  });
});
