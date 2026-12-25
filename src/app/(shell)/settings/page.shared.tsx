import type { Metadata } from "next";
import { SettingsOverview } from "~/components/settings/settings-overview";
import { protectApplicationRoute } from "~/server/auth";
import { isLocalDeployment } from "~/server/deployment";
import { api } from "~/trpc/server";

export const metadata: Metadata = { title: "Settings" };

/** Renders the settings hub with live provider and AI status. */
export default async function SettingsPage() {
  await protectApplicationRoute();
  const localMode = isLocalDeployment();
  const [
    connections,
    repositories,
    digest,
    aiConfiguration,
    aiPlanUsage,
    team,
    agentTokens,
  ] = await Promise.all([
    api.provider.listConnections(),
    api.provider.listImportedRepositories(),
    api.digest.current(),
    localMode ? api.ai.configuration() : Promise.resolve(undefined),
    localMode ? Promise.resolve(null) : api.ai.planUsage(),
    localMode ? Promise.resolve(undefined) : api.team.current(),
    api.agent.tokens(),
  ]);
  return (
    <SettingsOverview
      localMode={localMode}
      agentTokens={agentTokens}
      connections={connections}
      repositories={repositories}
      digest={digest}
      aiConfiguration={aiConfiguration}
      aiPlanUsage={aiPlanUsage}
      team={team}
    />
  );
}
