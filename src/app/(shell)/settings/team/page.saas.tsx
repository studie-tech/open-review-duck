import type { Metadata } from "next";
import { TeamSettings } from "~/components/settings/team-settings";
import { protectApplicationRoute } from "~/server/auth";
import { api } from "~/trpc/server";

export const metadata: Metadata = { title: "Team" };

/** Renders the people of the current workspace and its invitations. */
export default async function TeamSettingsPage() {
  await protectApplicationRoute();
  return <TeamSettings initialTeam={await api.team.current()} />;
}
