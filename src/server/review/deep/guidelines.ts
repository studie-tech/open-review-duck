import "server-only";

import { parse as parseYaml } from "yaml";
import {
  compileRepositoryGlob,
  normalizeRepositoryPath,
} from "./repository-glob";

/** Instruction files that govern the directory they are in and all below it. */
const DIRECTORY_GUIDELINES = new Set(["AGENTS.md", "CLAUDE.md", "REVIEW.md"]);
const RULES_DIRECTORY = ".reviewduck/rules/";

/** The most rule files read for one repository, in path order. */
const MAX_RULE_FILES = 50;
const MAX_GLOBS = 50;
const MAX_GLOB_LENGTH = 300;

/** The largest guideline file that is read at all. */
export const MAX_GUIDELINE_BYTES = 128_000;

/**
 * The guideline text one file's reviewer is given.
 *
 * It is sent again on every turn of every file, so it is bounded well below
 * what a model could accept.
 */
const MAX_GUIDELINE_CHARACTERS = 24_000;

export interface ReviewGuideline {
  /** The file the guideline was read from. */
  path: string;
  text: string;
}

/** Returns the directory of a repository path, with its trailing slash. */
function directoryOf(path: string) {
  return path.slice(0, path.lastIndexOf("/") + 1);
}

/** Reports whether a path is a rule file, which names the files it covers. */
function isRuleFile(path: string) {
  return path.startsWith(RULES_DIRECTORY) && path.endsWith(".md");
}

/**
 * Lists the guideline files that may govern one file, most specific first.
 *
 * Rule files are candidates for every file, because only their frontmatter
 * says what they cover. Instruction files follow, nearest directory first.
 */
export function guidelineCandidates(
  repositoryPaths: readonly string[],
  path: string,
): string[] {
  const governed = normalizeRepositoryPath(path);
  const rules = repositoryPaths.filter(isRuleFile).slice(0, MAX_RULE_FILES);
  const instructions = repositoryPaths
    .filter((candidate) => {
      const directory = directoryOf(candidate);
      return (
        DIRECTORY_GUIDELINES.has(candidate.slice(directory.length)) &&
        governed.startsWith(directory)
      );
    })
    .sort(
      (left, right) => directoryOf(right).length - directoryOf(left).length,
    );
  return [...rules, ...instructions];
}

/** Splits a Markdown document into its YAML frontmatter and its body. */
function splitFrontmatter(source: string) {
  const match = /^---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(source);
  return match
    ? { frontmatter: match[1] ?? "", body: source.slice(match[0].length) }
    : { frontmatter: "", body: source };
}

/**
 * Reads the globs a rule file limits itself to, or null when it has none.
 *
 * Frontmatter that cannot be read leaves the rule unlimited: a rule applied
 * too widely is noticed and corrected, and one that is dropped is not.
 */
function rulePaths(frontmatter: string): string[] | null {
  let parsed: unknown;
  try {
    parsed = parseYaml(frontmatter);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null) return null;
  const paths = (parsed as Record<string, unknown>).paths;
  const globs = (Array.isArray(paths) ? paths : [paths])
    .filter((glob): glob is string => typeof glob === "string")
    .map((glob) => glob.trim())
    .filter((glob) => glob !== "" && glob.length <= MAX_GLOB_LENGTH)
    .slice(0, MAX_GLOBS);
  return globs.length > 0 ? globs : null;
}

/** Returns a guideline when its file covers the governed path. */
export function readGuideline(
  file: { path: string; source: string },
  governedPath: string,
): ReviewGuideline | null {
  if (!isRuleFile(file.path)) {
    const text = file.source.trim();
    return text ? { path: file.path, text } : null;
  }
  const { frontmatter, body } = splitFrontmatter(file.source);
  const text = body.trim();
  if (!text) return null;
  const globs = rulePaths(frontmatter);
  const governed = normalizeRepositoryPath(governedPath);
  const covers =
    globs === null ||
    globs.some((glob) =>
      compileRepositoryGlob(normalizeRepositoryPath(glob)).test(governed),
    );
  return covers ? { path: file.path, text } : null;
}

/**
 * Fits guidelines into the space a review prompt has for them.
 *
 * The most specific come first and are kept whole. The one that crosses the
 * limit is cut at a line and says so, and the rest are left out. A file that
 * repeats another word for word, as a linked `CLAUDE.md` does, is dropped.
 */
export function boundedGuidelines(
  guidelines: readonly ReviewGuideline[],
  maximumCharacters = MAX_GUIDELINE_CHARACTERS,
): ReviewGuideline[] {
  const kept: ReviewGuideline[] = [];
  const seen = new Set<string>();
  let remaining = maximumCharacters;
  for (const guideline of guidelines) {
    if (seen.has(guideline.text)) continue;
    seen.add(guideline.text);
    if (guideline.text.length <= remaining) {
      kept.push(guideline);
      remaining -= guideline.text.length;
      continue;
    }
    const lastLine = guideline.text.lastIndexOf("\n", remaining);
    if (lastLine > 0) {
      kept.push({
        path: guideline.path,
        text: `${guideline.text.slice(0, lastLine)}\n(The rest of this file is omitted.)`,
      });
    }
    break;
  }
  return kept;
}
