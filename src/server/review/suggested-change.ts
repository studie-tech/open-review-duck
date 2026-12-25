import { codeFence } from "~/lib/prompt-markdown";
import { currentHunkLineIndexes } from "~/lib/side-by-side-diff";
import type { ProviderName } from "~/server/providers/types";

/** GitLab refuses a suggestion reaching more than 100 lines past its comment. */
const MAX_REPLACED_LINES = 100;

/** Whole lines of the reviewed revision and the code that replaces them. */
export interface SuggestedChange {
  startLine: number;
  endLine: number;
  code: string;
}

interface SuggestedChangeInput {
  /** The lines the finding quoted, which the suggestion was written against. */
  existingCode: string;
  suggestionCode: string;
  startLine: number;
  endLine: number;
  currentSource: string;
  previousSource: string;
}

/** Splits text into lines, ignoring the line ending style and a final break. */
function textLines(text: string) {
  return text.replace(/\r?\n$/, "").split(/\r?\n/);
}

/** Drops the blank lines around a quote, which its anchor ignores as well. */
function withoutSurroundingBlankLines(lines: string[]) {
  const first = lines.findIndex((line) => line.trim() !== "");
  if (first < 0) return [];
  const last = lines.findLastIndex((line) => line.trim() !== "");
  return lines.slice(first, last + 1);
}

/**
 * Finds the indentation that separates a quote from the source it was read in.
 *
 * Models often quote code without its outer indentation, and write the
 * suggestion to match. Returns undefined when the two differ by anything other
 * than one constant indent, because the suggestion then replaces other code.
 */
function indentShift(quoted: readonly string[], source: readonly string[]) {
  if (quoted.length === 0 || quoted.length !== source.length) return undefined;
  let shift: { add: string; remove: string } | undefined;
  for (const [index, quotedLine] of quoted.entries()) {
    const left = quotedLine.trimEnd();
    const right = (source[index] ?? "").trimEnd();
    if (left === "" || right === "") {
      if (left !== right) return undefined;
      continue;
    }
    const add = right.endsWith(left) ? right.slice(0, -left.length) : "";
    const remove = left.endsWith(right) ? left.slice(0, -right.length) : "";
    if (add + left !== remove + right || (add + remove).trim() !== "") {
      return undefined;
    }
    if (shift && (shift.add !== add || shift.remove !== remove)) {
      return undefined;
    }
    shift = { add, remove };
  }
  return shift;
}

/**
 * Turns a finding's suggestion into a change a provider can commit as is.
 *
 * A provider replaces whole lines without asking what was there, so this only
 * accepts a suggestion written against exactly the anchored lines, inside one
 * hunk of the diff. Anything else returns null and is shown as plain code.
 */
export function committableSuggestion(
  input: SuggestedChangeInput,
): SuggestedChange | null {
  const { startLine, endLine } = input;
  if (input.suggestionCode.trim() === "") return null;
  if (endLine < startLine || endLine - startLine >= MAX_REPLACED_LINES) {
    return null;
  }
  const replaced = textLines(input.currentSource).slice(startLine - 1, endLine);
  const shift = indentShift(
    withoutSurroundingBlankLines(textLines(input.existingCode)),
    replaced,
  );
  if (!shift) return null;

  const code: string[] = [];
  for (const line of textLines(input.suggestionCode)) {
    if (line.trim() === "") code.push("");
    else if (line.startsWith(shift.remove)) {
      code.push(shift.add + line.slice(shift.remove.length));
    } else return null;
  }
  const replacement = code.join("\n");
  if (replacement === replaced.join("\n")) return null;

  const hunkLines = currentHunkLineIndexes(
    input.previousSource,
    input.currentSource,
  );
  for (let line = startLine; line <= endLine; line += 1) {
    if (!hunkLines.has(line - 1)) return null;
  }
  return { startLine, endLine, code: replacement };
}

/**
 * Writes a change in the syntax the provider offers to commit, if it has one.
 *
 * GitHub replaces the lines the comment spans. GitLab replaces the comment's
 * line plus the number of lines the block itself names.
 */
export function suggestionBlock(
  provider: ProviderName,
  change: SuggestedChange,
): string | null {
  if (provider === "azure_devops") return null;
  const language =
    provider === "gitlab"
      ? `suggestion:-0+${change.endLine - change.startLine}`
      : "suggestion";
  return codeFence(change.code, language);
}
