import { countLabel } from "./plural";

/** A changed unit as far as the effort of reading it is concerned. */
export interface MeasuredUnit {
  changedLineCount: number;
  /** One, plus one for every branch in the unit. */
  complexity: number;
  kind: string;
  language: string;
}

/** The languages whose branches are counted; elsewhere a count says nothing. */
const MEASURED_LANGUAGES = new Set([
  "c",
  "cpp",
  "csharp",
  "go",
  "java",
  "javascript",
  "kotlin",
  "lua",
  "php",
  "python",
  "ruby",
  "rust",
  "shell",
  "typescript",
]);

/** Kinds that stand for a stretch of a file, whose branches are not counted. */
const UNMEASURED_KINDS = new Set(["binary", "file", "module"]);

/** A change up to this long is taken in at a glance when nothing branches. */
export const SIMPLE_UNIT_MAX_LINES = 10;

/** Counts the branches of a unit, or nothing when they were not measured. */
export function unitBranches(unit: MeasuredUnit) {
  return MEASURED_LANGUAGES.has(unit.language) &&
    !UNMEASURED_KINDS.has(unit.kind)
    ? Math.max(0, unit.complexity - 1)
    : undefined;
}

/** Says how many branches a unit has, or nothing when it has none to follow. */
export function unitBranchLabel(unit: MeasuredUnit) {
  const branches = unitBranches(unit);
  return branches ? countLabel(branches, "branch", "branches") : undefined;
}

/** Recognizes a short change to code that runs straight through. */
export function isSimpleUnit(unit: MeasuredUnit) {
  return (
    unitBranches(unit) === 0 && unit.changedLineCount <= SIMPLE_UNIT_MAX_LINES
  );
}
