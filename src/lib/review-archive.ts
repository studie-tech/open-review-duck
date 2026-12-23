/**
 * How long a merged or closed pull request keeps its review analysis after
 * its last activity and its newest snapshot.
 *
 * Opening an archived pull request synchronizes it again, which rebuilds the
 * analysis from the provider; sign-offs, waits and comments are keyed to the
 * code, so they come back with it.
 */
export const ARCHIVE_AFTER_DAYS = 14;
