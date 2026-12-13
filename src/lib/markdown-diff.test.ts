import { describe, expect, it } from "vitest";
import {
  MARKDOWN_SOURCE_DETAILS_TAG,
  markdownSourceDetailsRange,
  rehypeMarkdownSourceDetails,
} from "./markdown-diff";

describe("rehypeMarkdownSourceDetails", () => {
  it("gives every source line to exactly one slot after a top-level block", () => {
    /** Builds a top-level paragraph spanning the given source lines. */
    const block = (start: number, end: number) => ({
      type: "element",
      tagName: "p",
      position: { start: { line: start }, end: { line: end } },
      children: [],
    });
    const tree: Parameters<ReturnType<typeof rehypeMarkdownSourceDetails>>[0] =
      {
        type: "root",
        children: [block(3, 4), { type: "text" }, block(6, 6), block(9, 12)],
      };

    rehypeMarkdownSourceDetails()(tree);

    const children = tree.children ?? [];
    expect(children.map((child) => child.tagName ?? child.type)).toEqual([
      "p",
      MARKDOWN_SOURCE_DETAILS_TAG,
      "text",
      "p",
      MARKDOWN_SOURCE_DETAILS_TAG,
      "p",
      MARKDOWN_SOURCE_DETAILS_TAG,
    ]);
    expect(
      children
        .filter((child) => child.tagName === MARKDOWN_SOURCE_DETAILS_TAG)
        .map((slot) => markdownSourceDetailsRange(slot)),
    ).toEqual([
      { start: 1, end: 5 },
      { start: 6, end: 8 },
      { start: 9, end: undefined },
    ]);
  });

  it("gives a document that renders no block one slot for all of its lines", () => {
    const tree: Parameters<ReturnType<typeof rehypeMarkdownSourceDetails>>[0] =
      { type: "root", children: [{ type: "text" }] };

    rehypeMarkdownSourceDetails()(tree);

    const slots = (tree.children ?? []).filter(
      (child) => child.tagName === MARKDOWN_SOURCE_DETAILS_TAG,
    );
    expect(slots.map((slot) => markdownSourceDetailsRange(slot))).toEqual([
      { start: 1, end: undefined },
    ]);
  });
});
