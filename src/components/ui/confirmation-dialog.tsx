"use client";

import { type ReactNode, useEffect, useId, useRef } from "react";
import { ShortcutHint } from "~/components/command-center";
import { Button } from "~/components/ui/button";
import { modalSurfaceClassName } from "~/components/ui/modal-surface";
import type { KeyboardShortcut } from "~/lib/keyboard-shortcuts";
import { cn } from "~/lib/utils";

type ConfirmationVariant = "primary" | "danger";

/**
 * Names the keystroke that confirms a dialog of each variant.
 *
 * A destructive action needs the modifier, so the Enter that opened the
 * dialog, or a reflexive second one, can only ever reach Cancel.
 */
export function confirmationShortcut(
  variant: ConfirmationVariant,
): KeyboardShortcut {
  return variant === "danger"
    ? [{ key: "Enter", mod: true }]
    : [{ key: "Enter" }];
}

/**
 * Picks the control a dialog of this variant starts on, and returns to after a
 * pending action leaves focus on a disabled button.
 */
function defaultControl(
  dialog: HTMLDialogElement,
  variant: ConfirmationVariant,
) {
  return dialog.querySelector<HTMLButtonElement>(
    variant === "danger"
      ? "button[data-confirmation-cancel]"
      : 'button[type="submit"]',
  );
}

/** Renders a keyboard-accessible confirmation dialog with consistent actions. */
export function ConfirmationDialog({
  confirmLabel,
  confirmVariant = "primary",
  description,
  icon,
  iconClassName,
  confirmDisabled = false,
  pending = false,
  pendingLabel,
  size = "md",
  title,
  onCancel,
  onConfirm,
}: {
  confirmLabel: string;
  confirmVariant?: ConfirmationVariant;
  description: ReactNode;
  icon?: ReactNode;
  iconClassName?: string;
  confirmDisabled?: boolean;
  pending?: boolean;
  pendingLabel?: ReactNode;
  /** `lg` gives room to a description that lays figures out side by side. */
  size?: "md" | "lg";
  title: string;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const generatedId = useId();
  const titleId = `${generatedId}-title`;
  const descriptionId = `${titleId}-description`;

  const shortcut = confirmationShortcut(confirmVariant);
  const initialVariant = useRef(confirmVariant);

  useEffect(() => {
    const element = dialog.current;
    const previousFocus = document.activeElement as HTMLElement | null;
    if (element && !element.open) {
      if (typeof element.showModal === "function") element.showModal();
      else element.setAttribute("open", "");
      // Opening a modal moves focus to its first tabbable element, which is
      // Cancel. A non-destructive dialog moves it on to the confirm action so
      // Enter does what the advertised shortcut says; a destructive one keeps
      // Cancel, so a single Enter can never delete anything.
      defaultControl(element, initialVariant.current)?.focus();
    }

    return () => {
      if (element?.open && typeof element.close === "function") element.close();
      previousFocus?.focus();
    };
  }, []);

  useEffect(() => {
    const element = dialog.current;
    if (pending || !element?.open) return;
    // Disabling the focused button while an action runs drops focus to the
    // document body, from where Tab and Enter no longer reach the dialog.
    if (!element.contains(document.activeElement)) {
      defaultControl(element, confirmVariant)?.focus();
    }
  }, [confirmVariant, pending]);

  useEffect(() => {
    /** Dismisses the modal independently of which element currently has focus. */
    function dismissOnEscape(event: KeyboardEvent) {
      if (event.key !== "Escape" || pending) return;
      event.preventDefault();
      event.stopPropagation();
      onCancel();
    }

    document.addEventListener("keydown", dismissOnEscape, true);
    return () => document.removeEventListener("keydown", dismissOnEscape, true);
  }, [onCancel, pending]);

  return (
    <dialog
      ref={dialog}
      aria-labelledby={titleId}
      aria-describedby={descriptionId}
      className={cn(
        modalSurfaceClassName,
        "z-[70] items-center justify-center p-4 backdrop:bg-black/65 backdrop:backdrop-blur-sm",
      )}
      onCancel={(event) => {
        event.preventDefault();
        if (!pending) onCancel();
      }}
    >
      <form
        className={cn(
          "bg-panel relative w-full rounded-2xl border border-line-strong p-5 shadow-2xl shadow-black/30 sm:p-6",
          size === "lg" ? "max-w-xl" : "max-w-md",
        )}
        onSubmit={(event) => {
          event.preventDefault();
          if (!pending && !confirmDisabled) onConfirm();
        }}
        onKeyDown={(event) => {
          if (
            confirmVariant !== "danger" ||
            event.key !== "Enter" ||
            !(event.metaKey || event.ctrlKey)
          ) {
            return;
          }
          event.preventDefault();
          if (!pending && !confirmDisabled) onConfirm();
        }}
      >
        {icon && (
          <div
            className={cn(
              "bg-coral/10 grid size-10 place-items-center rounded-xl",
              iconClassName,
            )}
          >
            {icon}
          </div>
        )}
        <h2
          id={titleId}
          className={cn(
            "text-cloud text-base font-semibold",
            icon ? "mt-4" : undefined,
          )}
        >
          {title}
        </h2>
        <div id={descriptionId} className="text-mist mt-2 text-sm leading-6">
          {description}
        </div>
        <div className="mt-6 flex justify-end gap-2">
          <Button
            type="button"
            variant="ghost"
            data-confirmation-cancel=""
            disabled={pending}
            onClick={onCancel}
          >
            Cancel
          </Button>
          <Button
            type="submit"
            variant={confirmVariant}
            disabled={pending || confirmDisabled}
          >
            {pending ? (
              pendingLabel
            ) : (
              <>
                {confirmLabel}
                <ShortcutHint shortcut={shortcut} />
              </>
            )}
          </Button>
        </div>
      </form>
    </dialog>
  );
}
