import type { Metadata } from "next";
import { DashboardOverview } from "~/components/dashboard/dashboard-overview";
import { protectApplicationRoute } from "~/server/auth";
import { api } from "~/trpc/server";

export const metadata: Metadata = { title: "Dashboard" };

/** Renders the cross-workspace dashboard overview. */
export default async function DashboardPage() {
  await protectApplicationRoute();
  const [pullRequests, recentPullRequests, monitors] = await Promise.all([
    api.review.dashboard(),
    api.review.recentPullRequests(),
    api.repoReviews.list(),
  ]);
  return (
    <DashboardOverview
      initialPullRequests={pullRequests}
      initialRecentPullRequests={recentPullRequests}
      initialMonitors={monitors}
      fetchedAt={Date.now()}
    />
  );
}
