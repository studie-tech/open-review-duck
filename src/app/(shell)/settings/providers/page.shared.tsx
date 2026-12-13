import type { Metadata } from "next";
import { ProviderSettings } from "~/components/settings/provider-settings";
import { env } from "~/env";
import { protectApplicationRoute } from "~/server/auth";
import { isLocalDeployment } from "~/server/deployment";
import { api } from "~/trpc/server";

export const metadata: Metadata = { title: "Code providers" };

/** Renders the provider settings page interface. */
export default async function ProviderSettingsPage() {
  await protectApplicationRoute();
  const [connections, repositories] = await Promise.all([
    api.provider.listConnections(),
    api.provider.listImportedRepositories(),
  ]);
  return (
    <ProviderSettings
      initialConnections={connections}
      initialRepositories={repositories}
      localMode={isLocalDeployment()}
      retentionLimits={{
        days: env.SOURCE_RETENTION_DAYS,
        snapshots: env.SOURCE_RETENTION_SNAPSHOTS,
      }}
    />
  );
}
