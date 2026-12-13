import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const root = path.resolve(import.meta.dirname, "../../..");
const staticImport =
  /(?:^|\n)\s*(?:import|export)\s+(type\s+)?(?:[\w*\s{},]*?\s+from\s+)?["']([^"']+)["']/g;

/** Resolves a static import specifier to a source file, or a package name. */
function resolveImport(from: string, specifier: string) {
  const base = specifier.startsWith("~/")
    ? path.join(root, "src", specifier.slice(2))
    : specifier.startsWith(".")
      ? path.resolve(path.dirname(from), specifier)
      : undefined;
  if (!base) return { package: specifier };
  for (const candidate of [
    base,
    `${base}.ts`,
    `${base}.tsx`,
    path.join(base, "index.ts"),
    path.join(base, "index.tsx"),
  ]) {
    if (/\.(ts|tsx)$/.test(candidate) && existsSync(candidate)) {
      return { file: candidate };
    }
  }
  return {};
}

/**
 * Walks the modules a client entry loads up front.
 *
 * Type-only imports are erased and `import()` / `next/dynamic` chunks load on
 * demand, so neither counts. Everything else lands in the route's first-load
 * JavaScript.
 */
function eagerModuleGraph(entry: string) {
  const files = new Set<string>();
  const packages = new Set<string>();
  const pending = [path.join(root, entry)];
  for (let file = pending.pop(); file; file = pending.pop()) {
    if (files.has(file)) continue;
    files.add(file);
    const source = readFileSync(file, "utf8");
    for (const match of source.matchAll(staticImport)) {
      if (match[1]) continue;
      const resolved = resolveImport(file, match[2] ?? "");
      if (resolved.file) pending.push(resolved.file);
      else if (resolved.package) packages.add(resolved.package);
    }
  }
  return {
    packages,
    files: new Set([...files].map((file) => path.relative(root, file))),
    sources: [...files].map((file) => ({
      file: path.relative(root, file),
      source: readFileSync(file, "utf8"),
    })),
  };
}

describe("client bundle boundaries", () => {
  it("keeps the Markdown renderer out of the review page's first load", () => {
    const graph = eagerModuleGraph(
      "src/components/review/review-workspace.tsx",
    );

    expect(graph.files).toContain(
      "src/components/review/review-workspace-markdown.tsx",
    );
    expect(graph.files).not.toContain(
      "src/components/review/provider-comment-body.tsx",
    );
    expect(graph.files).not.toContain(
      "src/components/review/review-markdown-preview.tsx",
    );
    expect(graph.packages).not.toContain("react-markdown");
  });

  it("keeps the review diff renderer out of the pull request inbox", () => {
    const graph = eagerModuleGraph(
      "src/components/dashboard/pull-request-list.tsx",
    );

    expect(graph.files).toContain(
      "src/components/review/ai-review-status-dialog.tsx",
    );
    expect(graph.files).not.toContain(
      "src/components/review/review-workspace-diff.tsx",
    );
    expect(graph.files).not.toContain("src/lib/syntax-highlighting.ts");
  });

  it("does not make client code depend on Node's Buffer", () => {
    const graph = eagerModuleGraph(
      "src/components/review/review-workspace.tsx",
    );
    const bufferUsers = graph.sources
      .filter(({ source }) => /\bBuffer\.\w/.test(source))
      .map(({ file }) => file);

    expect(graph.files).toContain("src/server/analysis/types.ts");
    expect(bufferUsers).toEqual([]);
  });
});
