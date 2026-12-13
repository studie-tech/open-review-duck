"use client";

import { TriangleAlert } from "lucide-react";
import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import { ConfirmationDialog } from "~/components/ui/confirmation-dialog";
import { inAppNavigationTarget } from "~/lib/unsaved-changes";

/**
 * Asks before leaving a page with unsaved edits. Reloads, closed tabs, and
 * other origins get the browser's own prompt; in-app links get a dialog.
 * Render the returned element anywhere in the page.
 */
export function useUnsavedChangesGuard(
  dirty: boolean,
  description = "Your unsaved changes on this page will be lost.",
) {
  const router = useRouter();
  const [pendingHref, setPendingHref] = useState<string | null>(null);

  useEffect(() => {
    if (!dirty) return;
    /** Triggers the browser's leave-page prompt. */
    const confirmUnload = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = "";
    };
    /** Holds an in-app link click until the user confirms leaving. */
    const interceptLink = (event: MouseEvent) => {
      const href = inAppNavigationTarget(event, window.location);
      if (!href) return;
      event.preventDefault();
      event.stopPropagation();
      setPendingHref(href);
    };
    window.addEventListener("beforeunload", confirmUnload);
    // Capture runs before the framework's link handler, so the navigation
    // never starts unless the user confirms.
    document.addEventListener("click", interceptLink, true);
    return () => {
      window.removeEventListener("beforeunload", confirmUnload);
      document.removeEventListener("click", interceptLink, true);
    };
  }, [dirty]);

  return pendingHref ? (
    <ConfirmationDialog
      title="Leave without saving?"
      description={description}
      icon={<TriangleAlert className="text-coral size-5" />}
      confirmLabel="Leave page"
      confirmVariant="danger"
      onCancel={() => setPendingHref(null)}
      onConfirm={() => {
        setPendingHref(null);
        router.push(pendingHref);
      }}
    />
  ) : null;
}
