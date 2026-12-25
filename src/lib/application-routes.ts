/** Hosted page that signs a visitor in. */
export const SIGN_IN_PATH = "/sign-in";

/** Hosted page that creates a new account. */
export const SIGN_UP_PATH = "/sign-up";

/** Page a signed-in visitor lands on when no other destination was asked for. */
export const WORKSPACE_PATH = "/dashboard";

/** Page that explains how a local owner authorizes a browser. */
export const LOCAL_SETUP_PATH = "/local/setup";

/** Top-level page sections that only an authenticated account can open. */
const APPLICATION_ROUTE_ROOTS = [
  "/dashboard",
  "/evaluations",
  "/join",
  "/pullrequests",
  "/repo-reviews",
  "/review",
  "/settings",
] as const;

/**
 * Returns whether a request path belongs to the authenticated application.
 *
 * Only whole path segments match, so `/review/abc` is an application page
 * while a public `/reviews` page would not be.
 */
export function isApplicationPath(pathname: string) {
  return APPLICATION_ROUTE_ROOTS.some(
    (root) => pathname === root || pathname.startsWith(`${root}/`),
  );
}
