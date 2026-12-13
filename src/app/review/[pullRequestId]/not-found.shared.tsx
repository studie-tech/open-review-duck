import { ArrowLeft, LayoutDashboard } from "lucide-react";
import { RecoveryLink, RecoveryPanel } from "~/components/recovery-panel";

/** Explains that a review link points at no pull request in this workspace. */
export default function ReviewNotFound() {
  return (
    <RecoveryPanel
      layout="screen"
      tone="neutral"
      eyebrow="404 · Review not found"
      title="This review doesn’t exist."
      description="The pull request may have been removed from ReviewDuck, belong to another workspace, or the link is incomplete."
      actions={
        <>
          <RecoveryLink
            href="/pullrequests"
            icon={ArrowLeft}
            label="Back to pull requests"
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
