/** Rendered height of one source row in the review card. */
const SOURCE_ROW_HEIGHT = 21;

/** Unit marker row and spacing that each reviewed unit adds to a card. */
const UNIT_CHROME_HEIGHT = 54;

/** Gaps up to this many lines render as source; longer ones fold to one row. */
const UNFOLDED_GAP_LINES = 8;

const MINIMUM_HEIGHT = 120;
const MAXIMUM_HEIGHT = 1_200;

/**
 * Estimates how tall a review card will be once its private source arrives.
 *
 * Reserving this height while the source loads keeps the cards below the
 * active one from jumping when the code replaces the loading state. Only
 * line ranges are known before hydration, so the estimate counts each unit's
 * rows, short gaps between units, and one fold row for every longer gap.
 */
export function reviewSourcePlaceholderHeight(
  members: readonly { startLine: number; endLine: number }[],
) {
  if (members.length === 0) return MINIMUM_HEIGHT;
  const ranges = [...members].sort(
    (left, right) => left.startLine - right.startLine,
  );
  let rows = 0;
  let previousEnd: number | undefined;
  for (const { startLine, endLine } of ranges) {
    const start =
      previousEnd === undefined
        ? startLine
        : Math.max(startLine, previousEnd + 1);
    if (previousEnd !== undefined) {
      const gap = start - previousEnd - 1;
      rows += gap > UNFOLDED_GAP_LINES ? 1 : Math.max(0, gap);
    }
    if (endLine >= start) rows += endLine - start + 1;
    previousEnd = Math.max(previousEnd ?? endLine, endLine);
  }
  const height = rows * SOURCE_ROW_HEIGHT + ranges.length * UNIT_CHROME_HEIGHT;
  return Math.min(MAXIMUM_HEIGHT, Math.max(MINIMUM_HEIGHT, height));
}
