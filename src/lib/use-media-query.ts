import { useSyncExternalStore } from "react";

/**
 * Follows a CSS media query.
 *
 * The server and the hydrating render use `serverMatches`; the browser's
 * answer takes over right after, so markup never mismatches during hydration.
 * Environments without `matchMedia` keep `serverMatches`.
 */
export function useMediaQuery(query: string, serverMatches: boolean) {
  return useSyncExternalStore(
    (onChange) => {
      if (typeof window.matchMedia !== "function") return () => {};
      const list = window.matchMedia(query);
      list.addEventListener("change", onChange);
      return () => list.removeEventListener("change", onChange);
    },
    () =>
      typeof window.matchMedia === "function"
        ? window.matchMedia(query).matches
        : serverMatches,
    () => serverMatches,
  );
}
