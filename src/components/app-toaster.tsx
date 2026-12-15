"use client";

import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { Toaster } from "sonner";

/** Reports whether a dialog was opened with `showModal()`. */
function isModalDialog(dialog: HTMLDialogElement) {
  if (!dialog.open) return false;
  try {
    return dialog.matches(":modal");
  } catch {
    // Engines without `:modal` only ever open these dialogs modally here.
    return true;
  }
}

/**
 * Returns the element toasts must live in to stay visible and interactive.
 *
 * A modal dialog sits in the browser's top layer and makes everything outside
 * it inert, so a toaster left in the page would render underneath its
 * backdrop and could not be read or dismissed. `opened` keeps the order the
 * modals appeared in, because the most recent one is painted on top.
 */
export function toastContainer(
  document: Document,
  opened: HTMLDialogElement[],
) {
  const modals = [...document.querySelectorAll("dialog")].filter(isModalDialog);
  for (let index = opened.length - 1; index >= 0; index -= 1) {
    const dialog = opened[index];
    if (dialog && !modals.includes(dialog)) opened.splice(index, 1);
  }
  for (const dialog of modals) {
    if (!opened.includes(dialog)) opened.push(dialog);
  }
  return opened.at(-1) ?? document.body;
}

/** Renders the app toaster interface above whichever modal dialog is open. */
export function AppToaster() {
  const [host, setHost] = useState<HTMLElement>();

  useEffect(() => {
    const element = document.createElement("div");
    element.dataset.appToaster = "";
    // Out of flow, so it never becomes a flex item of a centred dialog.
    element.style.position = "absolute";
    const opened: HTMLDialogElement[] = [];
    /** Moves the toaster into the topmost modal, or back to the page. */
    function place() {
      const container = toastContainer(document, opened);
      if (element.parentElement !== container) container.append(element);
    }
    const observer = new MutationObserver(place);
    observer.observe(document.body, {
      attributeFilter: ["open"],
      childList: true,
      subtree: true,
    });
    place();
    setHost(element);
    return () => {
      observer.disconnect();
      element.remove();
    };
  }, []);

  if (!host) return null;
  return createPortal(
    <Toaster
      richColors
      position="bottom-right"
      // Long enough to read a description and reach an action button.
      duration={6_000}
      toastOptions={{
        style: {
          background: "var(--app-surface)",
          border: "1px solid var(--app-border)",
          color: "var(--app-text)",
        },
      }}
    />,
    host,
  );
}
