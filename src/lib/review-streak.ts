const DAY_MS = 86_400_000;

/** Counts whole UTC days since the epoch. */
function utcDay(value: Date | number) {
  const time = typeof value === "number" ? value : value.getTime();
  return Math.floor(time / DAY_MS);
}

/**
 * The streak a reviewer holds right now.
 *
 * The stored streak is computed when sign-offs change, so it stays valid only
 * while the latest review day is today or yesterday (UTC). Once a whole day
 * passes without a sign-off the streak has ended, whatever the stored value.
 */
export function activeReviewStreak(
  storedStreak: number,
  lastReviewDate: Date | null | undefined,
  now: Date | number = Date.now(),
) {
  if (!lastReviewDate || storedStreak <= 0) return 0;
  return utcDay(now) - utcDay(lastReviewDate) <= 1 ? storedStreak : 0;
}
