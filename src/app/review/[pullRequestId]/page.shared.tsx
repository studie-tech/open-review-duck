import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { cache } from "react";
import { ReviewWorkspace } from "~/components/review/review-workspace";
import { isTrpcNotFoundError } from "~/lib/trpc-errors";
import { protectApplicationRoute } from "~/server/auth";
import { api } from "~/trpc/server";

type ReviewPageProps = { params: Promise<{ pullRequestId: string }> };

// The title and the page read the same workspace, so one request serves both.
const loadReviewWorkspace = cache((pullRequestId: string) =>
  api.review.workspace({ pullRequestId }),
);

/** Names the browser tab after the pull request under review. */
export async function generateMetadata({
  params,
}: ReviewPageProps): Promise<Metadata> {
  const { pullRequestId } = await params;
  const data = await loadReviewWorkspace(pullRequestId).catch(() => null);
  if (!data) return {};
  return {
    title: `${data.pullRequest.title} · #${data.pullRequest.number}`,
  };
}

/** Renders the review page interface. */
export default async function ReviewPage({ params }: ReviewPageProps) {
  await protectApplicationRoute();
  const { pullRequestId } = await params;
  const data = await loadReviewWorkspace(pullRequestId).catch((cause) => {
    if (isTrpcNotFoundError(cause)) notFound();
    throw cause;
  });
  return <ReviewWorkspace key={data.pullRequest.id} initialData={data} />;
}
