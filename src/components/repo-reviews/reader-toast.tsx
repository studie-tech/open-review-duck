"use client";

import type { ReactNode } from "react";
import { type ExternalToast, Toaster, toast } from "sonner";

const READER_TOASTER_ID = "repository-reader";

/** Routes one notification to the reader's own toaster. */
function inReader(data?: ExternalToast): ExternalToast {
  return { ...data, toasterId: READER_TOASTER_ID };
}

/**
 * Notifications raised by the repository reader.
 *
 * They go to the reader's toaster, which sits above its footer, so a toast
 * never covers the sign-off and file controls it is reporting on.
 */
export const readerToast = {
  success: (message: ReactNode, data?: ExternalToast) =>
    toast.success(message, inReader(data)),
  error: (message: ReactNode, data?: ExternalToast) =>
    toast.error(message, inReader(data)),
  info: (message: ReactNode, data?: ExternalToast) =>
    toast.info(message, inReader(data)),
};

/** Shows reader notifications clear of the reader's footer controls. */
export function ReaderToaster() {
  return (
    <Toaster
      id={READER_TOASTER_ID}
      richColors
      position="bottom-right"
      offset={{ bottom: 88, right: 24 }}
      mobileOffset={{ bottom: 80, left: 16, right: 16 }}
      toastOptions={{
        style: {
          background: "var(--app-surface)",
          border: "1px solid var(--app-border)",
          color: "var(--app-text)",
        },
      }}
    />
  );
}
