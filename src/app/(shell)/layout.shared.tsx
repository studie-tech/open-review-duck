import { AppShell } from "~/components/app-shell";
import { ApplicationProviders } from "~/components/application-providers";
import { protectApplicationRoute } from "~/server/auth";
import { isLocalDeployment } from "~/server/deployment";
import { api } from "~/trpc/server";

/** Renders the shared app shell around the dashboard and settings sections. */
export default async function ShellLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  await protectApplicationRoute();
  const local = isLocalDeployment();
  const [
    guidance,
    initialAiConfiguration,
    initialAiPlanUsage,
    evaluationAccess,
    workspaces,
  ] = await Promise.all([
    api.workspace.guidance(),
    local ? api.ai.configuration() : Promise.resolve(undefined),
    local ? Promise.resolve(null) : api.ai.planUsage(),
    api.evaluations.access(),
    // The local appliance has a single workspace.
    local ? Promise.resolve([]) : api.team.workspaces(),
  ]);
  return (
    <ApplicationProviders>
      <AppShell
        canEvaluate={evaluationAccess.allowed}
        initialGuidance={guidance}
        initialAiConfiguration={initialAiConfiguration}
        initialAiPlanUsage={initialAiPlanUsage}
        workspaces={workspaces}
        deploymentMode={local ? "local" : "saas"}
      >
        {children}
      </AppShell>
    </ApplicationProviders>
  );
}
