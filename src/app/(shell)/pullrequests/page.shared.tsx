import type { Metadata } from "next";
import { PullRequestsContent } from "~/components/dashboard/dashboard-content";
import { INBOX_VIEW_PARAM, parseInboxView } from "~/lib/inbox-view";
import { protectApplicationRoute } from "~/server/auth";
import { api } from "~/trpc/server";

export const metadata: Metadata = { title: "Pull requests" };

/** Renders the pull request review inbox. */
export default async function PullRequestsPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  await protectApplicationRoute();
  const view = (await searchParams)[INBOX_VIEW_PARAM];
  return (
    <PullRequestsContent
      initialPullRequests={await api.review.dashboard()}
      initialView={parseInboxView(typeof view === "string" ? view : undefined)}
      fetchedAt={Date.now()}
    />
  );
}
