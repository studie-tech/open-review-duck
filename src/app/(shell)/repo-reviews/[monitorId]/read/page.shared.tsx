import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { cache } from "react";
import { RepositoryReader } from "~/components/repo-reviews/repository-reader";
import { isTrpcNotFoundError } from "~/lib/trpc-errors";
import { protectApplicationRoute } from "~/server/auth";
import { api } from "~/trpc/server";
import { monitorIdSchema } from "~/validators/repo-reviews";

type RepositoryReadPageProps = { params: Promise<{ monitorId: string }> };

// The title and the page read the same monitor, so one request serves both.
const loadMonitor = cache((monitorId: string) =>
  api.repoReviews.get({ monitorId }),
);

/** Names the browser tab after the repository branch being read. */
export async function generateMetadata({
  params,
}: RepositoryReadPageProps): Promise<Metadata> {
  const input = monitorIdSchema.safeParse(await params);
  if (!input.success) return {};
  const monitor = await loadMonitor(input.data.monitorId).catch(() => null);
  if (!monitor) return {};
  return {
    title: `Read ${monitor.repositoryOwner}/${monitor.repositoryName} · ${monitor.branch}`,
  };
}

/**
 * Opens the complete repository reading path for one monitored branch.
 *
 * Only the branch is resolved here. The reader loads its file index from the
 * browser, so the page arrives at once and a repository of any size never
 * travels inside the document.
 */
export default async function RepositoryReadPage({
  params,
}: RepositoryReadPageProps) {
  await protectApplicationRoute();
  const input = monitorIdSchema.safeParse(await params);
  if (!input.success) notFound();
  const monitor = await loadMonitor(input.data.monitorId).catch((cause) => {
    if (isTrpcNotFoundError(cause)) notFound();
    throw cause;
  });
  return <RepositoryReader monitor={monitor} />;
}
