import { describe, expect, it } from "vitest";
import { committableSuggestion, suggestionBlock } from "./suggested-change";

const previousSource = [
  "function load(id) {",
  "  const row = find(id);",
  "  return row.value;",
  "}",
  "",
].join("\n");
const currentSource = [
  "function load(id) {",
  "  const row = find(id);",
  "  if (row) {",
  "    log(row);",
  "  }",
  "  return row.value;",
  "}",
  "",
].join("\n");

/** Builds a suggestion over the guard the reviewed revision adds. */
function suggest(
  overrides: Partial<Parameters<typeof committableSuggestion>[0]> = {},
) {
  return committableSuggestion({
    existingCode: "  if (row) {\n    log(row);\n  }",
    suggestionCode: "  if (!row) return null;",
    startLine: 3,
    endLine: 5,
    currentSource,
    previousSource,
    ...overrides,
  });
}

describe("committableSuggestion", () => {
  it("replaces exactly the quoted lines", () => {
    expect(suggest()).toEqual({
      startLine: 3,
      endLine: 5,
      code: "  if (!row) return null;",
    });
  });

  it("restores the indentation a quote left out", () => {
    expect(
      suggest({
        existingCode: "\nif (row) {\n  log(row);\n}\n",
        suggestionCode: "if (!row) {\n  return null;\n\n}\n",
      })?.code,
    ).toBe("  if (!row) {\n    return null;\n\n  }");
  });

  it("removes indentation a quote added", () => {
    expect(
      suggest({
        existingCode: "      return row.value;",
        suggestionCode: "      return row?.value;",
        startLine: 6,
        endLine: 6,
      })?.code,
    ).toBe("  return row?.value;");
  });

  it("matches files with Windows line endings", () => {
    expect(
      suggest({
        currentSource: currentSource.replaceAll("\n", "\r\n"),
        previousSource: previousSource.replaceAll("\n", "\r\n"),
      })?.code,
    ).toBe("  if (!row) return null;");
  });

  it.each([
    [
      "quotes other code",
      { existingCode: "  if (row) {\n    audit(row);\n  }" },
    ],
    ["quotes fewer lines", { existingCode: "  if (row) {" }],
    [
      "indents its quote unevenly",
      { existingCode: "if (row) {\n    log(row);\n  }" },
    ],
    [
      "undoes less indentation than the quote added",
      {
        existingCode: "      return row.value;",
        suggestionCode: "return null;",
        startLine: 6,
        endLine: 6,
      },
    ],
    ["changes nothing", { suggestionCode: "  if (row) {\n    log(row);\n  }" }],
    ["is blank", { suggestionCode: "\n  \n" }],
  ])("refuses a suggestion that %s", (_reason, overrides) => {
    expect(suggest(overrides)).toBeNull();
  });

  it("refuses lines the provider's diff does not show", () => {
    const lines = Array.from({ length: 20 }, (_, index) => `line ${index + 1}`);
    const changed = ["added", ...lines];
    const input = {
      existingCode: "line 10",
      suggestionCode: "line ten",
      startLine: 11,
      endLine: 11,
      currentSource: changed.join("\n"),
      previousSource: lines.join("\n"),
    };
    expect(suggest(input)).toBeNull();
    expect(
      suggest({
        ...input,
        existingCode: "line 3",
        startLine: 4,
        endLine: 4,
      }),
    ).not.toBeNull();
  });
});

describe("suggestionBlock", () => {
  const change = { startLine: 3, endLine: 5, code: "const a = 1;" };

  it("uses the syntax each provider commits", () => {
    expect(suggestionBlock("github", change)).toBe(
      "```suggestion\nconst a = 1;\n```",
    );
    expect(suggestionBlock("gitlab", change)).toBe(
      "```suggestion:-0+2\nconst a = 1;\n```",
    );
    expect(suggestionBlock("azure_devops", change)).toBeNull();
  });

  it("outlasts a fence inside the code", () => {
    expect(suggestionBlock("github", { ...change, code: "```ts" })).toBe(
      "````suggestion\n```ts\n````",
    );
  });
});
