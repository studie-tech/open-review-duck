import { ArrowLeft, GitPullRequest, LayoutDashboard } from "lucide-react";
import type { Metadata } from "next";
import { RecoveryLink, RecoveryPanel } from "~/components/recovery-panel";
import { isLocalDeployment } from "~/server/deployment";

export const metadata: Metadata = {
  title: "Page not found",
  robots: { index: false },
};

/** Explains an unknown address and offers the ways back into ReviewDuck. */
export default function NotFound() {
  const local = isLocalDeployment();
  return (
    <RecoveryPanel
      layout="screen"
      tone="neutral"
      eyebrow="404 · Page not found"
      title="This page doesn’t exist."
      description="The link may be mistyped or out of date, or the page has moved. Your reviews and settings are unaffected."
      actions={
        local ? (
          <>
            <RecoveryLink
              href="/dashboard"
              icon={LayoutDashboard}
              label="Go to dashboard"
              variant="primary"
            />
            <RecoveryLink
              href="/pullrequests"
              icon={GitPullRequest}
              label="Open pull requests"
            />
          </>
        ) : (
          <>
            <RecoveryLink
              href="/"
              icon={ArrowLeft}
              label="Back to ReviewDuck"
              variant="primary"
            />
            <RecoveryLink
              href="/dashboard"
              icon={LayoutDashboard}
              label="Open dashboard"
            />
          </>
        )
      }
    />
  );
}
