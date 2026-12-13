import { describe, expect, it } from "vitest";
import { firstUnreadUnit, nextUnreadFile, readingOrder } from "./reading-path";
import { reviewFileEntries } from "./review-files";

/** Builds one manifest file. */
const file = (id: string) => ({
  id,
  path: `${id}.ts`,
  previousPath: null,
  changeType: "added",
  additions: 1,
  deletions: 0,
  isBinary: false,
  skipReason: null,
});

/** Builds one unit of a file. */
const unit = (id: string, path: string, status = "pending") => ({
  id,
  path: `${path}.ts`,
  status,
  revisionState: "initial" as const,
});

const files = reviewFileEntries(
  [file("a"), file("b"), file("c"), file("d")],
  [
    // Units arrive in dependency order, not file order.
    unit("c-1", "c"),
    unit("a-1", "a", "signed_off"),
    unit("b-1", "b", "signed_off"),
    unit("b-2", "b"),
    unit("d-1", "d", "signed_off"),
  ],
);

describe("firstUnreadUnit", () => {
  it("opens the first file in path order that has something to read", () => {
    expect(firstUnreadUnit(files)?.id).toBe("b-2");
  });

  it("falls back to the first unit once everything is read", () => {
    const read = reviewFileEntries(
      [file("a"), file("b")],
      [unit("a-1", "a", "signed_off"), unit("b-1", "b", "signed_off")],
    );
    expect(firstUnreadUnit(read)?.id).toBe("a-1");
  });
});

describe("nextUnreadFile", () => {
  it("moves on to the next file with outstanding units", () => {
    expect(nextUnreadFile(files, "b")?.id).toBe("c");
  });

  it("wraps to an earlier unread file after the last one", () => {
    expect(nextUnreadFile(files, "d")?.id).toBe("b");
  });

  it("stays put when no other file has anything left to read", () => {
    const lastOne = reviewFileEntries(
      [file("a"), file("b")],
      [unit("a-1", "a", "signed_off"), unit("b-1", "b")],
    );
    expect(nextUnreadFile(lastOne, "b")).toBeUndefined();
  });
});

describe("readingOrder", () => {
  it("walks folders before root files, as the path panel shows them", () => {
    const manifest = [
      ".gitignore",
      "README.md",
      "src/app.ts",
      "db/schema.sql",
    ].map((path) => ({ ...file(path), path }));
    const ordered = readingOrder(manifest, [
      { ...unit("gitignore", ".gitignore"), path: ".gitignore" },
    ]);

    expect(ordered.map(({ path }) => path)).toEqual([
      "db/schema.sql",
      "src/app.ts",
      ".gitignore",
      "README.md",
    ]);
    expect(firstUnreadUnit(ordered)?.id).toBe("gitignore");
  });
});
