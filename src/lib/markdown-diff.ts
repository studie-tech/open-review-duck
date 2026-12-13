import { sideBySideDiff } from "./side-by-side-diff";

export interface MarkdownChanges {
  previous: readonly number[];
  current: readonly number[];
}

/** Maps changed source lines to each rendered Markdown revision. */
export function markdownChangedLines(
  previousSource: string,
  currentSource: string,
): MarkdownChanges {
  const previous: number[] = [];
  const current: number[] = [];
  for (const row of sideBySideDiff(previousSource, currentSource)) {
    if (row.kind === "unchanged") continue;
    if (row.previousIndex !== undefined) previous.push(row.previousIndex + 1);
    if (row.currentIndex !== undefined) current.push(row.currentIndex + 1);
  }
  return { previous, current };
}

interface MarkdownNode {
  type?: string;
  tagName?: string;
  properties?: Record<string, unknown>;
  position?: { start: { line: number }; end: { line: number } };
  children?: MarkdownNode[];
}

const changeBlocks = new Set([
  "p",
  "li",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "pre",
  "tr",
  "summary",
  "hr",
]);

/** Marks the smallest rendered blocks covering changed source lines after sanitization. */
export function rehypeMarkdownChanges(options: {
  lines: readonly number[];
  side: "previous" | "current";
}) {
  return (tree: MarkdownNode) => {
    /** Returns lines already marked in descendants to avoid tinting entire lists. */
    function visit(node: MarkdownNode): Set<number> {
      const covered = new Set<number>();
      for (const child of node.children ?? []) {
        for (const line of visit(child)) covered.add(line);
      }
      if (changeBlocks.has(node.tagName ?? "") && node.position) {
        const { start, end } = node.position;
        const ownChanges = options.lines.filter(
          (line) =>
            line >= start.line && line <= end.line && !covered.has(line),
        );
        if (ownChanges.length > 0) {
          node.properties ??= {};
          node.properties.dataMarkdownChange = options.side;
          for (const line of ownChanges) covered.add(line);
        }
      }
      return covered;
    }
    visit(tree);
  };
}

/** Passes trusted diff annotations through custom Markdown renderers. */
export function markdownChangeAttributes(node: MarkdownNode | undefined) {
  const side = node?.properties?.dataMarkdownChange;
  return side === "previous" || side === "current"
    ? { "data-markdown-change": side }
    : {};
}

/** The placeholder element that follows each top-level block of a document. */
export const MARKDOWN_SOURCE_DETAILS_TAG = "markdown-source-details";

/**
 * Places a details slot after every top-level block of a rendered document.
 *
 * Each slot owns the source lines from its block's first line up to the line
 * before the next block, and the first slot also owns any lines above its
 * block, so every source line lands in exactly one slot. Conversations and
 * composers for a line then render directly under the paragraph, heading,
 * list or table that shows it. Runs after sanitization, so the slots are
 * trusted.
 */
export function rehypeMarkdownSourceDetails() {
  return (tree: MarkdownNode) => {
    const children = tree.children ?? [];
    const blocks = children.filter(
      (child) => child.type === "element" && child.position,
    );
    const next: MarkdownNode[] = [];
    for (const child of children) {
      next.push(child);
      const index = blocks.indexOf(child);
      if (index < 0) continue;
      const following = blocks[index + 1]?.position?.start.line;
      next.push({
        type: "element",
        tagName: MARKDOWN_SOURCE_DETAILS_TAG,
        properties: {
          dataSourceStart: index === 0 ? 1 : child.position?.start.line,
          dataSourceEnd: following === undefined ? undefined : following - 1,
        },
        children: [],
      });
    }
    tree.children = next;
  };
}

/** Reads the source lines a details slot owns; an open end runs to the last line. */
export function markdownSourceDetailsRange(node: MarkdownNode | undefined) {
  const start = node?.properties?.dataSourceStart;
  const end = node?.properties?.dataSourceEnd;
  if (typeof start !== "number") return undefined;
  return { start, end: typeof end === "number" ? end : undefined };
}
