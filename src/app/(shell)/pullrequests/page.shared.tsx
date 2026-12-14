import type { Metadata } from "next";
import { PullRequestsContent } from "~/components/dashboard/dashboard-content";
import {
  CLOSED_HISTORY_PAGE_SIZE,
  INBOX_VIEW_PARAM,
  parseInboxView,
} from "~/lib/inbox-view";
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
  const initialView = parseInboxView(
    typeof view === "string" ? view : undefined,
  );
  // History rows are read only for a page opened on the closed view; every
  // other view needs just its counts.
  const [pullRequests, closedHistory] = await Promise.all([
    api.review.dashboard(),
    api.review.closedHistory({
      limit: initialView === "closed" ? CLOSED_HISTORY_PAGE_SIZE : 0,
    }),
  ]);
  return (
    <PullRequestsContent
      initialPullRequests={pullRequests}
      initialClosedHistory={closedHistory}
      initialView={initialView}
      fetchedAt={Date.now()}
    />
  );
}
