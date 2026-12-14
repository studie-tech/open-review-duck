"use client";

import { Ellipsis } from "lucide-react";
import {
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
} from "react";
import { ShortcutHint } from "~/components/command-center";
import type { KeyboardShortcut } from "~/lib/keyboard-shortcuts";
import { cn } from "~/lib/utils";
import { REVIEW_TOOLBAR_BUTTON_CLASS } from "./review-sync-status";

/** Keys the open menu navigates or activates with. */
const MENU_KEYS = new Set([
  "ArrowDown",
  "ArrowUp",
  "Home",
  "End",
  "Enter",
  " ",
]);

type ReviewHeaderMenuItemBase = {
  id: string;
  label: string;
  icon: ReactNode;
  shortcut?: KeyboardShortcut;
};

export type ReviewHeaderMenuItem = ReviewHeaderMenuItemBase &
  ({ disabled?: boolean; onSelect: () => void } | { href: string });

/**
 * Collects the review header's secondary actions behind one control.
 *
 * Narrow headers cannot fit the title beside every icon, and icons on a
 * touch screen have no hover label to explain them, so the menu names each
 * action in words.
 */
export function ReviewHeaderMenu({
  className,
  items,
  label = "More review actions",
  summary,
}: {
  className?: string;
  items: ReviewHeaderMenuItem[];
  label?: string;
  summary?: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const menuId = useId();
  const container = useRef<HTMLDivElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const toggle = useRef<HTMLButtonElement>(null);

  /** Lists the items a keyboard can land on. */
  const reachableItems = useCallback(
    () => [
      ...(menu.current?.querySelectorAll<HTMLElement>(
        '[role="menuitem"]:not(:disabled)',
      ) ?? []),
    ],
    [],
  );

  useEffect(() => {
    if (!open) return;
    reachableItems()[0]?.focus();
  }, [open, reachableItems]);

  /** Closes the menu and returns focus to the control that opened it. */
  const close = useCallback(() => {
    setOpen(false);
    toggle.current?.focus();
  }, []);

  useEffect(() => {
    if (!open) return;

    /** Closes the menu for a pointer that lands outside it. */
    function closeOnOutsidePointer(event: PointerEvent) {
      if (!container.current?.contains(event.target as Node)) setOpen(false);
    }

    /** Closes the menu without letting Escape reach the workspace. */
    function closeOnEscape(event: KeyboardEvent) {
      if (event.key !== "Escape") return;
      event.stopPropagation();
      close();
    }

    document.addEventListener("pointerdown", closeOnOutsidePointer);
    document.addEventListener("keydown", closeOnEscape, true);
    return () => {
      document.removeEventListener("pointerdown", closeOnOutsidePointer);
      document.removeEventListener("keydown", closeOnEscape, true);
    };
  }, [close, open]);

  /** Moves between items with the arrow keys and leaves the menu on Tab. */
  function navigateItems(event: ReactKeyboardEvent<HTMLDivElement>) {
    if (event.key === "Tab") {
      setOpen(false);
      return;
    }
    // The workspace moves its keyboard line picker on these keys from a
    // document listener; the menu owns them while it holds focus. Native
    // activation of the focused item still runs.
    if (MENU_KEYS.has(event.key)) event.stopPropagation();
    const items = reachableItems();
    if (items.length === 0) return;
    const current = items.indexOf(document.activeElement as HTMLElement);
    let next: number | undefined;
    if (event.key === "ArrowDown") next = (current + 1) % items.length;
    else if (event.key === "ArrowUp")
      next = (current - 1 + items.length) % items.length;
    else if (event.key === "Home") next = 0;
    else if (event.key === "End") next = items.length - 1;
    if (next === undefined) return;
    event.preventDefault();
    items[next]?.focus();
  }

  const itemClass =
    "hover:bg-surface-hover focus-visible:bg-surface-hover text-cloud flex min-h-11 w-full items-center gap-3 rounded-lg px-3 text-left text-xs outline-none transition disabled:cursor-not-allowed disabled:opacity-45";

  return (
    <div ref={container} className={cn("relative", className)}>
      <button
        ref={toggle}
        type="button"
        aria-label={label}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        onClick={() => setOpen((current) => !current)}
        className={cn(
          REVIEW_TOOLBAR_BUTTON_CLASS,
          open && "border-line bg-surface-subtle text-cloud",
        )}
      >
        <Ellipsis className="size-4" aria-hidden="true" />
      </button>
      {open && (
        <div
          ref={menu}
          id={menuId}
          role="menu"
          aria-label={label}
          onKeyDown={navigateItems}
          className="border-line bg-panel absolute top-full right-0 z-50 mt-2 max-h-[calc(100dvh-5.5rem)] w-[min(18rem,calc(100vw-1.5rem))] overflow-y-auto overscroll-contain rounded-xl border p-1 shadow-xl"
        >
          {summary && (
            <div className="border-line text-mist mb-1 border-b px-3 pt-2 pb-2.5 text-[11px] leading-4">
              {summary}
            </div>
          )}
          {items.map((item) => {
            const content = (
              <>
                <span className="text-mist grid size-4 shrink-0 place-items-center">
                  {item.icon}
                </span>
                <span className="min-w-0 flex-1">{item.label}</span>
                {item.shortcut && (
                  <ShortcutHint
                    shortcut={item.shortcut}
                    className="shrink-0 pointer-coarse:hidden"
                  />
                )}
              </>
            );
            if ("href" in item) {
              return (
                <a
                  key={item.id}
                  role="menuitem"
                  href={item.href}
                  target="_blank"
                  rel="noreferrer"
                  onClick={close}
                  className={itemClass}
                >
                  {content}
                </a>
              );
            }
            return (
              <button
                key={item.id}
                type="button"
                role="menuitem"
                disabled={item.disabled}
                onClick={() => {
                  close();
                  item.onSelect();
                }}
                className={itemClass}
              >
                {content}
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}
