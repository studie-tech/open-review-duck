// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ConfirmationDialog } from "./confirmation-dialog";

afterEach(cleanup);

/** Renders a confirmation dialog test subject. */
function renderDialog({
  confirmVariant,
  onCancel = vi.fn(),
  onConfirm = vi.fn(),
  pending = false,
}: {
  confirmVariant?: "primary" | "danger";
  onCancel?: () => void;
  onConfirm?: () => void;
  pending?: boolean;
} = {}) {
  /** Builds the dialog for one pending state so a rerender can change it. */
  const dialog = (isPending: boolean) => (
    <ConfirmationDialog
      title="Reset this review?"
      description="All sign-offs will be cleared."
      confirmLabel="Reset review"
      confirmVariant={confirmVariant}
      pendingLabel="Resetting…"
      pending={isPending}
      onCancel={onCancel}
      onConfirm={onConfirm}
    />
  );
  const { rerender } = render(dialog(pending));
  return { setPending: (next: boolean) => rerender(dialog(next)) };
}

/**
 * Mimics a real `showModal`, which moves focus to the dialog's first tabbable
 * element. jsdom implements no such behaviour, so without this a dialog that
 * relies on React's autofocus passes here and still opens focused on Cancel in
 * a browser, where Enter dismisses instead of confirming.
 */
function withBrowserShowModal() {
  const original = Object.getOwnPropertyDescriptor(
    HTMLDialogElement.prototype,
    "showModal",
  );
  HTMLDialogElement.prototype.showModal = function showModal(
    this: HTMLDialogElement,
  ) {
    this.setAttribute("open", "");
    this.querySelector<HTMLElement>(
      "button, [href], input, select, textarea, [tabindex]:not([tabindex='-1'])",
    )?.focus();
  };
  return () => {
    if (original)
      Object.defineProperty(HTMLDialogElement.prototype, "showModal", original);
    else
      delete (HTMLDialogElement.prototype as { showModal?: unknown }).showModal;
  };
}

describe("ConfirmationDialog", () => {
  it("confirms with Enter after the browser moves focus on open", async () => {
    const restore = withBrowserShowModal();
    try {
      const user = userEvent.setup();
      const onConfirm = vi.fn();
      const onCancel = vi.fn();
      renderDialog({ onCancel, onConfirm });

      // Cancel is the first tabbable control, so the dialog must take focus
      // back for its own default action.
      expect(
        screen.getByRole("button", { name: /Reset review.*Enter/i }),
      ).toHaveFocus();

      await user.keyboard("{Enter}");

      expect(onConfirm).toHaveBeenCalledOnce();
      expect(onCancel).not.toHaveBeenCalled();
    } finally {
      restore();
    }
  });

  it("focuses and confirms the primary action with Enter", async () => {
    const user = userEvent.setup();
    const onConfirm = vi.fn();
    renderDialog({ onConfirm });

    const confirm = screen.getByRole("button", {
      name: /Reset review.*Enter/i,
    });
    expect(confirm).toHaveFocus();
    expect(confirm).toHaveTextContent(/Reset review/);
    expect(confirm).toHaveTextContent(/Enter|↵/);

    await user.keyboard("{Enter}");

    expect(onConfirm).toHaveBeenCalledOnce();
  });

  it("cancels with Escape", async () => {
    const user = userEvent.setup();
    const onCancel = vi.fn();
    renderDialog({ onCancel });

    await user.keyboard("{Escape}");

    expect(onCancel).toHaveBeenCalledOnce();
  });

  it("cancels with Escape even when focus has moved outside the dialog", async () => {
    const user = userEvent.setup();
    const onCancel = vi.fn();
    const outside = document.createElement("button");
    document.body.append(outside);
    renderDialog({ onCancel });
    outside.focus();

    await user.keyboard("{Escape}");

    expect(onCancel).toHaveBeenCalledOnce();
    outside.remove();
  });

  it("blocks confirmation and cancellation while pending", async () => {
    const user = userEvent.setup();
    const onCancel = vi.fn();
    const onConfirm = vi.fn();
    renderDialog({ onCancel, onConfirm, pending: true });

    await user.keyboard("{Enter}{Escape}");

    expect(onConfirm).not.toHaveBeenCalled();
    expect(onCancel).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "Resetting…" })).toBeDisabled();
  });

  it("starts a destructive dialog on Cancel so a single Enter deletes nothing", async () => {
    const restore = withBrowserShowModal();
    try {
      const user = userEvent.setup();
      const onConfirm = vi.fn();
      const onCancel = vi.fn();
      renderDialog({ confirmVariant: "danger", onCancel, onConfirm });

      expect(screen.getByRole("button", { name: "Cancel" })).toHaveFocus();

      await user.keyboard("{Enter}");

      expect(onCancel).toHaveBeenCalledOnce();
      expect(onConfirm).not.toHaveBeenCalled();
    } finally {
      restore();
    }
  });

  it("confirms a destructive dialog with the modifier shortcut it advertises", async () => {
    const user = userEvent.setup();
    const onConfirm = vi.fn();
    renderDialog({ confirmVariant: "danger", onConfirm });

    expect(
      screen.getByRole("button", { name: /Reset review.*(Ctrl|⌘)/i }),
    ).toBeInTheDocument();

    await user.keyboard("{Control>}{Enter}{/Control}");

    expect(onConfirm).toHaveBeenCalledOnce();
  });

  it("returns focus into the dialog when a pending action ends", () => {
    const { setPending } = renderDialog();
    const confirm = screen.getByRole("button", { name: /Reset review/i });
    expect(confirm).toHaveFocus();

    setPending(true);
    const outside = document.createElement("button");
    document.body.append(outside);
    outside.focus();
    outside.remove();
    expect(document.body).toHaveFocus();
    setPending(false);

    expect(screen.getByRole("button", { name: /Reset review/i })).toHaveFocus();
  });
});
