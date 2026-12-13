import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { cache } from "react";
import { RepositoryReader } from "~/components/repo-reviews/repository-reader";
import { isTrpcNotFoundError } from "~/lib/trpc-errors";
import { protectApplicationRoute } from "~/server/auth";
import { api } from "~/trpc/server";

type RepositoryReadPageProps = { params: Promise<{ monitorId: string }> };

// The title and the page read the same monitor, so one request serves both.
const loadMonitor = cache((monitorId: string) =>
  api.repoReviews.get({ monitorId }),
);

/** Names the browser tab after the repository branch being read. */
export async function generateMetadata({
  params,
}: RepositoryReadPageProps): Promise<Metadata> {
  const { monitorId } = await params;
  const monitor = await loadMonitor(monitorId).catch(() => null);
  if (!monitor) return {};
  return {
    title: `Read ${monitor.repositoryOwner}/${monitor.repositoryName} · ${monitor.branch}`,
  };
}

/** Opens the complete repository reading path for one monitored branch. */
export default async function RepositoryReadPage({
  params,
}: RepositoryReadPageProps) {
  await protectApplicationRoute();
  const { monitorId } = await params;
  const monitor = await loadMonitor(monitorId).catch((cause) => {
    if (isTrpcNotFoundError(cause)) notFound();
    throw cause;
  });
  const data = await api.review.workspace({
    pullRequestId: monitor.pullRequestId,
  });
  return <RepositoryReader initialData={data} monitor={monitor} />;
}
