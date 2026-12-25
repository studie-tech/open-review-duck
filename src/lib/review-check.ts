/** What an AI review can conclude about one check. */
export const REVIEW_CHECK_OUTCOMES = [
  "passed",
  "failed",
  // The change alone does not settle it.
  "inconclusive",
] as const;
export type ReviewCheckOutcome = (typeof REVIEW_CHECK_OUTCOMES)[number];

/** How many checks one repository can have; every review answers them all. */
export const REVIEW_CHECK_LIMIT = 10;
export const REVIEW_CHECK_NAME_LENGTH = 80;
export const REVIEW_CHECK_INSTRUCTIONS_LENGTH = 2_000;
