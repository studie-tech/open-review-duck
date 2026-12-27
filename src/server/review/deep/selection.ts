import { isTestFile } from "~/lib/merge-risk";
import {
  compileRepositoryGlob,
  normalizeRepositoryPath,
} from "./repository-glob";

/**
 * Why a changed file is not reviewed.
 *
 * `protected_path` and `secret_detected` are never returned by this module:
 * they are decided by `sourcePolicyDecision` in `src/server/ai/source-policy.ts`,
 * which needs the hydrated source text, and are applied by the caller while
 * sealing the plan. They live in this union so every waived item carries one
 * reason vocabulary.
 */
export type ReviewExcludeReason =
  | "binary"
  | "no_source"
  | "generated"
  | "vendored"
  | "unsupported_extension"
  | "oversized"
  | "no_applicable_rule"
  | "protected_path"
  | "secret_detected";

export interface ReviewCandidateFile {
  path: string;
  changeType: string;
  isBinary: boolean;
  skipReason?: "too_large";
  /** From `source_blob.byteLength`; 0 when there is no current blob. */
  sourceBytes: number;
  hasCurrentSource: boolean;
  hasPreviousSource: boolean;
  changedLineCount: number;
}

export interface ReviewSelectionOptions {
  maxSourceBytes: number;
}

interface WaivedReviewFile {
  file: ReviewCandidateFile;
  reason: ReviewExcludeReason;
}

export interface ReviewSelection {
  selected: ReviewCandidateFile[];
  waived: WaivedReviewFile[];
}

/** The extensions a deep review will read. See ./rulebooks/NOTICE. */
export const SUPPORTED_REVIEW_EXTENSIONS: ReadonlySet<string> = new Set([
  "java",
  "kt",
  "kts",
  "scala",
  "groovy",
  "py",
  "pyi",
  "js",
  "jsx",
  "ts",
  "tsx",
  "mjs",
  "cjs",
  "c",
  "h",
  "cpp",
  "cc",
  "cxx",
  "hpp",
  "hxx",
  "cs",
  "vb",
  "fs",
  "go",
  "rs",
  "rb",
  "rake",
  "gemspec",
  "php",
  "phtml",
  "swift",
  "m",
  "mm",
  "sh",
  "bash",
  "zsh",
  "fish",
  "ps1",
  "sql",
  "css",
  "scss",
  "sass",
  "less",
  "html",
  "htm",
  "ftl",
  "ftlh",
  "ftlx",
  "astro",
  "vue",
  "svelte",
  "xml",
  "yaml",
  "yml",
  "json",
  "toml",
  "ini",
  "env",
  "gradle",
  "cmake",
  "r",
  "lua",
  "pl",
  "pm",
  "ex",
  "exs",
  "erl",
  "hrl",
  "ets",
  "json5",
  "dart",
  "tf",
  "graphql",
  "gql",
  "prisma",
  "jl",
  "hcl",
  "tfvars",
  "bicep",
  "proto",
  "nix",
  "hs",
  "lhs",
  "nim",
  "nims",
  "nimble",
]);

// The exclude corpus mixes three kinds of path. Machine-emitted output and
// inert test corpora are not worth a model turn, but hand-written test source
// is: a wrong assertion or a skipped case is a real defect, and neither
// "generated" nor "vendored" would be an honest waiver reason to show for
// `user_spec.rb`. So the test-source patterns are deliberately in neither
// subset and those files are reviewed.
const GENERATED_PATH_PATTERNS: readonly string[] = [
  "**/__snapshots__/**",
  "**/*.snap",
  "**/*.generated.*",
  "**/*.gen.go",
  "**/*.pb.go",
  "**/*.pb.cc",
  "**/*.pb.h",
];

// `node_modules` and `vendor` are absent here because they are absent from the
// ported corpus; the caller's `sourcePolicyDecision` already refuses both as
// `protected_path`.
const VENDORED_PATH_PATTERNS: readonly string[] = [
  "**/oh_modules/**",
  "**/testdata/**",
  "**/fixtures/**",
];

const GENERATED_MATCHERS = GENERATED_PATH_PATTERNS.map(compileRepositoryGlob);
const VENDORED_MATCHERS = VENDORED_PATH_PATTERNS.map(compileRepositoryGlob);

/**
 * Returns the lowercase extension without its dot, or null when there is none.
 *
 * A leading dot is a dotfile rather than an extension, so `.env` has no
 * extension while `local.env` has one.
 */
function pathExtension(path: string) {
  const separator = path.lastIndexOf("/");
  const basename = separator < 0 ? path : path.slice(separator + 1);
  const dot = basename.lastIndexOf(".");
  if (dot <= 0) return null;
  return basename.slice(dot + 1).toLowerCase();
}

/** Returns whether a path is machine-emitted output rather than authored code. */
export function isGeneratedPath(path: string) {
  const normalized = normalizeRepositoryPath(path);
  return GENERATED_MATCHERS.some((matcher) => matcher.test(normalized));
}

/** Returns whether a path holds third-party or inert fixture content. */
export function isVendoredPath(path: string) {
  const normalized = normalizeRepositoryPath(path);
  return VENDORED_MATCHERS.some((matcher) => matcher.test(normalized));
}

/**
 * Returns why a changed file is not reviewed, or null when it is.
 *
 * The ladder order is behaviour, not preference: binary before no_source so a
 * blobless image is reported as an image, extension before path so an excluded
 * `.txt` fixture is reported by its type. A deleted file is reviewed from its
 * previous revision, so `no_source` means neither revision has source, and
 * coverage is uncapped, so there is no cap reason.
 */
export function reviewExclusionReason(
  file: ReviewCandidateFile,
  options: ReviewSelectionOptions,
): ReviewExcludeReason | null {
  if (file.isBinary) return "binary";
  if (file.skipReason) return "oversized";
  if (!file.hasCurrentSource && !file.hasPreviousSource) return "no_source";
  const path = normalizeRepositoryPath(file.path);
  const extension = pathExtension(path);
  // An extensionless path is a Makefile, a Dockerfile or a shell script, all
  // of which are worth reviewing; only a known-unreviewable extension is
  // refused.
  if (extension !== null && !SUPPORTED_REVIEW_EXTENSIONS.has(extension)) {
    return "unsupported_extension";
  }
  if (isGeneratedPath(path)) return "generated";
  if (isVendoredPath(path)) return "vendored";
  // A deleted file carries no current blob and so is never oversized; its
  // previous revision is bounded by whatever the snapshot already stored.
  if (file.sourceBytes > options.maxSourceBytes) return "oversized";
  return null;
}

/** Extensions of files that mostly hold data rather than behavior. */
const DATA_EXTENSIONS: ReadonlySet<string> = new Set(["json", "json5", "xml"]);

/** Ranks files by how much a defect in them is likely to matter. */
function reviewRank(file: { path: string; changeType?: string }) {
  if (file.changeType === "deleted") return 2;
  if (DATA_EXTENSIONS.has(pathExtension(file.path) ?? "")) return 2;
  return isTestFile(file.path) ? 1 : 0;
}

/**
 * Orders files the way a run reviews them.
 *
 * A run that reaches its limit leaves out the end of this order, so code goes
 * before tests, and both before data and deleted files. Within each, the
 * largest change goes first, then the path decides so that sealing the same
 * snapshot again gives the same plan.
 */
export function compareReviewOrder(
  left: { path: string; changedLineCount: number; changeType?: string },
  right: { path: string; changedLineCount: number; changeType?: string },
) {
  const byRank = reviewRank(left) - reviewRank(right);
  if (byRank !== 0) return byRank;
  if (left.changedLineCount !== right.changedLineCount) {
    return right.changedLineCount - left.changedLineCount;
  }
  if (left.path === right.path) return 0;
  return left.path < right.path ? -1 : 1;
}

/** Partitions changed files into the reviewed set and the waived set. */
export function selectReviewFiles(
  files: readonly ReviewCandidateFile[],
  options: ReviewSelectionOptions,
): ReviewSelection {
  const selected: ReviewCandidateFile[] = [];
  const waived: WaivedReviewFile[] = [];
  for (const file of files) {
    const reason = reviewExclusionReason(file, options);
    if (reason === null) selected.push(file);
    else waived.push({ file, reason });
  }
  selected.sort(compareReviewOrder);
  return { selected, waived };
}
