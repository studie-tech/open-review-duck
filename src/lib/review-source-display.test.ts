import { describe, expect, it } from "vitest";
import {
  formatReviewSourceBytes,
  HEAVY_DATA_CHANGE_LINES,
  HEAVY_DATA_SOURCE_BYTES,
  HEAVY_SQL_SOURCE_BYTES,
  isDataOrGeneratedReviewPath,
  isHeavyReviewSource,
  isReviewMarkdownFile,
  reviewFileCardStartsExpanded,
  reviewPathExtension,
  reviewSourceByteLength,
  reviewSourceKindLabel,
  reviewSourceLineCount,
  selectedReviewFileCardExpanded,
} from "./review-source-display";

describe("review source display", () => {
  it("recognizes Markdown from the stored language or the path", () => {
    expect(
      isReviewMarkdownFile({ path: "README.md", language: "markdown" }),
    ).toBe(true);
    expect(
      isReviewMarkdownFile({ path: "docs/guide.mdx", language: "mdx" }),
    ).toBe(true);
    expect(isReviewMarkdownFile({ path: "CHANGELOG.markdown" })).toBe(true);
    expect(isReviewMarkdownFile({ path: "notes.MD" })).toBe(true);
    expect(
      isReviewMarkdownFile({
        path: "src/review-workspace.tsx",
        language: "tsx",
      }),
    ).toBe(false);
    expect(isReviewMarkdownFile({ path: "README", language: "text" })).toBe(
      false,
    );
  });

  it("recognizes serialized data paths without treating code as data", () => {
    expect(
      isDataOrGeneratedReviewPath(
        "app/drizzle/migrations/meta/0039_snapshot.json",
      ),
    ).toBe(true);
    expect(isDataOrGeneratedReviewPath("pnpm-lock.yaml")).toBe(true);
    expect(isDataOrGeneratedReviewPath("Cargo.lock")).toBe(true);
    expect(isDataOrGeneratedReviewPath("src/review-workspace.tsx")).toBe(false);
    expect(reviewPathExtension("meta/0039_snapshot.json")).toBe("json");
  });

  it("counts lines without splitting the source into an array", () => {
    expect(reviewSourceLineCount("")).toBe(0);
    expect(reviewSourceLineCount("{}")).toBe(1);
    expect(reviewSourceLineCount('{\n  "a": 1\n}\n')).toBe(3);
    expect(reviewSourceLineCount('{\n  "a": 1\n}')).toBe(3);
    expect(reviewSourceLineCount("\n")).toBe(1);
  });

  it("hides large JSON and keeps small configs visible", () => {
    expect(
      isHeavyReviewSource({
        path: "package.json",
        language: "json",
        changedLineCount: HEAVY_DATA_CHANGE_LINES - 1,
        source: '{ "name": "pond" }',
      }),
    ).toBe(false);
    expect(
      isHeavyReviewSource({
        path: "app/drizzle/migrations/meta/0039_snapshot.json",
        language: "json",
        changedLineCount: HEAVY_DATA_CHANGE_LINES,
      }),
    ).toBe(true);
    expect(
      isHeavyReviewSource({
        path: "generated/blob.json",
        language: "json",
        changedLineCount: 1,
        source: "x".repeat(HEAVY_DATA_SOURCE_BYTES),
      }),
    ).toBe(true);
  });

  it("never auto-hides ordinary source just because it is long", () => {
    expect(
      isHeavyReviewSource({
        path: "src/review-workspace.tsx",
        language: "typescript",
        changedLineCount: 8_000,
      }),
    ).toBe(false);
  });

  it("folds SQL dumps before hydration while leaving migrations open", () => {
    expect(
      isHeavyReviewSource({
        path: "app/data/assets.sql",
        changedLineCount: 19,
        sourceBytes: 633 * 1024,
      }),
    ).toBe(true);
    expect(
      isHeavyReviewSource({
        language: "sql",
        source: "x".repeat(HEAVY_SQL_SOURCE_BYTES),
      }),
    ).toBe(true);
    expect(
      isHeavyReviewSource({
        path: "migrations/0001.sql",
        changedLineCount: 300,
        sourceBytes: HEAVY_SQL_SOURCE_BYTES - 1,
      }),
    ).toBe(false);
  });

  it("counts UTF-8 source bytes when stored size is unavailable", () => {
    const source = `-- ${"é".repeat(32_768)}`;
    expect(reviewSourceByteLength({ source })).toBe(65_539);
    expect(isHeavyReviewSource({ path: "data/assets.sql", source })).toBe(true);
    expect(reviewSourceByteLength({ source: "🦆" })).toBe(4);
  });

  it("folds reviewed cards and heavy data, and leaves the rest open", () => {
    expect(reviewFileCardStartsExpanded({ reviewed: true, heavy: false })).toBe(
      false,
    );
    expect(reviewFileCardStartsExpanded({ reviewed: false, heavy: true })).toBe(
      false,
    );
    expect(
      reviewFileCardStartsExpanded({ reviewed: false, heavy: false }),
    ).toBe(true);
  });

  it("opens an inspected selected card unless a reveal folded it", () => {
    expect(
      selectedReviewFileCardExpanded({
        defaultExpanded: false,
        inspected: true,
        path: "src/village/page.tsx",
        reviewed: true,
      }),
    ).toBe(true);
    expect(
      selectedReviewFileCardExpanded({
        defaultExpanded: false,
        inspected: true,
        path: "src/village/page.tsx",
        reviewed: true,
        reveal: {
          expanded: false,
          path: "src/village/page.tsx",
          reviewed: true,
        },
      }),
    ).toBe(false);
    expect(
      selectedReviewFileCardExpanded({
        defaultExpanded: false,
        inspected: false,
        path: "src/village/page.tsx",
        reviewed: true,
        reveal: {
          expanded: true,
          path: "src/other.ts",
          reviewed: true,
        },
      }),
    ).toBe(false);
  });

  it("labels hidden source from the language or the path", () => {
    expect(
      reviewSourceKindLabel({
        path: "meta/0039_snapshot.json",
        language: "json",
      }),
    ).toBe("json");
    expect(reviewSourceKindLabel({ path: "Cargo.lock" })).toBe("lock");
    expect(reviewSourceKindLabel({ language: "text" })).toBe("source");
    expect(formatReviewSourceBytes(800)).toBe("800 B");
    expect(formatReviewSourceBytes(20_480)).toBe("20 KB");
    expect(formatReviewSourceBytes(2_200_000)).toBe("2.1 MB");
  });

  it("prefers a stored byte range and ignores analysis placeholders", () => {
    expect(
      reviewSourceByteLength({ startByte: 0, endByte: 2_048, source: "" }),
    ).toBe(2_048);
    expect(reviewSourceByteLength({ source: "const answer = 42;" })).toBe(18);
    expect(
      reviewSourceByteLength({
        startByte: 0,
        endByte: 0,
        source: "Binary file — content is not displayed.",
      }),
    ).toBeUndefined();
    expect(reviewSourceByteLength({ source: "" })).toBeUndefined();
    expect(reviewSourceByteLength()).toBeUndefined();
  });
});
