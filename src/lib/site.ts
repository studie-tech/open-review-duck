/** Canonical origin of the hosted ReviewDuck site; the apex domain redirects here. */
export const SITE_URL = "https://www.reviewduck.ai";

/**
 * Hosted routes that need an account, which crawlers should not fetch.
 *
 * The sign-in and sign-up pages are deliberately absent: crawlers must be able
 * to fetch them to read the `noindex` they declare, or a linked URL can still
 * be indexed without its content.
 */
export const PRIVATE_SITE_PATHS = [
  "/api/",
  "/dashboard",
  "/evaluations",
  "/local/",
  "/pullrequests",
  "/repo-reviews",
  "/review/",
  "/settings",
] as const;
