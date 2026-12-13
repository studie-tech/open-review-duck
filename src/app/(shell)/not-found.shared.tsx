import { GitPullRequest, LayoutDashboard } from "lucide-react";
import { RecoveryLink, RecoveryPanel } from "~/components/recovery-panel";

/** Explains a missing workspace resource inside the app shell. */
export default function ShellNotFound() {
  return (
    <RecoveryPanel
      layout="section"
      tone="neutral"
      eyebrow="404 · Not found"
      title="We couldn’t find that."
      description="It may have been removed from your workspace, or the link is incomplete."
      actions={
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
      }
    />
  );
}
