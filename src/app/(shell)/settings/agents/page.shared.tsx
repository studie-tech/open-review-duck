import type { Metadata } from "next";
import { headers } from "next/headers";
import { AgentSettings } from "~/components/settings/agent-settings";
import { env } from "~/env";
import { protectApplicationRoute } from "~/server/auth";
import { api } from "~/trpc/server";

export const metadata: Metadata = { title: "Coding agents" };

/** Renders the settings of what coding agents can read. */
export default async function AgentSettingsPage() {
  await protectApplicationRoute();
  const [tokens, requestHeaders] = await Promise.all([
    api.agent.tokens(),
    headers(),
  ]);
  const origin = env.APP_URL ?? `http://${requestHeaders.get("host")}`;
  return (
    <AgentSettings
      address={new URL("/api/mcp", origin).href}
      initialTokens={tokens}
    />
  );
}
