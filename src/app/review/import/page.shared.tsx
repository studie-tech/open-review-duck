import type { Metadata } from "next";
import { PullRequestImport } from "~/components/review/pull-request-import";
import { protectApplicationRoute } from "~/server/auth";

export const metadata: Metadata = { title: "Import pull request" };

/** Opens a provider PR link through the authenticated import workflow. */
export default async function PullRequestImportPage({
  searchParams,
}: {
  searchParams: Promise<{ url?: string | string[] }>;
}) {
  await protectApplicationRoute();
  const { url } = await searchParams;
  return (
    <PullRequestImport
      key={typeof url === "string" ? url : ""}
      url={typeof url === "string" ? url : ""}
    />
  );
}
