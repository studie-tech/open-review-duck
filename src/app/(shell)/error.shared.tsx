"use client";

import { usePathname } from "next/navigation";
import { RecoveryError } from "~/components/recovery-error";

/** Handles a failing workspace page inside the app shell, keeping its navigation. */
export default function ShellSectionError({
  error,
  retry,
}: {
  error: unknown;
  retry: () => void;
}) {
  const onDashboard = usePathname()?.startsWith("/dashboard") ?? false;
  return (
    <RecoveryError
      layout="section"
      backHref={onDashboard ? "/pullrequests" : "/dashboard"}
      backLabel={onDashboard ? "Open pull requests" : "Back to dashboard"}
      description="The data connection may still be waking up or temporarily unavailable. Your saved reviews and settings are safe."
      error={error}
      eyebrow="Page temporarily unavailable"
      logLabel="Workspace page failed to load"
      retry={retry}
      title="We couldn’t load this page."
    />
  );
}
