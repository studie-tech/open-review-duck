import type { FindingDismissal } from "~/lib/finding-dismissal";

/** The most dismissals one file's reviewer is told about. */
const MAX_LEARNINGS = 30;

/** What a repository's reviews learned from one dismissed finding. */
export interface ReviewLearning {
  dismissal: FindingDismissal;
  /** The file the finding was about; null when it was about several. */
  path: string | null;
  title: string;
  /** Why it was dismissed, in the reviewer's own words. */
  note: string | null;
}

/**
 * Picks what the reviewer of one file should know, most telling first.
 *
 * A dismissal without an explanation says something about its own file only.
 * An explained one can hold anywhere in the repository, so every file's
 * reviewer hears it, after those about the file itself. `learnings` comes
 * newest first.
 */
export function learningsForFile(
  learnings: readonly ReviewLearning[],
  path: string,
): ReviewLearning[] {
  return [
    ...learnings.filter((learning) => learning.path === path),
    ...learnings.filter(({ note, path: from }) => from !== path && note),
  ].slice(0, MAX_LEARNINGS);
}
