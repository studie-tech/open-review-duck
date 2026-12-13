import { describe, expect, it } from "vitest";
import { analyzeFiles, reconcileSignOffs } from "./engine";
import { applySourceBudget } from "./source-budget";

describe("review analysis engine", () => {
  it("keeps an empty changed file as a whole-file review unit", () => {
    const units = analyzeFiles([
      {
        path: "app/package/__init__.py",
        content: "",
        changeType: "added",
      },
    ]).units;

    expect(units.filter(({ kind }) => kind !== "file")).toEqual([
      expect.objectContaining({
        path: "app/package/__init__.py",
        kind: "module",
        name: "__init__.py",
        source: "",
        startLine: 1,
        endLine: 1,
      }),
    ]);
    expect(units.filter(({ kind }) => kind === "file")).toHaveLength(1);
  });

  it("keeps a complete repository map when a file is unchanged", () => {
    const content = [
      "export const first = () => 1;",
      "export const second = () => first();",
    ].join("\n");
    const units = analyzeFiles([
      {
        path: "complete.ts",
        content,
        previousContent: content,
        changeType: "modified",
        reviewWholeFile: true,
      },
    ]).units.filter(({ kind }) => kind !== "file");

    expect(units.map(({ name }) => name)).toEqual(["first", "second"]);
    expect(units.every(({ changedLineCount }) => changedLineCount === 0)).toBe(
      true,
    );
  });

  it("segments an unchanged whole-file read the same way as its first read", () => {
    const content = [
      'import { useMemo, useState } from "react";',
      "",
      "export function useCart(initial: number[] = []) {",
      "  const [lines, setLines] = useState<number[]>(initial);",
      "  const [promotionPercent] = useState(0);",
      "  const totals = useMemo(",
      "    () => lines.length * promotionPercent,",
      "    [lines, promotionPercent],",
      "  );",
      "  return { lines, totals, setLines };",
      "}",
    ].join("\n");
    /** Reduces non-file units to their names and stable keys. */
    const unitShape = (
      units: ReturnType<typeof analyzeFiles>["units"],
    ): Array<[string, string]> =>
      units
        .filter(({ kind }) => kind !== "file")
        .map(({ name, stableKey }) => [name, stableKey]);
    const firstRead = analyzeFiles([
      {
        path: "src/hooks/useCart.ts",
        content,
        changeType: "added",
        reviewWholeFile: true,
      },
    ]).units;
    const laterRead = analyzeFiles([
      {
        path: "src/hooks/useCart.ts",
        content,
        previousContent: content,
        changeType: "modified",
        reviewWholeFile: true,
      },
    ]).units;

    expect(unitShape(laterRead)).toEqual(unitShape(firstRead));
    expect(laterRead.some(({ name }) => name.includes("related changes"))).toBe(
      false,
    );
  });

  it("orders dependencies before their callers", () => {
    const result = analyzeFiles([
      {
        path: "math.ts",
        content:
          "export const double = (n: number) => n * 2;\nexport function total(n: number) { return double(n) + 1; }",
      },
    ]);
    expect(
      result.units
        .filter(({ kind }) => kind !== "file")
        .map((unit) => unit.name),
    ).toEqual(["double", "total"]);
    expect(result.units.find(({ kind }) => kind === "file")).toMatchObject({
      kind: "file",
      name: "math.ts",
    });
    expect(result.units.some(({ kind }) => kind === "module")).toBe(false);
  });

  it("finishes one independent concept branch before starting the next", () => {
    const result = analyzeFiles([
      {
        path: "features.ts",
        content: [
          "export const alphaLeaf = () => 1;",
          "export const betaLeaf = () => 2;",
          "export const alphaMiddle = () => alphaLeaf();",
          "export const betaMiddle = () => betaLeaf();",
          "export const alphaFeature = () => alphaMiddle();",
          "export const betaFeature = () => betaMiddle();",
        ].join("\n"),
      },
    ]);

    expect(
      result.units
        .filter(({ kind }) => kind !== "file")
        .map(({ name }) => name),
    ).toEqual([
      "alphaLeaf",
      "alphaMiddle",
      "alphaFeature",
      "betaLeaf",
      "betaMiddle",
      "betaFeature",
    ]);
  });

  it("clusters a removed binding with changed references in its lexical scope", () => {
    const previousContent = [
      "export function TravelPage() {",
      "  const [showBuildingLabels, setShowBuildingLabels] = useLocalStorage<boolean>('showBuildingLabels', false);",
      "  const toggleBuildingLabels = () => setShowBuildingLabels(!showBuildingLabels);",
      "  return showBuildingLabels ? <Map onClose={() => setShowBuildingLabels(false)} /> : null;",
      "}",
    ].join("\n");
    const content = [
      "export function TravelPage() {",
      "  return <Map />;",
      "}",
    ].join("\n");

    const units = analyzeFiles([
      {
        path: "app/travel/page.tsx",
        previousContent,
        content,
        changeType: "modified",
      },
    ]).units.filter(({ kind }) => kind !== "file");

    expect(units).toHaveLength(1);
    expect(units[0]).toMatchObject({
      name: expect.stringContaining("related changes"),
      relatedRanges: expect.arrayContaining([
        expect.objectContaining({ previousStartLine: 2 }),
      ]),
    });
    expect(units[0]?.previousSource).toContain("showBuildingLabels");
  });

  it("does not cluster unrelated changes that merely share a file", () => {
    const previousContent = [
      "export const alpha = () => 1;",
      "export const beta = () => 2;",
    ].join("\n");
    const content = [
      "export const alpha = () => 10;",
      "export const beta = () => 20;",
    ].join("\n");

    const units = analyzeFiles([
      {
        path: "independent.ts",
        previousContent,
        content,
        changeType: "modified",
      },
    ]).units.filter(({ kind }) => kind !== "file");

    expect(units).toHaveLength(2);
    expect(units.every(({ relatedRanges }) => !relatedRanges)).toBe(true);
  });

  it.each([
    {
      language: "TypeScript",
      path: "service.ts",
      previousContent:
        "export function helper() { return 1; }\nexport function run() { return helper(); }",
      content: "export function run() { return 0; }",
    },
    {
      language: "Python",
      path: "service.py",
      previousContent:
        "def helper():\n    return 1\n\ndef run():\n    return helper()\n",
      content: "def run():\n    return 0\n",
    },
    {
      language: "Java",
      path: "Service.java",
      previousContent:
        "class Service {\n  int helper() { return 1; }\n  int run() { return helper(); }\n}",
      content: "class Service {\n  int run() { return 0; }\n}",
    },
    {
      language: "Rust",
      path: "service.rs",
      previousContent: "fn helper() -> i32 { 1 }\nfn run() -> i32 { helper() }",
      content: "fn run() -> i32 { 0 }",
    },
  ])(
    "clusters definition/reference removal generically in $language",
    ({ path, previousContent, content }) => {
      const units = analyzeFiles([
        { path, previousContent, content, changeType: "modified" },
      ]).units.filter(({ kind }) => kind !== "file");

      expect(units).toHaveLength(1);
      expect(units[0]?.relatedRanges).toHaveLength(2);
      expect(units[0]?.name).toContain("related changes");
    },
  );

  it("carries the exact base range for repeated source text", () => {
    const previous = [
      "class First {",
      "  value() { return 1; }",
      "}",
      "",
      "class Second {",
      "  value() { return 1; }",
      "}",
    ].join("\n");
    const current = previous.replace(
      "class Second {\n  value() { return 1; }",
      "class Second {\n  value() { return 2; }",
    );

    const changed = analyzeFiles([
      {
        path: "repeated.ts",
        previousContent: previous,
        content: current,
        changeType: "modified",
      },
    ]).units.find(
      ({ kind, changeType }) => kind !== "file" && changeType === "modified",
    );

    expect(changed?.previousSource).toContain("value() { return 1; }");
    expect(changed?.previousStartLine).toBeGreaterThanOrEqual(5);
    expect(changed?.previousEndLine).toBeGreaterThanOrEqual(
      changed?.previousStartLine ?? 0,
    );
  });

  it("does not merge shadowed symbols across separate lexical scopes", () => {
    const previousContent = [
      "export function first() { const shared = 1; return shared; }",
      "export function second() { const shared = 2; return shared; }",
    ].join("\n");
    const content = [
      "export function first() { return 1; }",
      "export function second() { return 2; }",
    ].join("\n");

    const units = analyzeFiles([
      {
        path: "shadowed.ts",
        previousContent,
        content,
        changeType: "modified",
      },
    ]).units.filter(({ kind }) => kind !== "file");

    expect(units).toHaveLength(2);
    expect(units.every(({ relatedRanges }) => !relatedRanges)).toBe(true);
  });

  it("reviews independent schemas and data models before behavioral concepts", () => {
    const result = analyzeFiles([
      {
        path: "src/alpha.ts",
        content: "export function alphaUtility() { return 1; }",
      },
      {
        path: "src/models/user.ts",
        content: "export interface User { id: string; name: string; }",
      },
      {
        path: "src/zeta.ts",
        content: "export function zetaUtility() { return 2; }",
      },
    ]);

    expect(
      result.units
        .filter(({ kind }) => kind !== "file")
        .map(({ name }) => name),
    ).toEqual(["User", "alphaUtility", "zetaUtility"]);
  });

  it("keeps prerequisites ahead of a model while prioritizing its whole branch", () => {
    const result = analyzeFiles([
      {
        path: "src/alpha.ts",
        content: "export function alphaUtility() { return 1; }",
      },
      {
        path: "src/models/user.ts",
        content: [
          "export const identifier = () => 'user';",
          "export interface User { id: ReturnType<typeof identifier>; }",
          "export function loadUser() { return { id: identifier() } as User; }",
        ].join("\n"),
      },
    ]);

    const names = result.units
      .filter(({ kind }) => kind !== "file")
      .map(({ name }) => name);
    expect(names.indexOf("identifier")).toBeLessThan(names.indexOf("User"));
    expect(names.indexOf("User")).toBeLessThan(names.indexOf("loadUser"));
    expect(names.indexOf("loadUser")).toBeLessThan(
      names.indexOf("alphaUtility"),
    );
  });

  it("keeps full-file context out of the review queue when declarations cover it", () => {
    const result = analyzeFiles([
      {
        path: "errors.ts",
        content: [
          "/** Normalizes an execution error. */",
          "export function executionError() { return 'failed'; }",
          "/** Presents an execution error. */",
          "export function errorPresentation() { return executionError(); }",
        ].join("\n"),
      },
    ]);

    expect(
      result.units
        .filter(({ kind }) => kind !== "file")
        .map(({ name }) => name),
    ).toEqual(["executionError", "errorPresentation"]);
    expect(result.units.some(({ kind }) => kind === "module")).toBe(false);
    expect(result.units.find(({ kind }) => kind === "file")?.source).toContain(
      "errorPresentation",
    );
  });

  it("keeps import setup contextual and reviews an import-only file as a whole", () => {
    const result = analyzeFiles([
      {
        path: "service.ts",
        content: [
          '"use client";',
          'import { alpha, beta } from "./helpers";',
          "",
          "export function first() { return alpha(); }",
          "export function second() { return beta(); }",
        ].join("\n"),
      },
    ]);

    expect(
      result.units
        .filter(({ kind }) => kind !== "file")
        .map(({ name }) => name)
        .sort(),
    ).toEqual(["first", "second"]);
    expect(result.units.find(({ kind }) => kind === "file")?.source).toContain(
      'import { alpha, beta } from "./helpers";',
    );

    const importsOnly = analyzeFiles([
      {
        path: "dependencies.ts",
        content: 'import type { Config } from "./config";',
      },
    ]);
    expect(importsOnly.units.filter(({ kind }) => kind !== "file")).toEqual([
      expect.objectContaining({
        kind: "module",
        name: "dependencies.ts",
        source: 'import type { Config } from "./config";',
      }),
    ]);
  });

  it("shows imports as context for individual tests instead of separate setup units", () => {
    const result = analyzeFiles([
      {
        path: "helper.test.ts",
        content: [
          'import { describe, expect, it } from "vitest";',
          'import { helper } from "./helper";',
          "",
          'it("uses the helper", () => {',
          "  expect(helper()).toBe(true);",
          "});",
        ].join("\n"),
        changeType: "added",
      },
    ]);
    const reviewable = result.units.filter(({ kind }) => kind !== "file");

    expect(reviewable).toHaveLength(1);
    expect(reviewable[0]).toMatchObject({
      kind: "test",
      name: "uses the helper",
    });
    expect(result.units.find(({ kind }) => kind === "file")?.source).toContain(
      'import { helper } from "./helper";',
    );
  });

  it("gives a comment appended to a new file a card instead of crediting it to the last declaration", () => {
    const declarations = [
      'import { toCents } from "./currency";',
      "",
      "/** Returns the discount in cents. */",
      "export function discountFor(amount: number): number {",
      "  return toCents(amount);",
      "}",
      "",
    ].join("\n");
    const appended = `${declarations}// Follow-up revision 2: address review feedback.\n`;
    const before = analyzeFiles([
      { path: "discountCodes.ts", content: declarations, changeType: "added" },
    ]).units.filter(({ kind }) => kind !== "file");
    const after = analyzeFiles([
      { path: "discountCodes.ts", content: appended, changeType: "added" },
    ]).units.filter(({ kind }) => kind !== "file");

    expect(before.map(({ name }) => name)).toEqual(["discountFor"]);
    expect(before[0]?.changedLineCount).toBe(6);
    expect(after).toEqual([
      expect.objectContaining({ name: "discountFor", changedLineCount: 6 }),
      expect.objectContaining({
        kind: "module",
        name: "// Follow-up revision 2: address review feedback.",
        startLine: 7,
        endLine: 7,
        changedLineCount: 1,
      }),
    ]);
    expect(
      reconcileSignOffs(before, after).map(({ unit, requiresReview }) => [
        unit.name,
        requiresReview,
      ]),
    ).toEqual([
      ["discountFor", false],
      ["// Follow-up revision 2: address review feedback.", true],
    ]);
  });

  it("keeps the package header of a new file as context", () => {
    const units = analyzeFiles([
      {
        path: "main.go",
        content: "package main\n\nfunc main() {\n\tprintln(1)\n}\n",
        changeType: "added",
      },
    ]).units.filter(({ kind }) => kind !== "file");

    expect(units.map(({ name }) => name)).toEqual(["main"]);
  });

  it("does not count the newline that ends a file as a changed line", () => {
    const content = "SELECT 1;\nSELECT 2;\n";
    const units = analyzeFiles([
      { path: "query.txt", content, changeType: "added" },
    ]).units;

    expect(units.find(({ kind }) => kind !== "file")).toMatchObject({
      startLine: 1,
      endLine: 2,
      changedLineCount: 2,
    });
    expect(units.find(({ kind }) => kind === "file")?.endLine).toBe(2);
  });

  it("keeps local variables inside their enclosing function unit", () => {
    const result = analyzeFiles([
      {
        path: "waiting.ts",
        content: [
          "export function hasNewActivity(previouslyObservedCommentIds: string[]) {",
          "  const observed = new Set(previouslyObservedCommentIds);",
          "  return !observed.has('new-comment');",
          "}",
        ].join("\n"),
      },
    ]);

    expect(result.units.map(({ name }) => name)).not.toContain("observed");
    expect(
      result.units.find(({ name }) => name === "hasNewActivity"),
    ).toMatchObject({
      startLine: 1,
      endLine: 4,
      source: expect.stringContaining("previouslyObservedCommentIds: string[]"),
    });
  });

  it("includes JSDoc and export syntax in the documented declaration unit", () => {
    const result = analyzeFiles([
      {
        path: "hash.ts",
        content: [
          "/** Extracts the semantic token stream used to hash a code unit. */",
          "export function tokenStream(source: string) {",
          "  return source.trim();",
          "}",
        ].join("\n"),
      },
    ]);

    expect(
      result.units.find(({ name }) => name === "tokenStream"),
    ).toMatchObject({
      startLine: 1,
      endLine: 4,
      signature: "export function tokenStream(source: string)",
      source: [
        "/** Extracts the semantic token stream used to hash a code unit. */",
        "export function tokenStream(source: string) {",
        "  return source.trim();",
        "}",
      ].join("\n"),
    });
  });

  it("does not attach an ordinary block comment to a declaration unit", () => {
    const result = analyzeFiles([
      {
        path: "hash.ts",
        content: [
          "/* This describes the module rather than the declaration. */",
          "function tokenStream(source: string) {",
          "  return source.trim();",
          "}",
        ].join("\n"),
      },
    ]);

    expect(
      result.units.find(({ name }) => name === "tokenStream"),
    ).toMatchObject({
      startLine: 2,
      source: expect.not.stringContaining("describes the module"),
    });
  });

  it("keeps adjacent exported TSX functions in separate review units", () => {
    const result = analyzeFiles([
      {
        path: "indicator.tsx",
        content: [
          "/** Renders the current shortcut sequence. */",
          "export function ShortcutSequenceIndicator() {",
          "  return (",
          '    <div className="panel">',
          '      <span>{true ? `Ready` : "Waiting"}</span>',
          "    </div>",
          "  );",
          "}",
          "/** Renders the command palette. */",
          "export function CommandCenter() { return null; }",
        ].join("\n"),
      },
    ]);

    expect(
      result.units.find(({ name }) => name === "ShortcutSequenceIndicator"),
    ).toMatchObject({ startLine: 1, endLine: 8 });
    expect(
      result.units.find(({ name }) => name === "CommandCenter"),
    ).toMatchObject({ startLine: 9, endLine: 10 });
  });

  it("still extracts exported and module-level constants", () => {
    const result = analyzeFiles([
      {
        path: "config.ts",
        content: [
          "export const PUBLIC_LIMIT = 10;",
          "const INTERNAL_LIMIT = 5;",
        ].join("\n"),
      },
    ]);

    const constants = result.units
      .filter(({ kind }) => kind === "constant")
      .map(({ name }) => name);
    expect(constants).toHaveLength(2);
    expect(constants).toEqual(
      expect.arrayContaining(["PUBLIC_LIMIT", "INTERNAL_LIMIT"]),
    );
  });

  it("supports Python and revisits changed review documentation", () => {
    const before = analyzeFiles([
      { path: "math.py", content: "def total(n):\n    return n + 1\n" },
    ]).units;
    const after = analyzeFiles([
      {
        path: "math.py",
        content: "def total(n):\n    # explanation\n    return n + 1\n",
      },
    ]).units;
    expect(before).toHaveLength(2);
    expect(
      reconcileSignOffs(before, after).every(
        ({ requiresReview }) => requiresReview,
      ),
    ).toBe(true);
  });

  it("invalidates a sign-off when executable semantics change", () => {
    const before = analyzeFiles([
      {
        path: "math.ts",
        content: "function total(n: number) { return n + 1 }",
      },
    ]).units;
    const after = analyzeFiles([
      {
        path: "math.ts",
        content: "function total(n: number) { return n + 2 }",
      },
    ]).units;
    expect(reconcileSignOffs(before, after)[0]?.requiresReview).toBe(true);
  });

  it("preserves meaningful whitespace and comment markers inside literals", () => {
    const before = analyzeFiles([
      {
        path: "message.ts",
        content: 'const message = "review // ready";',
      },
    ]).units;
    const after = analyzeFiles([
      {
        path: "message.ts",
        content: 'const message = "review  // ready";',
      },
    ]).units;

    expect(
      reconcileSignOffs(before, after).every(
        ({ requiresReview }) => requiresReview,
      ),
    ).toBe(true);
  });

  it("ignores formatting-only trivia outside syntax tokens", () => {
    const before = analyzeFiles([
      { path: "math.ts", content: "const total=(value:number)=>value+1;" },
    ]).units;
    const after = analyzeFiles([
      {
        path: "math.ts",
        content: "const total = (value: number) => value + 1;",
      },
    ]).units;

    expect(
      reconcileSignOffs(before, after).every(
        ({ requiresReview }) => !requiresReview,
      ),
    ).toBe(true);
  });

  it("keeps unchanged callers signed off when a dependency changes", () => {
    const before = analyzeFiles([
      {
        path: "math.ts",
        content:
          "function double(n: number) { return n * 2 }\nfunction total(n: number) { return double(n) + 1 }",
      },
    ]).units;
    const after = analyzeFiles([
      {
        path: "math.ts",
        content:
          "function double(n: number) { return n * 3 }\nfunction total(n: number) { return double(n) + 1 }",
      },
    ]).units;
    const impact = reconcileSignOffs(before, after);
    expect(
      impact.find(({ unit }) => unit.name === "double")?.requiresReview,
    ).toBe(true);
    expect(
      impact.find(({ unit }) => unit.name === "total")?.requiresReview,
    ).toBe(false);
  });

  it("keeps unchanged consumers signed off when a constant changes", () => {
    const before = analyzeFiles([
      {
        path: "retry.ts",
        content:
          "const MAX_RETRIES = 3;\nfunction shouldRetry(attempt: number) { return attempt < MAX_RETRIES }",
      },
    ]).units;
    const after = analyzeFiles([
      {
        path: "retry.ts",
        content:
          "const MAX_RETRIES = 5;\nfunction shouldRetry(attempt: number) { return attempt < MAX_RETRIES }",
      },
    ]).units;

    const impact = reconcileSignOffs(before, after);
    expect(
      impact.find(({ unit }) => unit.name === "shouldRetry")?.requiresReview,
    ).toBe(false);
  });

  it("resolves uniquely named dependencies across files", () => {
    const result = analyzeFiles([
      {
        path: "utils.ts",
        content:
          "export function normalize(value: string) { return value.trim() }",
      },
      {
        path: "service.ts",
        content:
          "export function save(value: string) { return normalize(value) }",
      },
    ]);
    const normalize = result.units.find(({ name }) => name === "normalize");
    const save = result.units.find(({ name }) => name === "save");
    expect(save?.dependencies).toContain(normalize?.stableKey);
    expect(save?.reviewOrder).toBeGreaterThan(normalize?.reviewOrder ?? -1);
  });

  it("does not let a deleted tsconfig map current imports", () => {
    const result = analyzeFiles([
      {
        path: "tsconfig.json",
        content: JSON.stringify({
          compilerOptions: { paths: { "@/*": ["./legacy/*"] } },
        }),
        changeType: "deleted",
      },
      {
        path: "legacy/lib/toast.ts",
        content: "export function toast() { return 'old' }",
      },
      {
        path: "src/lib/toast.ts",
        content: "export function toast() { return 'new' }",
      },
      {
        path: "app.ts",
        content: [
          'import { toast } from "@/lib/toast";',
          "export function show() { return toast() }",
        ].join("\n"),
      },
    ]);
    const stale = result.units.find(
      ({ path, name }) => path === "legacy/lib/toast.ts" && name === "toast",
    );
    const show = result.units.find(({ name }) => name === "show");

    expect(show?.dependencies).not.toContain(stale?.stableKey);
  });

  it("resolves aliased imports even when exported names are duplicated", () => {
    const result = analyzeFiles([
      {
        path: "first/normalize.ts",
        content:
          "export function normalize(value: string) { return value.trim() }",
      },
      {
        path: "second/normalize.ts",
        content:
          "export function normalize(value: string) { return value.toLowerCase() }",
      },
      {
        path: "service.ts",
        content: [
          'import { normalize as clean } from "./first/normalize";',
          "export function save(value: string) { return clean(value) }",
        ].join("\n"),
      },
    ]);
    const firstNormalize = result.units.find(
      ({ path, name }) => path === "first/normalize.ts" && name === "normalize",
    );
    const save = result.units.find(({ name }) => name === "save");

    expect(save?.dependencies).toContain(firstNormalize?.stableKey);
  });

  it("stores one dependency edge when multiple imports resolve to one unit", () => {
    const result = analyzeFiles([
      {
        path: "normalize.ts",
        content:
          "export function normalize(value: string) { return value.trim() }",
      },
      {
        path: "service.ts",
        content: [
          'import { normalize, normalize as clean } from "./normalize";',
          "export function save(value: string) { return normalize(clean(value)) }",
        ].join("\n"),
      },
    ]);
    const normalize = result.units.find(
      ({ path, name }) => path === "normalize.ts" && name === "normalize",
    );
    const save = result.units.find(({ name }) => name === "save");

    expect(
      save?.dependencies.filter(
        (dependency) => dependency === normalize?.stableKey,
      ),
    ).toHaveLength(1);
  });

  it("resolves Python import aliases", () => {
    const result = analyzeFiles([
      {
        path: "utils.py",
        content: "def normalize(value):\n    return value.strip()\n",
      },
      {
        path: "service.py",
        content:
          "from utils import normalize as clean\n\ndef save(value):\n    return clean(value)\n",
      },
    ]);
    const normalize = result.units.find(
      ({ path, name }) => path === "utils.py" && name === "normalize",
    );
    const save = result.units.find(({ name }) => name === "save");

    expect(save?.dependencies).toContain(normalize?.stableKey);
  });

  it("does not create self-dependencies from declaration signatures", () => {
    const unit = analyzeFiles([
      {
        path: "math.ts",
        content: "export function double(n: number) { return n * 2 }",
      },
    ]).units.find(({ kind }) => kind === "function");

    expect(unit?.dependencies).toEqual([]);
    expect(unit?.depth).toBe(0);
  });

  it("uses scoped stable keys for methods with the same name", () => {
    const result = analyzeFiles([
      {
        path: "services.ts",
        content: [
          "class UserService { save() { return true } }",
          "class TeamService { save() { return false } }",
        ].join("\n"),
      },
    ]);
    const saveMethods = result.units.filter(({ name }) => name === "save");

    expect(saveMethods).toHaveLength(2);
    expect(new Set(saveMethods.map(({ stableKey }) => stableKey)).size).toBe(2);
    expect(saveMethods.map(({ stableKey }) => stableKey)).toEqual(
      expect.arrayContaining([
        "services.ts:method:UserService.save",
        "services.ts:method:TeamService.save",
      ]),
    );
  });

  it("gives TypeScript overload declarations collision-free identities", () => {
    const result = analyzeFiles([
      {
        path: "format.ts",
        content: [
          "function format(value: string): string;",
          "function format(value: number): string;",
          "function format(value: string | number) { return String(value) }",
        ].join("\n"),
      },
    ]);
    const overloads = result.units.filter(
      ({ name, kind }) => name === "format" && kind === "function",
    );

    expect(overloads).toHaveLength(3);
    expect(new Set(overloads.map(({ stableKey }) => stableKey)).size).toBe(3);
  });

  it("keeps unchanged former callers signed off when a dependency is deleted", () => {
    const before = analyzeFiles([
      {
        path: "math.ts",
        content: [
          "function double(n: number) { return n * 2 }",
          "function total(n: number) { return double(n) + 1 }",
        ].join("\n"),
      },
    ]).units;
    const after = analyzeFiles([
      {
        path: "math.ts",
        content: "function total(n: number) { return double(n) + 1 }",
      },
    ]).units;

    expect(
      reconcileSignOffs(before, after).find(({ unit }) => unit.name === "total")
        ?.requiresReview,
    ).toBe(false);
  });

  it("classifies Python class members as methods", () => {
    const result = analyzeFiles([
      {
        path: "service.py",
        content: "class Service:\n    def save(self):\n        return True\n",
      },
    ]);

    expect(result.units.find(({ name }) => name === "save")).toMatchObject({
      kind: "method",
      stableKey: "service.py:method:Service.save",
    });
  });

  it("makes module-level changes reviewable after their declarations", () => {
    const before = analyzeFiles([
      {
        path: "bootstrap.ts",
        content:
          "const port = 3000;\nfunction start() { return port }\nstart();",
      },
    ]).units;
    const after = analyzeFiles([
      {
        path: "bootstrap.ts",
        content:
          "const port = 3000;\nfunction start() { return port }\nstart();\nconsole.log('ready');",
      },
    ]).units;
    const impact = reconcileSignOffs(before, after);

    expect(
      impact.find(({ unit }) => unit.kind === "constant")?.requiresReview,
    ).toBe(false);
    expect(
      impact.find(({ unit }) => unit.kind === "function")?.requiresReview,
    ).toBe(false);
    expect(
      impact.find(({ unit }) => unit.kind === "module")?.requiresReview,
    ).toBe(true);
    expect(after.find(({ kind }) => kind === "module")).toMatchObject({
      name: "Module statements",
      startLine: 3,
      source: expect.stringContaining("console.log('ready')"),
    });
    expect(after.filter(({ kind }) => kind !== "file").at(-1)?.kind).toBe(
      "module",
    );
  });

  it("never carries sign-offs when unchanged source is deleted", () => {
    const before = analyzeFiles([
      {
        path: "legacy.ts",
        content: "export function legacy() { return true }",
        changeType: "modified",
      },
    ]).units;
    const after = analyzeFiles([
      {
        path: "legacy.ts",
        content: "export function legacy() { return true }",
        changeType: "deleted",
      },
    ]).units;

    expect(
      reconcileSignOffs(before, after).every(
        ({ requiresReview }) => requiresReview,
      ),
    ).toBe(true);
    expect(after.every(({ changeType }) => changeType === "deleted")).toBe(
      true,
    );
  });

  it("retains base-revision file context without duplicating every symbol", () => {
    const current = "export const total = () => 2;";
    const previous = "export const total = () => 1;";
    const result = analyzeFiles([
      {
        path: "total.ts",
        content: current,
        previousContent: previous,
      },
    ]);

    expect(
      result.units.find(({ kind }) => kind === "file")?.previousSource,
    ).toBe(previous);
    expect(
      result.units.find(({ kind }) => kind !== "file")?.previousSource,
    ).toBeUndefined();
  });

  it("only creates sign-off units for declarations changed by the pull request", () => {
    const previous = `import { z } from "zod";
/** Global travel accepts only the target sector. */
export const startGlobalMoveSchema = z.object({ sector: z.number() }).strict();
export const quickTravelSchema = z.object({ sector: z.number() });`;
    const current = `import { z } from "zod";
/** Global travel also accepts the previously observed sector. */
export const startGlobalMoveSchema = z
  .object({ sector: z.number(), currentSector: z.number().optional() })
  .strict().transform(({ sector }) => ({ sector }));
export const quickTravelSchema = z.object({ sector: z.number() });`;
    const result = analyzeFiles([
      {
        path: "app/src/validators/travel.ts",
        content: current,
        previousContent: previous,
        changeType: "modified",
      },
    ]);
    const reviewable = result.units.filter(({ kind }) => kind !== "file");

    const schemaUnits = reviewable.filter(
      ({ name }) => name === "startGlobalMoveSchema",
    );
    expect(schemaUnits).toHaveLength(1);
    expect(schemaUnits[0]).toMatchObject({
      changeType: "modified",
      kind: "constant",
    });
    expect(schemaUnits[0]?.previousSource).toContain(
      "Global travel accepts only the target sector",
    );
    expect(schemaUnits[0]?.source).toContain(
      "Global travel also accepts the previously observed sector",
    );
    expect(reviewable.some(({ name }) => name === "quickTravelSchema")).toBe(
      false,
    );
    expect(result.units.find(({ kind }) => kind === "file")?.source).toContain(
      "quickTravelSchema",
    );
  });

  it.each([
    {
      language: "TypeScript",
      path: "service.ts",
      previous: "export function oldName() { return 1; }",
      current: "export function newName() { return 2; }",
      name: "newName",
    },
    {
      language: "Python",
      path: "service.py",
      previous: "def old_name():\n    return 1",
      current: "def new_name():\n    return 2",
      name: "new_name",
    },
  ])(
    "pairs a renamed $language declaration as one modified unit",
    ({ path, previous, current, name }) => {
      const result = analyzeFiles([
        {
          path,
          content: current,
          previousContent: previous,
          changeType: "modified",
        },
      ]);
      const reviewable = result.units.filter(({ kind }) => kind !== "file");

      expect(reviewable).toHaveLength(1);
      expect(reviewable[0]).toMatchObject({
        name,
        changeType: "modified",
        previousSource: previous,
      });
    },
  );

  it("asks for no sign-off when a file only moved", () => {
    const content = [
      'import type { Metadata } from "next";',
      "",
      'export const metadata: Metadata = { title: "Academy" };',
      "",
      "export default function Layout({ children }: { children: React.ReactNode }) {",
      "  return children;",
      "}",
    ].join("\n");
    const result = analyzeFiles([
      {
        path: "app/src/app/[shell]/academy/layout.tsx",
        previousPath: "app/src/app/academy/layout.tsx",
        content,
        previousContent: content,
        changeType: "renamed",
      },
    ]);

    expect(result.units.filter(({ kind }) => kind !== "file")).toEqual([]);
    expect(result.units.find(({ kind }) => kind === "file")).toMatchObject({
      path: "app/src/app/[shell]/academy/layout.tsx",
      changeType: "renamed",
      changedLineCount: 0,
    });
  });

  it("reviews only the edits inside a moved file", () => {
    const previous = [
      'import { Board } from "@/components/Board";',
      "",
      'export const metadata = { title: "Admin" };',
      "",
      "export default function AdminBuilding() {",
      '  return <Board title="Admin Building" />;',
      "}",
    ].join("\n");
    const current = previous.replace(
      '"@/components/Board"',
      '"@/app/[shell]/_components/Board"',
    );
    const result = analyzeFiles([
      {
        path: "app/src/app/[shell]/adminbuilding/page.tsx",
        previousPath: "app/src/app/adminbuilding/page.tsx",
        content: current,
        previousContent: previous,
        changeType: "renamed",
      },
    ]);
    const reviewable = result.units.filter(({ kind }) => kind !== "file");

    expect(reviewable).toHaveLength(1);
    expect(reviewable[0]).toMatchObject({
      changeType: "modified",
      startLine: 1,
      endLine: 1,
      changedLineCount: 2,
    });
    expect(reviewable[0]?.source).toContain("_components/Board");
    expect(reviewable[0]?.previousSource).toContain("@/components/Board");
  });

  it("keeps generic TypeScript arrow declarations isolated around an insertion", () => {
    const random =
      "export const getRandomElement = <T>(arr?: readonly T[]) => arr?.[0];";
    const membership =
      "export const isInArray = <T, A extends T>(item: T, array: ReadonlyArray<A>): item is A => array.includes(item as A);";
    const common =
      "export const getMostCommonElement = <T extends string>(arr: T[]) => arr[0];";
    const inserted =
      "export const chunkArray = <T>(values: readonly T[], size: number): T[][] => [values.slice(0, size)];";
    const previous = [random, membership, common].join("\n");
    const current = [random, inserted, membership, common].join("\n");
    const result = analyzeFiles([
      {
        path: "app/src/utils/array.ts",
        content: current,
        previousContent: previous,
        changeType: "modified",
      },
    ]);
    const reviewable = result.units.filter(({ kind }) => kind !== "file");

    expect(reviewable).toHaveLength(1);
    expect(reviewable[0]).toMatchObject({
      name: "chunkArray",
      kind: "function",
      changeType: "added",
      startLine: 2,
      endLine: 2,
    });
    expect(reviewable[0]?.source).toContain("export const chunkArray");
    expect(reviewable[0]?.source).not.toContain("getRandomElement");
    expect(reviewable[0]?.source).not.toContain("isInArray");
    expect(reviewable[0]?.source).not.toContain("getMostCommonElement");
  });

  it("marks a declaration absent from the base revision as entirely added", () => {
    const previous = [
      "export const existing = () => true;",
      "export const after = () => false;",
    ].join("\n");
    const addedFunction = `/** Checks the shared limiter. */
export async function checkProcedureRateLimit(path: string) {
  try {
    return await limit(path);
  } catch {
    return true;
  }
}`;
    const current = [
      "export const existing = () => true;",
      addedFunction,
      "export const after = () => false;",
    ].join("\n");
    const result = analyzeFiles([
      {
        path: "src/server/api/trpc.ts",
        content: current,
        previousContent: previous,
        changeType: "modified",
      },
    ]);

    expect(
      result.units.find(({ name }) => name === "checkProcedureRateLimit"),
    ).toMatchObject({
      changeType: "added",
      previousSource: undefined,
      source: addedFunction,
    });
  });

  it("does not invent deleted units when an earlier addition only shifts unchanged code", () => {
    const unchangedFunction = `/** Checks if an item is in the array. */
export const isInArray = <T, A extends T>(
  item: T,
  array: ReadonlyArray<A>,
): item is A => {
  return array.includes(item as A);
};`;
    const previous = [
      "export const existing = () => true;",
      unchangedFunction,
      "export const after = () => false;",
    ].join("\n\n");
    const addedFunction = `/** Splits an array into bounded batches. */
export const chunkArray = <T>(values: readonly T[], batchSize: number): T[][] => {
  const batches: T[][] = [];
  return batches;
};`;
    const current = [
      "export const existing = () => true;",
      addedFunction,
      unchangedFunction,
      "export const after = () => false;",
    ].join("\n\n");

    const result = analyzeFiles([
      {
        path: "src/utils/array.ts",
        content: current,
        previousContent: previous,
        changeType: "modified",
      },
    ]);
    const reviewable = result.units.filter(({ kind }) => kind !== "file");

    expect(reviewable.map(({ name }) => name)).toEqual(["chunkArray"]);
    expect(reviewable.find(({ name }) => name === "chunkArray")).toMatchObject({
      changeType: "added",
    });
  });

  it("folds a changed import into the logical unit that uses it", () => {
    const previous = [
      'import { procedure } from "./trpc";',
      "export const route = procedure.query(() => true);",
    ].join("\n");
    const current = [
      'import { procedure, rateLimit } from "./trpc";',
      "export const route = procedure.use(rateLimit).query(() => true);",
    ].join("\n");
    const result = analyzeFiles([
      {
        path: "route.ts",
        content: current,
        previousContent: previous,
        changeType: "modified",
      },
    ]);
    const reviewable = result.units.filter(({ kind }) => kind !== "file");

    expect(reviewable).toMatchObject([
      {
        name: "route",
        source:
          "export const route = procedure.use(rateLimit).query(() => true);",
      },
    ]);
    expect(reviewable.some(({ name }) => name.startsWith("Changed "))).toBe(
      false,
    );
  });

  it("folds a changed brace terminator into the construct it closes", () => {
    /** Builds a spec whose suite terminator keeps or drops its semicolon. */
    const spec = (semicolon: boolean, expected: number) =>
      [
        'describe("cart totals", () => {',
        '  it("adds line items", () => {',
        `    expect(total(seed)).toBe(${expected});`,
        "  });",
        semicolon ? "});" : "})",
      ].join("\n");
    const result = analyzeFiles([
      {
        path: "cart.test.ts",
        content: spec(false, 6),
        previousContent: spec(true, 5),
        changeType: "modified",
      },
    ]);
    const reviewable = result.units.filter(({ kind }) => kind !== "file");

    expect(reviewable).toMatchObject([
      { name: "cart totals › adds line items", kind: "test" },
    ]);
    expect(reviewable.some(({ source }) => source.trim() === "})")).toBe(false);
  });

  it("folds a changed keyword terminator into the construct it closes", () => {
    /** Builds a spec whose outer terminator is indented or flush. */
    const spec = (indented: boolean, expected: number) =>
      [
        "RSpec.describe Basket do",
        '  it "adds items" do',
        `    expect(basket.total).to eq(${expected})`,
        "  end",
        indented ? "  end" : "end",
      ].join("\n");
    const result = analyzeFiles([
      {
        path: "basket_spec.rb",
        content: spec(false, 6),
        previousContent: spec(true, 5),
        changeType: "modified",
      },
    ]);
    const reviewable = result.units.filter(({ kind }) => kind !== "file");

    expect(reviewable).toMatchObject([
      { name: "Basket › adds items", kind: "test" },
    ]);
    expect(reviewable.some(({ source }) => source.trim() === "end")).toBe(
      false,
    );
  });

  it("never leads a file with a changed composite literal terminator", () => {
    /** Builds a table test whose literal terminator keeps or drops a semicolon. */
    const table = (semicolon: boolean, expected: number) =>
      [
        "package cart",
        "",
        "var cases = []int{",
        "\t1,",
        semicolon ? "};" : "}",
        "",
        "func TestAdd(t *testing.T) {",
        `\tif add(1, 2) != ${expected} {`,
        '\t\tt.Fatal("bad")',
        "\t}",
        "}",
      ].join("\n");
    const result = analyzeFiles([
      {
        path: "cart_test.go",
        content: table(false, 4),
        previousContent: table(true, 3),
        changeType: "modified",
      },
    ]);
    const reviewable = result.units.filter(({ kind }) => kind !== "file");

    expect(reviewable).toMatchObject([{ name: "TestAdd", reviewOrder: 0 }]);
  });

  it("does not assign a trailing comment to the next declaration", () => {
    const units = analyzeFiles([
      {
        path: "helpers.ts",
        changeType: "added",
        content:
          "function previous() {} // previous note\nfunction next() {}\n",
      },
    ]).units;
    const next = units.find(({ name }) => name === "next");
    expect(next?.source).toBe("function next() {}");
    expect(next?.startLine).toBe(2);
  });

  it.each([
    "/// Formal\n// Ordinary\n\n",
    "// Earlier ordinary\n\n/// Formal\n\n",
  ])("applies blank-line boundaries to each comment group: %s", (comments) => {
    const units = analyzeFiles([
      {
        path: "helpers.ts",
        changeType: "added",
        content: `${comments}function next() {}\n`,
      },
    ]).units;
    const next = units.find(({ name }) => name === "next");
    expect(next?.source).not.toContain("ordinary");
    expect(next?.source).not.toContain("Ordinary");
    if (comments.startsWith("// Earlier"))
      expect(next?.source).toContain("/// Formal");
    else expect(next?.source).toBe("function next() {}");
  });

  it("reviews an ordinary comment with the declaration it introduces", () => {
    const content = [
      "// Group up to four prepared source slides per outline request.",
      "// Larger groups risk split retries.",
      "const PREPARED_OUTLINE_BATCH_SIZE = 4;",
      "// Run at most two outline groups concurrently.",
      "const PREPARED_OUTLINE_CONCURRENCY = 2;",
      "// Cap output tokens for each outline group.",
      "const PREPARED_OUTLINE_MAX_OUTPUT_TOKENS = 800;",
      "",
      "// These knobs are independent of the batch size.",
      "",
      "const PREPARED_SLIDE_CONCURRENCY = 3;",
      "",
    ].join("\n");
    const units = analyzeFiles([
      { path: "outline.ts", content, changeType: "added" },
    ]).units.filter(({ kind }) => kind !== "file");
    const byName = new Map(units.map((unit) => [unit.name, unit]));
    const batch = byName.get("PREPARED_OUTLINE_BATCH_SIZE");
    const outline = byName.get("PREPARED_OUTLINE_CONCURRENCY");
    const tokens = byName.get("PREPARED_OUTLINE_MAX_OUTPUT_TOKENS");
    const slides = byName.get("PREPARED_SLIDE_CONCURRENCY");

    // The banner opens where the unit starts, so a comment left above that
    // line is read as part of the previous unit.
    expect(batch).toMatchObject({ startLine: 1 });
    expect(batch?.source).toContain("Larger groups risk split retries.");
    expect(batch?.source).not.toContain("Run at most two");
    expect(outline).toMatchObject({ startLine: 4 });
    expect(outline?.source).toContain(
      "Run at most two outline groups concurrently.",
    );
    expect(outline?.source).not.toContain("Group up to four");
    expect(outline?.source).not.toContain("Cap output tokens");
    expect(tokens?.source).toContain(
      "Cap output tokens for each outline group.",
    );
    expect(tokens?.source).not.toContain("Run at most two");
    expect(slides?.source).toContain("PREPARED_SLIDE_CONCURRENCY");
    expect(slides?.source).not.toContain("independent of the batch");
  });

  it("keeps a rewritten line comment on the constant it documents", () => {
    /** Builds the same constants with one note above each. */
    const source = (batchNote: string, concurrencyNote: string) =>
      [
        `// ${batchNote}`,
        "const PREPARED_OUTLINE_BATCH_SIZE = 4;",
        `// ${concurrencyNote}`,
        "const PREPARED_OUTLINE_CONCURRENCY = 2;",
        "",
      ].join("\n");
    const units = analyzeFiles([
      {
        path: "outline.ts",
        content: source(
          "Group up to four prepared source slides.",
          "Run at most two outline groups.",
        ),
        previousContent: source("Old batch note.", "Old concurrency note."),
        changeType: "modified",
      },
    ]).units.filter(({ kind }) => kind !== "file");

    expect(units.map(({ name }) => name).sort()).toEqual([
      "PREPARED_OUTLINE_BATCH_SIZE",
      "PREPARED_OUTLINE_CONCURRENCY",
    ]);
    const batch = units.find(
      (unit) => unit.name === "PREPARED_OUTLINE_BATCH_SIZE",
    );
    expect(batch?.source).toContain("Group up to four prepared source slides.");
    expect(batch?.source).not.toContain("Run at most two");
    expect(batch?.previousSource).toContain("Old batch note.");
    expect(batch?.previousSource).not.toContain("Old concurrency note.");
  });

  it("titles a mixed terminator hunk by the statement it changed", () => {
    /** Builds a spec whose terminator and trailing statement change together. */
    const spec = (semicolon: boolean, expected: number, format: string) =>
      [
        'describe("cart totals", () => {',
        '  it("adds line items", () => {',
        `    expect(total(seed)).toBe(${expected});`,
        "  });",
        semicolon ? "});" : "})",
        `configureReporter("${format}");`,
      ].join("\n");
    const result = analyzeFiles([
      {
        path: "reporter.test.ts",
        content: spec(false, 6, "xml"),
        previousContent: spec(true, 5, "json"),
        changeType: "modified",
      },
    ]);
    const reviewable = result.units.filter(({ kind }) => kind !== "file");

    // The statement stands on its own card: whichever extractor claims it, the
    // terminator that preceded it must not be glued to the change under review.
    expect(reviewable).toMatchObject([
      { name: "cart totals › adds line items" },
      { source: 'configureReporter("xml");' },
    ]);
  });

  it("keeps a terminator-only diff reviewable when nothing can absorb it", () => {
    /** Builds a spec whose only revision is the suite terminator itself. */
    const spec = (semicolon: boolean) =>
      [
        'describe("cart totals", () => {',
        '  it("adds line items", () => {',
        "    expect(total(seed)).toBe(5);",
        "  });",
        semicolon ? "});" : "})",
      ].join("\n");
    const result = analyzeFiles([
      {
        path: "terminator.test.ts",
        content: spec(false),
        previousContent: spec(true),
        changeType: "modified",
      },
    ]);
    const reviewable = result.units.filter(({ kind }) => kind !== "file");

    expect(reviewable).toMatchObject([
      { name: "Changed line 5", source: "})" },
    ]);
  });

  it.each([
    {
      what: "a file-level directive",
      previousContent: "export const x = 1;\n",
      content: '"use client";\n\nexport const x = 1;\n',
      path: "page.ts",
      name: '"use client";',
    },
    {
      what: "a preprocessor branch",
      previousContent: "int total(void) {\n  return 1;\n}\n",
      content:
        "#ifdef DEBUG\n#include <stdio.h>\n#endif\nint total(void) {\n  return 1;\n}\n",
      path: "total.c",
      name: "#ifdef DEBUG",
    },
  ])("names a change no declaration claimed after $what", (fixture) => {
    // "Changed lines 1–2" says where to look and never what is being decided.
    const reviewable = analyzeFiles([
      { ...fixture, changeType: "modified" },
    ]).units.filter(({ kind }) => kind !== "file");

    expect(reviewable).toHaveLength(1);
    expect(reviewable[0]?.name).toBe(fixture.name);
  });

  it("falls back to the line span when a change carries no words", () => {
    const reviewable = analyzeFiles([
      {
        path: "shape.ts",
        previousContent: "const shape = [\n  1,\n];\nrun();\n",
        content: "const shape = [\n  1,\n  ,\n];\nrun();\n",
        changeType: "modified",
      },
    ]).units.filter(({ kind }) => kind !== "file");

    expect(reviewable.length).toBeGreaterThan(0);
    expect(reviewable.every(({ name }) => name.trim().length > 0)).toBe(true);
  });

  it("pairs a rewritten import as one modified change unit", () => {
    const previous = [
      'import NotFoundPage from "@/app/[...not-found]/page";',
      'import { FORUM_MIN_LEVEL } from "@/drizzle/constants";',
      "export function Page() { return NotFoundPage({}); }",
    ].join("\n");
    const current = [
      'import NotFoundPage from "@/components/layout/NotFoundPage";',
      'import { FORUM_MIN_LEVEL } from "@/drizzle/constants";',
      "export function Page() { return NotFoundPage({}); }",
    ].join("\n");
    const result = analyzeFiles([
      {
        path: "page.tsx",
        content: current,
        previousContent: previous,
        changeType: "modified",
      },
    ]);
    const reviewable = result.units.filter(({ kind }) => kind !== "file");

    expect(reviewable).toMatchObject([
      {
        // A fragment is named after the code it holds, so a reviewer reads
        // what changed rather than where it sits.
        name: 'import NotFoundPage from "@/components/layout/NotFoundPage";',
        changeType: "modified",
        source: 'import NotFoundPage from "@/components/layout/NotFoundPage";',
        previousSource: 'import NotFoundPage from "@/app/[...not-found]/page";',
      },
    ]);
  });

  it("focuses an oversized router on the changed property", () => {
    const padding = Array.from(
      { length: 125 },
      (_, index) => `  route${index}: procedure.query(() => ${index}),`,
    );
    /** Builds the same oversized router with optional changed middleware. */
    const router = (rateLimited: boolean) =>
      [
        rateLimited
          ? 'import { procedure, rateLimit } from "./trpc";'
          : 'import { procedure } from "./trpc";',
        "",
        "export const itemRouter = createRouter({",
        ...padding,
        "  // Split item stack",
        "  splitStack: procedure",
        ...(rateLimited ? ["    .use(rateLimit)"] : []),
        "    .query(() => true),",
        "});",
      ].join("\n");
    const result = analyzeFiles([
      {
        path: "item.ts",
        content: router(true),
        previousContent: router(false),
        changeType: "modified",
      },
    ]);
    const reviewable = result.units.filter(({ kind }) => kind !== "file");

    expect(reviewable).toHaveLength(1);
    expect(reviewable[0]).toMatchObject({
      name: "itemRouter › splitStack",
      kind: "method",
      changeType: "modified",
    });
    expect(reviewable[0]?.source).toContain("// Split item stack");
    expect(reviewable[0]?.source).toContain(".use(rateLimit)");
    expect(reviewable[0]?.source).not.toContain("route124");
  });

  /** Builds a declaration followed by one optional top-level statement. */
  const withTrailingStatement = (statement?: string) =>
    [
      "export function keep() {",
      "  return 1;",
      "}",
      ...(statement ? [statement] : []),
      "",
    ].join("\n");

  it.each(["endpoint;", "ending;", "endless;"])(
    "keeps the module card when a lone %s follows a declaration",
    (statement) => {
      // Matching terminators with an `end` prefix also matched these, so the
      // sweep trimmed the line away as block chrome and the change came back
      // as an anonymous fragment.
      const reviewable = analyzeFiles([
        {
          path: "boot.ts",
          content: withTrailingStatement(statement),
          previousContent: withTrailingStatement(),
          changeType: "modified",
        },
      ]).units.filter(({ kind }) => kind !== "file");

      expect(reviewable).toHaveLength(1);
      expect(reviewable[0]?.name).toBe("Module statements");
    },
  );

  it("still drops a line that only closes a block", () => {
    const reviewable = analyzeFiles([
      {
        path: "boot.ts",
        content: withTrailingStatement("end;"),
        previousContent: withTrailingStatement(),
        changeType: "modified",
      },
    ]).units.filter(({ kind }) => kind !== "file");

    expect(reviewable[0]?.name).not.toBe("Module statements");
  });

  it("reads the fields of a command table with the table", () => {
    const padding = Array.from(
      { length: 120 },
      (_, index) =>
        `  { id: "cmd-${index}", label: "Command ${index}", onSelect: () => run(${index}) },`,
    );
    /** Builds the same oversized command table with an optional extra entry. */
    const table = (extended: boolean) =>
      [
        "export const commands = [",
        ...padding,
        ...(extended
          ? [
              "  {",
              '    id: "reveal-below",',
              '    label: "Show more lines below",',
              '    description: "Reveal the source that follows",',
              "    shortcut: shortcuts.revealBelow,",
              "    disabled: !visible || after >= availableAfter,",
              "    onSelect: revealBelow,",
              "  },",
            ]
          : []),
        "];",
      ].join("\n");
    const reviewable = analyzeFiles([
      {
        path: "commands.ts",
        content: table(true),
        previousContent: table(false),
        changeType: "modified",
      },
    ]).units.filter(({ kind }) => kind !== "file");

    // Every key of the new entry is one decision — the command — so a card per
    // key asks for the same sign-off seven times over.
    expect(reviewable).toHaveLength(1);
    expect(reviewable[0]).toMatchObject({ name: "commands" });
    expect(reviewable[0]?.source).toContain('id: "reveal-below"');
  });

  it("still focuses an oversized table on a key that carries behaviour", () => {
    const padding = Array.from(
      { length: 125 },
      (_, index) => `  route${index}: procedure.query(() => ${index}),`,
    );
    /** Builds the same oversized router with an optional changed handler. */
    const router = (guarded: boolean) =>
      [
        "export const itemRouter = createRouter({",
        ...padding,
        "  splitStack: procedure",
        ...(guarded ? ["    .use(rateLimit)"] : []),
        "    .query(() => true),",
        "});",
      ].join("\n");
    const reviewable = analyzeFiles([
      {
        path: "item.ts",
        content: router(true),
        previousContent: router(false),
        changeType: "modified",
      },
    ]).units.filter(({ kind }) => kind !== "file");

    // The handler is two calls deep inside the value, which is where a router
    // and a resolver usually put it.
    expect(reviewable).toHaveLength(1);
    expect(reviewable[0]).toMatchObject({
      name: "itemRouter › splitStack",
      kind: "method",
    });
  });

  it("focuses an oversized component on its changed hook", () => {
    const padding = Array.from(
      { length: 125 },
      (_, index) => `  const value${index} = ${index};`,
    );
    /** Builds the same oversized component with optional authentication logic. */
    const component = (authenticated: boolean) =>
      [
        "export const Conversation = () => {",
        ...padding,
        "  // Send typing indicator when user types",
        "  useEffect(() => {",
        ...(authenticated ? ["    if (!userId) return;"] : []),
        "    sendTypingIndicator();",
        authenticated
          ? "  }, [sendTypingIndicator, userId]);"
          : "  }, [sendTypingIndicator]);",
        "  return null;",
        "};",
      ].join("\n");
    const result = analyzeFiles([
      {
        path: "Conversation.tsx",
        content: component(true),
        previousContent: component(false),
        changeType: "modified",
      },
    ]);
    const reviewable = result.units.filter(({ kind }) => kind !== "file");

    expect(reviewable).toHaveLength(1);
    expect(reviewable[0]).toMatchObject({
      name: "Conversation › useEffect › Send typing indicator when user types",
      kind: "method",
      changeType: "modified",
    });
    expect(reviewable[0]?.source).toContain("if (!userId) return;");
    expect(reviewable[0]?.source).not.toContain("value124");
  });

  it("prefers a changed nested method over its unchanged TypeScript class shell", () => {
    /** Builds a class whose method body changes without changing its shell. */
    const source = (result: string) =>
      [
        "export class Service {",
        `  run() { return ${result}; }`,
        "  untouched() { return true; }",
        "}",
      ].join("\n");
    const result = analyzeFiles([
      {
        path: "service.ts",
        content: source("2"),
        previousContent: source("1"),
        changeType: "modified",
      },
    ]);

    expect(
      result.units
        .filter(({ kind }) => kind !== "file")
        .map(({ name }) => name),
    ).toEqual(["run"]);
  });

  it("keeps changed imports and deleted declarations in explicit coverage units", () => {
    const previous = [
      'import { oldHelper } from "./helper";',
      "export const removed = () => oldHelper();",
      "export const kept = () => 1;",
    ].join("\n");
    const current = [
      'import { newHelper } from "./helper";',
      "export const kept = () => 1;",
    ].join("\n");
    const result = analyzeFiles([
      {
        path: "changes.ts",
        content: current,
        previousContent: previous,
        changeType: "modified",
      },
    ]);
    const reviewable = result.units.filter(({ kind }) => kind !== "file");

    expect(reviewable.some(({ source }) => source.includes("newHelper"))).toBe(
      true,
    );
    expect(
      reviewable.some(
        ({ name, changeType, source }) =>
          name === "removed" &&
          changeType === "deleted" &&
          source.includes("oldHelper"),
      ),
    ).toBe(true);
    expect(reviewable.some(({ name }) => name === "kept")).toBe(false);
  });

  it("invalidates a signed unit when its contextual import target changes", () => {
    const base = [
      'import { safeExec } from "./safe";',
      "export function run(input: string) { return safeExec(input); }",
    ].join("\n");
    /** Builds a PR revision that keeps the body change while retargeting its import. */
    const head = (specifier: string) =>
      [
        `import { safeExec } from "${specifier}";`,
        "export function run(input: string) { return safeExec(input) + '!'; }",
      ].join("\n");
    const before = analyzeFiles([
      {
        path: "runner.ts",
        content: head("./safe"),
        previousContent: base,
        changeType: "modified",
      },
    ]).units;
    const after = analyzeFiles([
      {
        path: "runner.ts",
        content: head("./unsafe"),
        previousContent: base,
        changeType: "modified",
      },
    ]).units;

    expect(
      reconcileSignOffs(before, after).find(({ unit }) => unit.name === "run")
        ?.requiresReview,
    ).toBe(true);
  });

  it("keeps a sign-off when a contextual import is only reformatted", () => {
    const previousContent = [
      'import { safeExec } from "./safe";',
      "export function run(input: string) { return safeExec(input); }",
    ].join("\n");
    const before = analyzeFiles([
      {
        path: "runner.ts",
        previousContent,
        content: [
          'import { safeExec } from "./safe";',
          "export function run(input: string) { return safeExec(input) + '!'; }",
        ].join("\n"),
        changeType: "modified",
      },
    ]).units;
    const after = analyzeFiles([
      {
        path: "runner.ts",
        previousContent,
        content: [
          "import {",
          "  safeExec,",
          '} from "./safe";',
          "export function run(input: string) { return safeExec(input) + '!'; }",
        ].join("\n"),
        changeType: "modified",
      },
    ]).units;

    expect(
      reconcileSignOffs(before, after).find(({ unit }) => unit.name === "run")
        ?.requiresReview,
    ).toBe(false);
  });

  it("keeps an added import-only file in the sign-off path", () => {
    const result = analyzeFiles([
      {
        path: "exports.ts",
        content: 'export { review } from "./review";',
        changeType: "added",
      },
    ]);

    expect(result.units.filter(({ kind }) => kind !== "file")).toMatchObject([
      {
        name: "exports.ts",
        source: 'export { review } from "./review";',
      },
    ]);
  });

  it("reviews documentation-only edits with their declaration", () => {
    const result = analyzeFiles([
      {
        path: "documented.ts",
        previousContent:
          "/** Returns the configured port. */\nexport function port() { return 3666; }",
        content:
          "/** Returns the local ReviewDuck port. */\nexport function port() { return 3666; }",
        changeType: "modified",
      },
    ]);

    expect(result.units.filter(({ kind }) => kind !== "file")).toMatchObject([
      {
        name: "port",
        previousSource: expect.stringContaining("configured port"),
        source: expect.stringContaining("local ReviewDuck port"),
      },
    ]);
  });

  it("keeps unparsed text files in the review as complete file units", () => {
    const result = analyzeFiles([
      {
        path: "config/settings.ini",
        content: "[review]\nenabled=true\nlimit=5",
        changeType: "added",
      },
    ]);

    expect(result.unsupportedFiles).toEqual([]);
    expect(result.units.find(({ kind }) => kind !== "file")).toMatchObject({
      language: "text",
      kind: "module",
      name: "settings.ini",
      source: expect.stringContaining("enabled=true"),
    });
  });

  it("represents binary changes without retaining or displaying their bytes", () => {
    const result = analyzeFiles([
      {
        path: "assets/logo.png",
        content: "\0private-binary-bytes",
        isBinary: true,
        binaryHash: "blob-123",
        changeType: "modified",
      },
    ]);
    const binary = result.units.find(({ kind }) => kind === "binary");

    expect(result.unsupportedFiles).toEqual([]);
    expect(binary).toMatchObject({
      language: "text",
      name: "logo.png",
      source: "Binary file — content is not displayed.",
    });
    expect(
      result.units.every(({ source }) => !source.includes("private")),
    ).toBe(true);
  });

  it("keeps an explicit review-path notice for oversized files", () => {
    const result = analyzeFiles([
      {
        path: "generated/schema.json",
        content: "",
        skipReason: "too_large",
        binaryHash: "revision-7:schema",
        changeType: "modified",
      },
    ]);

    expect(result.unsupportedFiles).toEqual(["generated/schema.json"]);
    expect(result.units.find(({ kind }) => kind !== "file")).toMatchObject({
      language: "text",
      kind: "module",
      source: "File content is too large to display safely.",
    });
  });

  it("bounds aggregate source retained for very large pull requests", () => {
    const files = applySourceBudget(
      [
        { path: "one.ts", content: "12345" },
        { path: "two.ts", content: "67890" },
      ],
      7,
    );

    expect(files[0]?.skipReason).toBeUndefined();
    expect(files[1]).toMatchObject({ content: "", skipReason: "too_large" });
  });
});
