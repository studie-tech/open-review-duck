import { beforeEach, describe, expect, it, vi } from "vitest";
import { emptyImportPathContext } from "~/lib/import-maps";
import { usageTarget } from "~/lib/usage-target";
import { ProviderError } from "~/server/providers/types";

const provider = {
  getFileContents: vi.fn(),
  searchCode: vi.fn(),
};
const changedUnits = vi.fn();
const scipIndex = vi.fn();

vi.mock("~/server/providers/credentials", () => ({
  providerForConnection: async () => provider,
}));
vi.mock("~/server/review/snapshot-units", () => ({
  loadSnapshotUnits: () => changedUnits(),
}));
vi.mock("~/server/semantic", () => ({
  hasExactScipIndex: async () => scipIndex() !== undefined,
  readExactScipIndex: async () => scipIndex(),
}));
vi.mock("~/server/review/project-import-maps", () => ({
  projectImportMaps: async () => emptyImportPathContext(),
}));

const { findUnitUsages, usageLinesInFile, usageSource } = await import(
  "./unit-usages"
);

const scope = {
  connection: { provider: "github" },
  repositoryExternalId: "1",
  repositoryId: "repository",
  repositoryWebUrl: "https://github.com/acme/shop",
  targetsDefaultBranch: true,
} as unknown as Parameters<typeof findUnitUsages>[1];
const snapshot = { headSha: "abc", id: "snapshot" };
const unit = {
  endLine: 3,
  kind: "function",
  name: "total",
  path: "src/price.ts",
  startLine: 1,
};
const db = {} as Parameters<typeof findUnitUsages>[0];

/** Answers the code search and the file reads from one set of files. */
function repository(files: Record<string, string>, complete = true) {
  provider.searchCode.mockResolvedValue({
    complete,
    paths: Object.keys(files).filter((path) => path !== unit.path),
  });
  provider.getFileContents.mockImplementation(
    async (_id: string, paths: string[]) =>
      paths.map((path) => ({ path, content: files[path] })),
  );
}

/** Finds the lines of one file that use `total` from `src/price.ts`. */
function linesIn(path: string, source: string, container?: string) {
  return usageLinesInFile(
    { path, source },
    { container, name: "total", path: "src/price.ts" },
    async () => emptyImportPathContext(),
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  changedUnits.mockResolvedValue([]);
  scipIndex.mockReturnValue(undefined);
});

describe("what a unit is called", () => {
  it("separates a member from the class it belongs to", () => {
    expect(
      usageTarget({ kind: "method", name: "Cart.total", path: "a.ts" }),
    ).toEqual({ container: "Cart", name: "total", path: "a.ts" });
  });

  it("has no answer for tests, files and ranges without a name", () => {
    expect(
      usageTarget({ kind: "test", name: "adds", path: "a.ts" }),
    ).toBeUndefined();
    expect(
      usageTarget({ kind: "variable", name: "changed lines", path: "a.ts" }),
    ).toBeUndefined();
  });
});

describe("usages in one file", () => {
  it("finds the calls behind an import that leads to the unit", async () => {
    expect(
      await linesIn(
        "src/checkout.ts",
        [
          'import { total } from "./price";',
          "// total is cheap",
          'const label = "total";',
          "export const pay = () => total([1]);",
        ].join("\n"),
      ),
    ).toEqual({ certain: true, lines: [4] });
  });

  it("follows a name the import changes", async () => {
    expect(
      await linesIn(
        "src/checkout.ts",
        'import { total as sum } from "./price";\nsum([1]);',
      ),
    ).toEqual({ certain: true, lines: [2] });
  });

  it("counts an import that nothing uses", async () => {
    expect(
      await linesIn("src/index.ts", 'import { total } from "./price";\n'),
    ).toEqual({ certain: true, lines: [1] });
  });

  it("leaves out the same name from a package, or declared by the file", async () => {
    const nothing = { certain: false, lines: [] };
    expect(
      await linesIn("src/a.ts", 'import { total } from "lodash";\ntotal([]);'),
    ).toEqual(nothing);
    expect(await linesIn("src/b.ts", "function total() {}\ntotal();")).toEqual(
      nothing,
    );
    expect(await linesIn("src/c.ts", "row.total = 1;")).toEqual(nothing);
  });

  it("marks a name that comes through another module as uncertain", async () => {
    expect(
      await linesIn(
        "src/a.ts",
        'import { total } from "./shop-exports";\ntotal([]);',
      ),
    ).toEqual({ certain: false, lines: [2] });
  });

  it("looks for a member only where its class is known", async () => {
    expect(
      await linesIn(
        "src/a.ts",
        'import { Cart } from "./price";\nnew Cart().total();',
        "Cart",
      ),
    ).toEqual({ certain: true, lines: [2] });
    expect(await linesIn("src/b.ts", "invoice.total();", "Cart")).toEqual({
      certain: false,
      lines: [],
    });
  });

  it("trusts a shared name in languages that need no import", async () => {
    expect(
      await linesIn(
        "price/checkout.go",
        "package price\nfunc pay() { total() }",
      ),
    ).toEqual({ certain: false, lines: [2] });
  });
});

describe("usages in the repository", () => {
  it("leaves out changed code and puts tests last", async () => {
    repository({
      "src/price.ts": [
        "export function total() {",
        "  return 1;",
        "}",
        "export function twice() {",
        "  return total() * 2;",
        "}",
      ].join("\n"),
      "src/price.test.ts":
        'import { total } from "./price";\nit("adds", () => total());',
      "src/checkout.ts":
        'import { total } from "./price";\nexport function pay() {\n  return total();\n}\nexport const changed = total();',
      "README.md": "total",
    });
    changedUnits.mockResolvedValue([
      {
        changeType: "modified",
        endLine: 3,
        path: "src/price.ts",
        startLine: 1,
      },
      {
        changeType: "modified",
        endLine: 5,
        path: "src/checkout.ts",
        startLine: 5,
      },
    ]);

    const result = await findUnitUsages(db, scope, snapshot, unit);

    expect(result).toMatchObject({
      kind: "found",
      complete: true,
      usages: [
        {
          caller: "pay",
          isTest: false,
          line: 3,
          path: "src/checkout.ts",
          text: "return total();",
          url: "https://github.com/acme/shop/blob/abc/src/checkout.ts#L3",
        },
        { caller: "twice", isTest: false, line: 5, path: "src/price.ts" },
        { isTest: true, line: 2, path: "src/price.test.ts" },
      ],
    });
  });

  it.each([
    ["github", false],
    ["bitbucket", false],
    ["gitlab", true],
  ])(
    "knows whether %s searched another target branch",
    async (name, complete) => {
      repository({ "src/price.ts": "" });
      const elsewhere = {
        ...scope,
        connection: { ...scope.connection, provider: name },
        targetsDefaultBranch: false,
      } as typeof scope;
      expect(await findUnitUsages(db, elsewhere, snapshot, unit)).toMatchObject(
        { complete, usages: [] },
      );
    },
  );

  it("says when the provider held results back", async () => {
    repository({ "src/price.ts": "" }, false);
    expect(await findUnitUsages(db, scope, snapshot, unit)).toEqual({
      kind: "found",
      complete: false,
      usages: [],
    });
  });

  it("prefers the semantic index and never searches with one", async () => {
    repository({ "src/checkout.ts": "a\ntotal()" });
    scipIndex.mockReturnValue({
      occurrences: [
        {
          path: "src/price.ts",
          roles: 1,
          startLine: 0,
          symbol: "p `src/price.ts`/total().",
        },
        {
          path: "src/checkout.ts",
          roles: 0,
          startLine: 1,
          symbol: "p `src/price.ts`/total().",
        },
      ],
    });

    expect(await usageSource(db, scope, "abc")).toBe("index");
    expect(await findUnitUsages(db, scope, snapshot, unit)).toMatchObject({
      kind: "found",
      usages: [{ certain: true, line: 2, path: "src/checkout.ts" }],
    });
    expect(provider.searchCode).not.toHaveBeenCalled();
  });

  it("reports a provider that refuses to search", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    provider.searchCode.mockRejectedValue(
      new ProviderError("github", "403 Forbidden: rate limit exceeded", 403),
    );
    expect(await findUnitUsages(db, scope, snapshot, unit)).toEqual({
      kind: "unavailable",
      reason: "rate_limited",
    });
    provider.searchCode.mockRejectedValue(
      new ProviderError("github", "500 Internal Server Error", 500),
    );
    expect(await findUnitUsages(db, scope, snapshot, unit)).toEqual({
      kind: "unavailable",
      reason: "provider",
    });
  });

  it("knows which providers can search", async () => {
    expect(await usageSource(db, scope, "abc")).toBe("search");
    expect(
      await usageSource(
        db,
        { connection: { provider: "azure_devops" }, repositoryId: "r" },
        "abc",
      ),
    ).toBe("none");
  });
});
