/** How seriously a scanner takes a result, the weightiest first. */
export const SCAN_LEVELS = ["error", "warning", "note"] as const;

export type ScanLevel = (typeof SCAN_LEVELS)[number];

/** One problem a linter or scanner reports on a line. */
export interface ScanResult {
  /** The scanner's own name for the rule. */
  rule: string | null;
  level: ScanLevel;
  message: string;
  path: string;
  line: number;
  /** Where the rule is explained. */
  helpUrl: string | null;
}

/** What one scanner reported about a revision. */
export interface ScanReport {
  tool: string;
  /** Tells apart several runs of one tool, such as one per language. */
  category: string;
  results: ScanResult[];
}

/** Orders results by level, then by where they are. */
export function compareScanResults(left: ScanResult, right: ScanResult) {
  return (
    SCAN_LEVELS.indexOf(left.level) - SCAN_LEVELS.indexOf(right.level) ||
    left.path.localeCompare(right.path) ||
    left.line - right.line
  );
}

/** Shortens text to a length, marking what was cut. */
export function shortened(text: string, length: number) {
  return text.length > length
    ? `${text.slice(0, length - 1).trimEnd()}…`
    : text;
}

/** Keeps an address only when a browser can safely follow it. */
export function webAddress(address: string | null | undefined) {
  if (!address || !URL.canParse(address)) return null;
  const { href, protocol } = new URL(address);
  return protocol === "https:" || protocol === "http:" ? href : null;
}
