import { withSyntaxTree } from "./tree-sitter";
import type { SupportedLanguage } from "./types";

/** Syntax whose text names nothing, however much it looks like a name. */
const PROSE_SYNTAX = /comment|string|char|heredoc|regex|text/;

/**
 * Lists the lines on which source code uses one of the given names.
 *
 * Names inside comments and strings are left out. A line counts once, and the
 * lines come in ascending order. The language's grammar has to be loaded.
 */
export function identifierLines(
  source: string,
  language: Exclude<SupportedLanguage, "text">,
  names: ReadonlySet<string>,
) {
  return withSyntaxTree(language, source, (tree) => {
    const lines = new Set<number>();
    const cursor = tree.walk();
    let descending = true;
    while (true) {
      if (
        descending &&
        !PROSE_SYNTAX.test(cursor.nodeType) &&
        cursor.gotoFirstChild()
      ) {
        continue;
      }
      if (
        descending &&
        !PROSE_SYNTAX.test(cursor.nodeType) &&
        names.has(cursor.nodeText)
      ) {
        lines.add(cursor.startPosition.row + 1);
      }
      descending = cursor.gotoNextSibling();
      if (!descending && !cursor.gotoParent()) break;
    }
    cursor.delete();
    return [...lines].sort((left, right) => left - right);
  });
}
