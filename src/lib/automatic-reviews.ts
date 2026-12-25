/**
 * How many automatic reviews in a row one pull request gets.
 *
 * After that many, new revisions wait until a person starts a review, so a
 * branch that is pushed to all day cannot spend a month's allowance.
 */
export const AUTOMATIC_REVIEW_PAUSE_AFTER = 5;
