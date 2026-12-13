"use client";

import { useEffect, useRef } from "react";

const reviewDialogFocusableSelector = [
  "button:not([disabled])",
  "[href]",
  "input:not([disabled])",
  "select:not([disabled])",
  "textarea:not([disabled])",
  "summary",
  "[tabindex]:not([tabindex='-1'])",
].join(", ");

/** Returns controls that can participate in an overlay's tab order. */
function reviewDialogControls(dialog: HTMLElement) {
  return [
    ...dialog.querySelectorAll<HTMLElement>(reviewDialogFocusableSelector),
  ].filter((control) => !control.closest("[inert], [hidden]"));
}

/**
 * Reports whether a native modal dialog above the overlay owns focus.
 *
 * A `showModal()` dialog, such as a confirmation opened from the overlay,
 * already confines focus and makes everything else inert, including the
 * overlay controls it may be rendered inside. Pulling focus to one of those
 * would land it on a control that cannot hold it.
 */
function nestedModalOpen(overlay: HTMLElement) {
  return [...document.querySelectorAll("dialog[open]")].some(
    (dialog) => dialog !== overlay,
  );
}

/**
 * Moves focus into a review overlay and restores it on close.
 *
 * With `trap`, the overlay is modal: Tab wraps at its edges and focus that
 * lands behind it is pulled back. Without it the overlay is a page in the
 * workspace, so only the initial focus and the restore apply and the
 * surrounding header stays reachable.
 */
export function useReviewDialogFocus<
  Initial extends HTMLElement = HTMLButtonElement,
>({ trap = true }: { trap?: boolean } = {}) {
  const dialogRef = useRef<HTMLElement>(null);
  const initialFocusRef = useRef<Initial>(null);

  useEffect(() => {
    const mountedDialog = dialogRef.current;
    if (!mountedDialog) return;
    const dialog: HTMLElement = mountedDialog;
    const previousFocus =
      document.activeElement instanceof HTMLElement
        ? document.activeElement
        : undefined;

    /** Focuses the preferred control, falling back inside the dialog. */
    function focusInitialControl() {
      const target =
        initialFocusRef.current ?? reviewDialogControls(dialog)[0] ?? dialog;
      target.focus();
    }

    /** Wraps Tab and Shift+Tab at the dialog boundaries. */
    function trapTab(event: KeyboardEvent) {
      if (event.key !== "Tab" || nestedModalOpen(dialog)) return;
      const controls = reviewDialogControls(dialog);
      const first = controls[0] ?? dialog;
      const last = controls.at(-1) ?? dialog;
      const active = document.activeElement;
      if (event.shiftKey && (active === first || !dialog.contains(active))) {
        event.preventDefault();
        last.focus();
      } else if (
        !event.shiftKey &&
        (active === last || !dialog.contains(active))
      ) {
        event.preventDefault();
        first.focus();
      }
    }

    /** Redirects programmatic or pointer focus that lands behind the overlay. */
    function containFocus(event: FocusEvent) {
      if (
        event.target instanceof Node &&
        !dialog.contains(event.target) &&
        !nestedModalOpen(dialog)
      ) {
        focusInitialControl();
      }
    }

    if (trap) {
      document.addEventListener("keydown", trapTab, true);
      document.addEventListener("focusin", containFocus, true);
    }
    focusInitialControl();

    return () => {
      document.removeEventListener("keydown", trapTab, true);
      document.removeEventListener("focusin", containFocus, true);
      if (previousFocus?.isConnected) previousFocus.focus();
    };
  }, [trap]);

  return { dialogRef, initialFocusRef };
}
