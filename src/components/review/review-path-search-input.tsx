"use client";

import {
  type Dispatch,
  type RefObject,
  type SetStateAction,
  useCallback,
  useState,
} from "react";
import { ShortcutHint } from "~/components/command-center";
import type { ReviewMode } from "~/lib/review-files";
import { reviewShortcuts } from "~/lib/review-shortcuts";

/**
 * Holds the sidebar query and marks the changes the workspace makes itself.
 *
 * `setPathSearch` is for workspace actions such as clearing the query after
 * navigation; the field shows those immediately. `setTypedPathSearch` only
 * records what the field already shows, so callers can apply it in a
 * transition without the field waiting for the workspace.
 */
export function useReviewPathSearch() {
  const [pathSearch, setTypedPathSearch] = useState("");
  const [pathSearchRevision, setPathSearchRevision] = useState(0);
  const setPathSearch = useCallback<Dispatch<SetStateAction<string>>>(
    (next) => {
      setTypedPathSearch(next);
      setPathSearchRevision((current) => current + 1);
    },
    [],
  );
  return { pathSearch, pathSearchRevision, setPathSearch, setTypedPathSearch };
}

/**
 * Filters the review sidebar without re-rendering the workspace per keystroke.
 *
 * The field owns what the reviewer is typing, so each key only renders this
 * input. The workspace receives the query through `onSearch`, which callers
 * wrap in a transition so filtering the path and files stays interruptible.
 * A new `revision` means the workspace set the query itself, and the field
 * shows that value instead.
 */
export function ReviewPathSearchInput({
  inputRef,
  mode,
  onSearch,
  revision,
  value,
}: {
  inputRef: RefObject<HTMLInputElement | null>;
  mode: ReviewMode;
  onSearch: (value: string) => void;
  revision: number;
  value: string;
}) {
  const [draft, setDraft] = useState(value);
  const [shownRevision, setShownRevision] = useState(revision);
  if (revision !== shownRevision) {
    setShownRevision(revision);
    setDraft(value);
  }

  /** Shows the query immediately and hands it to the workspace. */
  function search(next: string) {
    setDraft(next);
    onSearch(next);
  }

  return (
    <div className="relative mt-3">
      <input
        ref={inputRef}
        type="search"
        value={draft}
        onChange={(event) => search(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === "Escape") {
            search("");
            event.currentTarget.blur();
          }
        }}
        aria-label={
          mode === "path" ? "Filter review path" : "Filter changed files"
        }
        placeholder={mode === "path" ? "Find a symbol or file" : "Find a file"}
        className="bg-surface text-cloud focus:border-cyan/45 h-9 w-full rounded-lg border border-line px-3 pr-9 text-xs outline-none"
      />
      <ShortcutHint
        shortcut={reviewShortcuts.search}
        className="pointer-events-none absolute top-1/2 right-2 -translate-y-1/2"
      />
    </div>
  );
}
