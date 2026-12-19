import { describe, expect, it } from "vitest";
import type { AnalysisResult, SourceFile } from "~/server/analysis/types";
import { REPOSITORY_SCALE_TIMEOUT_MS } from "~/test/timeouts";
import { treeSitterLanguageFixtures } from "~/test/tree-sitter-language-fixtures";
import { packAnalysis, unpackAnalysis } from "./analysis-transfer";
import {
  ANALYSIS_WORKER_PATH,
  analyzeRepositoryInWorker,
  RepositoryAnalysisWorkerError,
} from "./isolated-analysis";
import { repositoryAnalysis } from "./repository-analysis";

/** A repository tree touching every grammar and every kind of change. */
function repositoryTree(): SourceFile[] {
  const fixtures = Object.values(treeSitterLanguageFixtures).map(
    ({ path, source }): SourceFile => ({
      path,
      content: `${source}\n`,
      changeType: "added",
      reviewWholeFile: true,
    }),
  );
  return [
    ...fixtures,
    {
      path: "src/changed.ts",
      content:
        "export function kept() {\n  return 1;\n}\n\nexport function changed() {\n  return 3;\n}\n",
      previousContent:
        "export function kept() {\n  return 1;\n}\n\nexport function changed() {\n  return 2;\n}\n",
      changeType: "modified",
      reviewWholeFile: true,
    },
    {
      path: "src/unchanged.ts",
      content: "export const same = 1;\n",
      previousContent: "export const same = 1;\n",
      changeType: "modified",
      reviewWholeFile: true,
    },
    {
      path: "src/removed.py",
      content: "def gone():\n    return 1\n",
      changeType: "deleted",
      reviewWholeFile: true,
    },
    {
      path: "assets/logo.png",
      content: "",
      isBinary: true,
      binaryHash: "sha:assets/logo.png",
      changeType: "added",
      reviewWholeFile: true,
    },
    {
      path: "data/huge.json",
      content: "",
      skipReason: "too_large",
      binaryHash: "sha:data/huge.json",
      changeType: "modified",
      reviewWholeFile: true,
    },
  ];
}

describe("repository analysis on its own thread", () => {
  it("produces exactly the analysis made in place", {
    timeout: REPOSITORY_SCALE_TIMEOUT_MS,
  }, async () => {
    const inPlace = await repositoryAnalysis(repositoryTree());
    const isolated = await analyzeRepositoryInWorker(repositoryTree());

    expect(isolated.units.length).toBeGreaterThan(20);
    expect(JSON.stringify(isolated)).toBe(JSON.stringify(inPlace));
  });

  it("hands sources back as spans of the texts the caller holds", async () => {
    const files = repositoryTree();
    const analysis = await repositoryAnalysis(files);
    const expected = JSON.stringify(analysis);

    const packed = packAnalysis(files, analysis);

    // Only the placeholders standing in for unreadable files are not found
    // in a file's text; every declaration and whole-file source travels as a
    // span.
    const unreadable = new Set(["assets/logo.png", "data/huge.json"]);
    const sentAsText = packed.units.filter(({ source }) => source);
    expect(sentAsText.length).toBeGreaterThan(0);
    expect(sentAsText.every(({ path }) => unreadable.has(path))).toBe(true);
    expect(packed.currentSpans.length / 3).toBe(
      packed.units.length - sentAsText.length,
    );
    expect(packed.previousSpans.length).toBeGreaterThan(0);
    const restored = unpackAnalysis(files, structuredClone(packed));
    expect(JSON.stringify(restored)).toBe(expected);
    const changed = files.find(({ path }) => path === "src/changed.ts");
    const context = restored.units.find(
      (unit) => unit.path === "src/changed.ts" && unit.kind === "file",
    );
    expect(context?.source).toBe(changed?.content);
    expect(context?.previousSource).toBe(changed?.previousContent);
  });

  it("sends a source not found in its file's text as it is", () => {
    const file: SourceFile = {
      path: "src/a.ts",
      content: "const a = 1;\nconst b = 2;\n",
    };
    const unit = {
      path: file.path,
      source: "invented summary",
      startLine: 1,
    } as AnalysisResult["units"][number];

    const packed = packAnalysis([file], {
      units: [unit],
      unsupportedFiles: [],
    });

    expect(packed.currentSpans).toEqual([]);
    expect(packed.units[0]?.source).toBe("invented summary");
  });

  it("reports a thread that ends without an analysis", async () => {
    await expect(
      analyzeRepositoryInWorker(
        repositoryTree(),
        new URL("data:text/javascript,process.exit(3)"),
      ),
    ).rejects.toBeInstanceOf(RepositoryAnalysisWorkerError);
  });

  it("is bundled where deployments look for it", async () => {
    const { existsSync } = await import("node:fs");
    expect(existsSync(ANALYSIS_WORKER_PATH)).toBe(true);
  });
});
