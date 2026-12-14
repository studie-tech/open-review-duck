import { describe, expect, it, vi } from "vitest";
import { analyzeFiles } from "./engine";
import type { SourceFile } from "./types";

const exhaustedPaths = new Set<string>();

vi.mock("./adapters", async (importOriginal) => {
  const original = await importOriginal<typeof import("./adapters")>();
  return {
    ...original,
    languageAdapterForFile: (file: Pick<SourceFile, "path" | "content">) => {
      const adapter = original.languageAdapterForFile(file);
      if (!adapter || !exhaustedPaths.has(file.path)) return adapter;
      return {
        ...adapter,
        analyze: () => {
          throw new RangeError("Maximum call stack size exceeded");
        },
      };
    },
  };
});

/** A whole-repository file as the branch sync downloads it. */
function repositoryFile(path: string, content: string): SourceFile {
  return { path, content, changeType: "added", reviewWholeFile: true };
}

/** Lists the reviewable units analysis produces for one file. */
function reviewableUnits(file: SourceFile) {
  return analyzeFiles([file]).units.filter(({ kind }) => kind !== "file");
}

describe("analysis of deeply nested syntax", () => {
  it("still splits a file holding a 100-term concatenation", () => {
    const terms = Array.from({ length: 100 }, (_, index) => `"s${index}"`);
    const units = reviewableUnits(
      repositoryFile(
        "src/generated/strings.ts",
        `export const joined = ${terms.join(" + ")};\nexport const other = 1;\n`,
      ),
    );

    expect(units.map(({ name }) => name)).toEqual(["joined", "other"]);
  });

  it.each([
    [
      "a 20,000-term concatenation",
      "src/generated/strings.ts",
      `export const joined = ${Array.from({ length: 20_000 }, (_, index) => `"s${index}"`).join(" + ")};\n`,
    ],
    [
      "arrays nested 20,000 deep",
      "src/generated/nested.ts",
      `export const nested = ${"[".repeat(20_000)}1${"]".repeat(20_000)};\n`,
    ],
    [
      "a fluent chain of 20,000 calls",
      "src/generated/query.test.ts",
      `it("builds the query", () => true)${".retry()".repeat(20_000)};\n`,
    ],
    [
      "an else-if ladder of 5,000 branches",
      "src/Generated/Lookup.cs",
      `class Lookup {\n  int Find(int x) {\n${Array.from({ length: 5_000 }, (_, index) => `    ${index ? "else " : ""}if (x == ${index}) return ${index};`).join("\n")}\n    return -1;\n  }\n}\n`,
    ],
  ])("reviews a file holding %s as a whole", (_, path, content) => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const units = reviewableUnits(repositoryFile(path, content));

    expect(
      units.map(({ kind, name, source }) => ({ kind, name, source })),
    ).toEqual([
      { kind: "module", name: path.split("/").at(-1), source: content },
    ]);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining(path));
    warn.mockRestore();
  });

  it("reviews a file whole when its previous revision nested too deeply", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const content = "export const joined = 1;\n";
    const units = reviewableUnits({
      path: "src/generated/strings.ts",
      content,
      previousContent: `export const joined = ${Array.from({ length: 2_000 }, (_, index) => `"s${index}"`).join(" + ")};\n`,
      changeType: "modified",
      reviewWholeFile: true,
    });

    expect(units.map(({ kind, name }) => ({ kind, name }))).toEqual([
      { kind: "module", name: "strings.ts" },
    ]);
    warn.mockRestore();
  });

  it("reviews a file whole when splitting it exhausts the call stack", () => {
    exhaustedPaths.add("src/exhausted.ts");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const content = ["export function first() {", "  return 1;", "}", ""].join(
      "\n",
    );

    const { units } = analyzeFiles([
      repositoryFile("src/exhausted.ts", content),
      repositoryFile("src/other.ts", "export const other = 2;\n"),
    ]);

    expect(
      units
        .filter(({ kind }) => kind !== "file")
        .map(({ path, kind, name, source }) => ({ path, kind, name, source })),
    ).toEqual([
      {
        path: "src/exhausted.ts",
        kind: "module",
        name: "exhausted.ts",
        source: content,
      },
      {
        path: "src/other.ts",
        kind: "constant",
        name: "other",
        source: "export const other = 2;",
      },
    ]);
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining("src/exhausted.ts"),
    );
    warn.mockRestore();
  });
});
