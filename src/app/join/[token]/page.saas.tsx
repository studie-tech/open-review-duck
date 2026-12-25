import type { Metadata } from "next";
import { JoinWorkspace } from "~/components/join-workspace";
import { protectApplicationRoute } from "~/server/auth";
import { api } from "~/trpc/server";

export const metadata: Metadata = {
  title: "Join a workspace",
  // The address holds the invitation, so it must not reach other sites.
  referrer: "no-referrer",
  robots: { index: false, follow: false },
};

/** Renders the invitation behind a link. */
export default async function JoinPage({
  params,
}: {
  params: Promise<{ token: string }>;
}) {
  await protectApplicationRoute();
  const { token } = await params;
  const invitation = await api.team
    .invitation({ token })
    // A mistyped link is as unusable as an expired one.
    .catch(() => null);
  return <JoinWorkspace invitation={invitation} token={token} />;
}
