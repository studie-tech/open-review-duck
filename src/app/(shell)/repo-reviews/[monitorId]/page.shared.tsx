import { redirect } from "next/navigation";
import { cockpitHref } from "~/lib/cockpit-section";

/**
 * Sends a monitored branch's own address to its place in the cockpit, so a
 * shared or typed link to the branch lands on it instead of a 404.
 */
export default async function RepoReviewMonitorPage({
  params,
}: {
  params: Promise<{ monitorId: string }>;
}) {
  const { monitorId } = await params;
  redirect(cockpitHref(monitorId));
}
