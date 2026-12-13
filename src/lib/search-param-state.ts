import { useEffect, useRef } from "react";

/**
 * Returns `search` with each update applied; `undefined` removes a parameter.
 *
 * The result is either empty or starts with `?`, so it can be appended to a
 * pathname as is. Unrelated parameters keep their order and values.
 */
export function searchWithParams(
  search: string,
  updates: Readonly<Record<string, string | undefined>>,
) {
  const params = new URLSearchParams(search);
  for (const [key, value] of Object.entries(updates)) {
    if (value === undefined) params.delete(key);
    else params.set(key, value);
  }
  const next = params.toString();
  return next ? `?${next}` : "";
}

/**
 * Mirrors view state into the address bar without a navigation.
 *
 * Next.js folds native history calls into its router, so a pushed view can be
 * reloaded, shared, and left with Back like any other page state.
 */
export function writeSearchParams(
  updates: Readonly<Record<string, string | undefined>>,
  mode: "push" | "replace" = "push",
) {
  const { hash, pathname, search } = window.location;
  const nextSearch = searchWithParams(search, updates);
  if (nextSearch === search) return;
  const url = `${pathname}${nextSearch}${hash}`;
  if (mode === "push") window.history.pushState(null, "", url);
  else window.history.replaceState(null, "", url);
}

/** Calls `onChange` with the current parameters after Back or Forward. */
export function useSearchParamsHistory(
  onChange: (params: URLSearchParams) => void,
) {
  const listener = useRef(onChange);
  useEffect(() => {
    listener.current = onChange;
  }, [onChange]);
  useEffect(() => {
    /** Restores view state from the entry the browser returned to. */
    function restore() {
      listener.current(new URLSearchParams(window.location.search));
    }
    window.addEventListener("popstate", restore);
    return () => window.removeEventListener("popstate", restore);
  }, []);
}
