import { describe, expect, it } from "vitest";
import { readSarif, SARIF_RESULT_LIMIT } from "./sarif";

/** Points at a line of a file. */
function at(uri: string, startLine = 3, uriBaseId?: string) {
  return [
    {
      physicalLocation: {
        artifactLocation: { uri, uriBaseId },
        region: { startLine },
      },
    },
  ];
}

/** Reads the results of one run. */
function resultsOf(results: object[], run: object = {}) {
  return readSarif({
    version: "2.1.0",
    runs: [{ tool: { driver: { name: "Linter" } }, results, ...run }],
  })?.[0]?.results;
}

describe("readSarif", () => {
  it("takes what a result leaves out from its rule", () => {
    expect(
      readSarif({
        version: "2.1.0",
        runs: [
          {
            automationDetails: { id: "web/" },
            tool: {
              driver: {
                name: "Linter",
                rules: [
                  {
                    id: "unused",
                    helpUri: "https://example.com/unused",
                    defaultConfiguration: { level: "error" },
                    messageStrings: { default: { text: "{0} is never read" } },
                  },
                ],
              },
              extensions: [
                { name: "Plugin", rules: [{ id: "plugin/naming" }] },
              ],
            },
            results: [
              {
                rule: { index: 0, toolComponent: { index: 0 } },
                message: { text: "Name it `total`" },
                locations: at("src/a.ts", 1),
              },
              {
                ruleIndex: 0,
                message: { id: "default", arguments: ["total"] },
                locations: at("src/a.ts", 7),
              },
            ],
          },
        ],
      }),
    ).toEqual([
      {
        tool: "Linter",
        category: "web/",
        results: [
          {
            rule: "unused",
            level: "error",
            message: "total is never read",
            path: "src/a.ts",
            line: 7,
            helpUrl: "https://example.com/unused",
          },
          {
            rule: "plugin/naming",
            level: "warning",
            message: "Name it `total`",
            path: "src/a.ts",
            line: 1,
            helpUrl: null,
          },
        ],
      },
    ]);
  });

  it("names files as the repository does where the scanner knows", () => {
    const message = { text: "Problem" };
    const paths = resultsOf(
      [
        at("./src/a%20b.ts"),
        at("file:///home/runner/app/src/a.ts"),
        at("src\\windows.ts"),
        at("a.ts", 3, "PACKAGE"),
        at("src/a.ts", 3, "%SRCROOT%"),
        [
          {
            physicalLocation: {
              artifactLocation: { index: 0 },
              region: { startLine: 3 },
            },
          },
        ],
      ].map((locations) => ({ message, locations })),
      {
        artifacts: [{ location: { uri: "src/indexed.ts" } }],
        originalUriBaseIds: {
          PACKAGE: { uri: "packages/web" },
          "%SRCROOT%": { uri: "file:///home/runner/app/" },
        },
      },
    )?.map(({ path }) => path);
    expect(paths?.sort()).toEqual([
      "/home/runner/app/src/a.ts",
      "packages/web/a.ts",
      "src/a b.ts",
      "src/a.ts",
      "src/indexed.ts",
      "src/windows.ts",
    ]);
  });

  it("leaves out what is no open problem on a line", () => {
    const message = { text: "Problem" };
    const locations = at("src/a.ts");
    expect(
      resultsOf([
        { message, locations, suppressions: [{ kind: "inSource" }] },
        { message, locations, baselineState: "absent" },
        { message, locations, kind: "pass" },
        { message, locations, level: "none" },
        { message, locations: at("src/a.ts", 0) },
        { message },
        { locations },
      ]),
    ).toEqual([]);
    expect(
      resultsOf([
        { message, locations, suppressions: [{ status: "rejected" }] },
      ]),
    ).toHaveLength(1);
  });

  it("follows no address but a web page's, and drops links into the file", () => {
    const [result] =
      resultsOf(
        [
          {
            ruleId: "taint",
            message: { text: "Reads [user input](1) unchecked" },
            locations: at("src/a.ts"),
          },
        ],
        {
          tool: {
            driver: {
              name: "Linter",
              rules: [{ id: "taint", helpUri: "javascript:alert(1)" }],
            },
          },
        },
      ) ?? [];
    expect(result).toMatchObject({
      helpUrl: null,
      message: "Reads user input unchecked",
    });
  });

  it("keeps the weightiest results of a long run", () => {
    const results = Array.from({ length: SARIF_RESULT_LIMIT + 5 }, (_, i) => ({
      level: i === SARIF_RESULT_LIMIT + 4 ? "error" : "note",
      message: { text: "Problem" },
      locations: at("src/a.ts", i + 1),
    }));
    const kept = resultsOf(results);
    expect(kept).toHaveLength(SARIF_RESULT_LIMIT);
    expect(kept?.[0]?.level).toBe("error");
  });

  it("refuses anything that is not SARIF 2.1", () => {
    expect(readSarif(undefined)).toBeUndefined();
    expect(readSarif({ version: "1.0.0", runs: [] })).toBeUndefined();
    expect(readSarif({ version: "2.1.0", runs: [{}] })).toBeUndefined();
  });
});
