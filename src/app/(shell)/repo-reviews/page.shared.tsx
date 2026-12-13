import type { Metadata } from "next";
import { RepoReviewsContent } from "~/components/repo-reviews/repo-reviews-content";
import { parseCockpitSection } from "~/lib/cockpit-section";
import { protectApplicationRoute } from "~/server/auth";
import { api } from "~/trpc/server";

export const metadata: Metadata = { title: "Repo reviews" };

/** Renders the monitored-repository cockpit. */
export default async function RepoReviewsPage({
  searchParams,
}: {
  searchParams: Promise<{
    monitor?: string | string[];
    section?: string | string[];
  }>;
}) {
  await protectApplicationRoute();
  const { monitor, section } = await searchParams;
  const [evaluationAccess, monitors, repositories] = await Promise.all([
    api.evaluations.access(),
    api.repoReviews.list(),
    api.provider.listImportedRepositories(),
  ]);
  return (
    <RepoReviewsContent
      canEvaluate={evaluationAccess.allowed}
      initialMonitors={monitors}
      initialRepositories={repositories}
      initialMonitorId={typeof monitor === "string" ? monitor : undefined}
      initialSection={parseCockpitSection(section)}
      fetchedAt={Date.now()}
    />
  );
}
