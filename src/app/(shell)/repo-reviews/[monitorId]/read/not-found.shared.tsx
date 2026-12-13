import { GitBranch, LayoutDashboard } from "lucide-react";
import { RecoveryLink, RecoveryPanel } from "~/components/recovery-panel";

/** Explains that a repository reading path is missing, keeping the shell around it. */
export default function RepositoryReadNotFound() {
  return (
    <RecoveryPanel
      layout="section"
      tone="neutral"
      eyebrow="404 · Repository review not found"
      title="This repository review doesn’t exist."
      description="The branch may no longer be monitored, its data may have been removed, or the link is incomplete."
      actions={
        <>
          <RecoveryLink
            href="/repo-reviews"
            icon={GitBranch}
            label="Open repo reviews"
            variant="primary"
          />
          <RecoveryLink
            href="/dashboard"
            icon={LayoutDashboard}
            label="Go to dashboard"
          />
        </>
      }
    />
  );
}
