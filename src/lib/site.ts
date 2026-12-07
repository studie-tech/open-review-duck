/** Canonical origin of the hosted ReviewDuck site; the apex domain redirects here. */
export const SITE_URL = "https://www.reviewduck.ai";

/** Hosted routes that need an account and should stay out of search indexes. */
export const PRIVATE_SITE_PATHS = [
  "/api/",
  "/dashboard",
  "/evaluations",
  "/local/",
  "/pullrequests",
  "/repo-reviews",
  "/review/",
  "/settings",
  "/sign-in",
  "/sign-up",
] as const;
