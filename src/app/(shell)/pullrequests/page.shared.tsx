import type { Metadata } from "next";
import { PullRequestsContent } from "~/components/dashboard/dashboard-content";
import { protectApplicationRoute } from "~/server/auth";
import { api } from "~/trpc/server";

export const metadata: Metadata = { title: "Pull requests" };

/** Renders the pull request review inbox. */
export default async function PullRequestsPage() {
  await protectApplicationRoute();
  return (
    <PullRequestsContent
      initialPullRequests={await api.review.dashboard()}
      fetchedAt={Date.now()}
    />
  );
}
