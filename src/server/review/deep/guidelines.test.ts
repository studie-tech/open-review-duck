import { describe, expect, it } from "vitest";
import {
  boundedGuidelines,
  guidelineCandidates,
  readGuideline,
} from "./guidelines";

describe("guidelineCandidates", () => {
  const repository = [
    ".reviewduck/rules/api.md",
    ".reviewduck/rules/notes.txt",
    "AGENTS.md",
    "docs/AGENTS.md",
    "src/server/CLAUDE.md",
    "src/server/agents.md",
    "src/serverless/AGENTS.md",
    "REVIEW.md",
  ];

  it("lists rule files, then instruction files from the nearest directory", () => {
    expect(guidelineCandidates(repository, "src/server/api/user.ts")).toEqual([
      ".reviewduck/rules/api.md",
      "src/server/CLAUDE.md",
      "AGENTS.md",
      "REVIEW.md",
    ]);
  });

  it("gives a root file only the root instructions", () => {
    expect(guidelineCandidates(repository, "package.json")).toEqual([
      ".reviewduck/rules/api.md",
      "AGENTS.md",
      "REVIEW.md",
    ]);
  });
});

describe("readGuideline", () => {
  /** Reads one rule file for a path under `src/server`. */
  function rule(source: string) {
    return readGuideline(
      { path: ".reviewduck/rules/api.md", source },
      "src/server/api/user.ts",
    );
  }

  it.each([
    ["a list of globs", '---\npaths:\n  - "docs/**"\n  - src/**/*.ts\n---\n'],
    ["one glob", "---\npaths: src/server/**\n---\n"],
    ["braces", '---\npaths: "**/*.{ts,tsx}"\n---\n'],
    ["Windows line endings", "---\r\npaths: src/**\r\n---\r\n"],
    ["no frontmatter", ""],
    ["no paths", "---\ntitle: API\n---\n"],
    ["unreadable frontmatter", "---\npaths: [src\n---\n"],
  ])("applies a rule with %s", (_name, frontmatter) => {
    expect(rule(`${frontmatter}\nCheck membership.\n`)).toEqual({
      path: ".reviewduck/rules/api.md",
      text: "Check membership.",
    });
  });

  it("skips a rule for other files", () => {
    expect(rule("---\npaths: docs/**\n---\nCheck membership.")).toBeNull();
  });

  it("skips a rule with no text", () => {
    expect(rule("---\npaths: src/**\n---\n")).toBeNull();
  });

  it("keeps an instruction file as it is written", () => {
    const source = "---\npaths: docs/**\n---\nUse tabs.";
    expect(readGuideline({ path: "AGENTS.md", source }, "src/user.ts")).toEqual(
      { path: "AGENTS.md", text: source },
    );
  });
});

describe("boundedGuidelines", () => {
  it("drops a file that repeats another", () => {
    expect(
      boundedGuidelines([
        { path: "AGENTS.md", text: "Use tabs." },
        { path: "CLAUDE.md", text: "Use tabs." },
      ]),
    ).toEqual([{ path: "AGENTS.md", text: "Use tabs." }]);
  });

  it("cuts the guideline that crosses the limit and leaves out the rest", () => {
    expect(
      boundedGuidelines(
        [
          { path: "src/AGENTS.md", text: "Use tabs." },
          { path: "AGENTS.md", text: "First rule\nSecond rule" },
          { path: "REVIEW.md", text: "x" },
        ],
        24,
      ),
    ).toEqual([
      { path: "src/AGENTS.md", text: "Use tabs." },
      {
        path: "AGENTS.md",
        text: "First rule\n(The rest of this file is omitted.)",
      },
    ]);
  });
});
