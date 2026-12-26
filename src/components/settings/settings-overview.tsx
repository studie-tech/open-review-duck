import {
  ArrowRight,
  BellRing,
  Bot,
  PlugZap,
  SquareTerminal,
  UsersRound,
} from "lucide-react";
import Link from "next/link";
import type { ReactNode } from "react";
import { PageContainer } from "~/components/page-container";
import { PageHeader } from "~/components/page-header";
import { Button } from "~/components/ui/button";
import {
  LinkNavigationStatus,
  LinkPendingSpinner,
} from "~/components/ui/link-status";
import {
  aiProviderPresets,
  matchingAiProviderPreset,
} from "~/lib/ai-provider-presets";
import { localAiStatus } from "~/lib/ai-status";
import { providerLabel } from "~/lib/provider-labels";
import { formatTokenCount } from "~/lib/token-usage";
import { cn } from "~/lib/utils";
import type { RouterOutputs } from "~/trpc/react";

type Connection = RouterOutputs["provider"]["listConnections"][number];
type Repository = RouterOutputs["provider"]["listImportedRepositories"][number];
type AiConfiguration = RouterOutputs["ai"]["configuration"];
type AgentTokens = RouterOutputs["agent"]["tokens"];
type Digest = RouterOutputs["digest"]["current"];
type Team = RouterOutputs["team"]["current"];
type AiPlanUsage = NonNullable<RouterOutputs["ai"]["planUsage"]>;

type Tone = "ok" | "attention" | "muted";

const AI_MODE_LABELS: Record<string, string> = {
  off: "Off",
  on_demand: "On demand",
  automatic: "Automatic",
};

/** Formats a count with its singular or plural noun. */
function countLabel(count: number, singular: string, plural: string) {
  return `${count} ${count === 1 ? singular : plural}`;
}

/** Shows the host of a self-hosted provider connection, if it has one. */
function connectionHost(baseUrl: string | null) {
  if (!baseUrl) return null;
  try {
    return new URL(baseUrl).host;
  } catch {
    return baseUrl;
  }
}

/** Renders the settings hub with the live state of each integration. */
export function SettingsOverview({
  localMode,
  agentTokens,
  connections,
  repositories,
  digest,
  aiConfiguration,
  aiPlanUsage,
  team,
}: {
  localMode: boolean;
  agentTokens: AgentTokens;
  connections: Connection[];
  repositories: Repository[];
  digest: Digest;
  aiConfiguration?: AiConfiguration;
  aiPlanUsage?: AiPlanUsage | null;
  team?: Team;
}) {
  return (
    <PageContainer className="@container/settings">
      <PageHeader
        title="Settings"
        about={
          <>
            <p>Set up how you and your workspace use ReviewDuck:</p>
            <ul>
              <li>Connect the places your code comes from.</li>
              <li>
                {localMode
                  ? "Choose the AI model that explains and reviews code."
                  : "See how much AI your plan includes and when it runs."}
              </li>
              {team && <li>See and manage your team.</li>}
              <li>Send a daily list of waiting reviews to your team chat.</li>
              <li>Let your coding agent read your reviews.</li>
            </ul>
          </>
        }
      />
      <div className="grid grid-cols-1 gap-5 @min-[52rem]/settings:grid-cols-2">
        <ProviderSection
          connections={connections}
          repositories={repositories}
        />
        {localMode ? (
          <LocalAiSection configuration={aiConfiguration} />
        ) : (
          <SaasAiSection usage={aiPlanUsage ?? null} />
        )}
        {team && <TeamSection team={team} />}
        <DigestSection digest={digest} />
        <AgentSection tokens={agentTokens} />
      </div>
    </PageContainer>
  );
}

/** Summarizes provider connections and the repositories they bring in. */
function ProviderSection({
  connections,
  repositories,
}: {
  connections: Connection[];
  repositories: Repository[];
}) {
  const needsAttention = connections.filter(
    ({ id, credentialStatus }) =>
      credentialStatus !== "active" ||
      repositories.some(
        (repository) =>
          repository.connectionId === id && repository.intakeLastError,
      ),
  ).length;
  return (
    <SettingsSection
      icon={<PlugZap className="size-5" aria-hidden="true" />}
      title="Code providers"
      status={
        connections.length === 0
          ? { label: "Not connected", tone: "attention" }
          : needsAttention > 0
            ? {
                label: `${needsAttention} ${needsAttention === 1 ? "needs" : "need"} attention`,
                tone: "attention",
              }
            : { label: "Connected", tone: "ok" }
      }
      summary={
        connections.length === 0
          ? "Connect GitHub, GitLab, Azure DevOps, or Bitbucket to bring pull requests and repositories into ReviewDuck."
          : `${countLabel(connections.length, "connection", "connections")} · ${countLabel(repositories.length, "repository", "repositories")}`
      }
      href="/settings/providers"
      action={
        connections.length === 0 ? "Connect a provider" : "Manage providers"
      }
      primaryAction={connections.length === 0}
    >
      {connections.length > 0 && (
        <ul className="divide-y divide-line overflow-hidden rounded-2xl border border-line">
          {connections.map((connection) => {
            const connectionRepositories = repositories.filter(
              ({ connectionId }) => connectionId === connection.id,
            );
            const intakeError = connectionRepositories.some(
              ({ intakeLastError }) => intakeLastError,
            );
            const host = connectionHost(connection.baseUrl);
            return (
              <li
                key={connection.id}
                className="flex flex-wrap items-center gap-x-3 gap-y-1 bg-ink/25 px-4 py-3"
              >
                <span className="min-w-0 flex-1 basis-48">
                  <span className="block text-sm font-medium break-words">
                    {connection.displayName}
                  </span>
                  <span className="text-mist mt-0.5 block text-xs break-words">
                    {providerLabel(connection.provider)}
                    {host ? ` · ${host}` : ""} ·{" "}
                    {countLabel(
                      connectionRepositories.length,
                      "repository",
                      "repositories",
                    )}
                  </span>
                </span>
                {connection.credentialStatus !== "active" ? (
                  <StatusPill tone="attention">Reconnect</StatusPill>
                ) : intakeError ? (
                  <StatusPill tone="attention">Intake error</StatusPill>
                ) : null}
              </li>
            );
          })}
        </ul>
      )}
    </SettingsSection>
  );
}

/** Summarizes the local model provider and when assistance runs. */
function LocalAiSection({
  configuration,
}: {
  configuration?: AiConfiguration;
}) {
  const status = localAiStatus(configuration ?? null);
  const provider = configuration?.configuration;
  return (
    <SettingsSection
      icon={<Bot className="size-5" aria-hidden="true" />}
      title="AI assistant"
      status={{
        label: status.label,
        tone:
          status.state === "setup"
            ? "attention"
            : status.state === "off"
              ? "muted"
              : "ok",
      }}
      summary={
        status.state === "setup"
          ? "Connect a local model or add your own provider key to get explanations and AI reviews."
          : status.detail
      }
      href="/settings/ai"
      action={status.state === "setup" ? "Set up AI" : "Manage AI assistant"}
      primaryAction={status.state === "setup"}
    >
      {configuration && (
        <dl className="grid grid-cols-1 gap-2 @min-[24rem]/section:grid-cols-2">
          <Detail label="Assistance">
            {AI_MODE_LABELS[configuration.mode] ?? configuration.mode}
          </Detail>
          <Detail label="Model">
            {provider && "model" in provider && provider.model
              ? `${aiProviderPresets[matchingAiProviderPreset(provider.provider)].label} · ${provider.model}`
              : "Not configured"}
          </Detail>
        </dl>
      )}
    </SettingsSection>
  );
}

/** Summarizes the managed AI plan and this month's token usage. */
function SaasAiSection({ usage }: { usage: AiPlanUsage | null }) {
  const usagePercent = usage
    ? Math.min(100, (usage.usedTokens / usage.limitTokens) * 100)
    : 0;
  const resetLabel = usage?.resetsAt.toLocaleDateString("en-US", {
    timeZone: "UTC",
    month: "short",
    day: "numeric",
  });
  return (
    <SettingsSection
      icon={<Bot className="size-5" aria-hidden="true" />}
      title="AI assistant"
      status={
        usage
          ? {
              label: `${usage.tier.charAt(0).toUpperCase()}${usage.tier.slice(1)} plan`,
              tone: usagePercent >= 90 ? "attention" : "ok",
            }
          : { label: "Managed", tone: "ok" }
      }
      summary="ReviewDuck runs one managed, privacy-protected model for every account. Your plan sets the monthly token allowance."
      href="/settings/ai"
      action="Usage, preferences, and billing"
    >
      {usage && (
        <div className="rounded-2xl border border-line bg-ink/25 px-4 py-3">
          <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
            <p className="text-sm font-medium tabular-nums">
              {formatTokenCount(usage.usedTokens)} of{" "}
              {formatTokenCount(usage.limitTokens)} tokens used
            </p>
            <p className="text-mist text-xs">Resets {resetLabel}</p>
          </div>
          {usage.runningTokens > 0 && (
            <p className="text-fog mt-1 text-xs">
              Includes {formatTokenCount(usage.runningTokens)} from work still
              running (provisional)
            </p>
          )}
          <div
            role="progressbar"
            aria-label="Monthly AI token usage"
            aria-valuemin={0}
            aria-valuemax={usage.limitTokens}
            aria-valuenow={usage.usedTokens}
            className="bg-surface-subtle mt-3 h-1.5 overflow-hidden rounded-full"
          >
            <span
              className={cn(
                "block h-full rounded-full",
                usagePercent >= 90 ? "bg-coral" : "bg-violet",
              )}
              style={{ width: `${usagePercent}%` }}
            />
          </div>
        </div>
      )}
    </SettingsSection>
  );
}

/** Summarizes who works in the current workspace. */
function TeamSection({ team }: { team: Team }) {
  const alone = team.members.length === 1;
  return (
    <SettingsSection
      icon={<UsersRound className="size-5" aria-hidden="true" />}
      title="Team"
      status={
        alone
          ? { label: "Just you", tone: "muted" }
          : { label: `${team.members.length} people`, tone: "ok" }
      }
      summary={
        alone
          ? "Invite teammates to review with the same connections and repositories."
          : `${team.name} · ${countLabel(team.members.length, "person", "people")} share its connections and repositories.`
      }
      href="/settings/team"
      action={alone ? "Invite teammates" : "Manage the team"}
    />
  );
}

/** Summarizes where and when the daily digest is posted. */
function DigestSection({ digest }: { digest: Digest }) {
  return (
    <SettingsSection
      icon={<BellRing className="size-5" aria-hidden="true" />}
      title="Daily digest"
      status={
        !digest
          ? { label: "Off", tone: "muted" }
          : digest.lastError
            ? { label: "Not delivered", tone: "attention" }
            : digest.enabled
              ? { label: "On", tone: "ok" }
              : { label: "Paused", tone: "muted" }
      }
      summary={
        digest
          ? `Weekdays at ${String(digest.hour).padStart(2, "0")}:00, posted to ${digest.webhookHost}.`
          : "Get the pull requests that wait for you in Slack or another team chat every weekday."
      }
      href="/settings/digest"
      action={digest ? "Manage the digest" : "Set up the digest"}
    />
  );
}

/** Summarizes which coding agents can read the reviewer's reviews. */
function AgentSection({ tokens }: { tokens: AgentTokens }) {
  return (
    <SettingsSection
      icon={<SquareTerminal className="size-5" aria-hidden="true" />}
      title="Coding agents"
      status={
        tokens.length === 0
          ? { label: "Off", tone: "muted" }
          : { label: "On", tone: "ok" }
      }
      summary={
        tokens.length === 0
          ? "Let the agent you code with read your reviews, so it can fix what was found."
          : `Access with ${countLabel(tokens.length, "token", "tokens")}: ${tokens.map(({ label }) => label).join(", ")}`
      }
      href="/settings/agents"
      action={tokens.length === 0 ? "Connect an agent" : "Manage access"}
    />
  );
}

/** Renders one integration summary card with its primary action. */
function SettingsSection({
  icon,
  title,
  status,
  summary,
  href,
  action,
  primaryAction = false,
  children,
}: {
  icon: ReactNode;
  title: string;
  status: { label: string; tone: Tone };
  summary: string;
  href: string;
  action: string;
  primaryAction?: boolean;
  children?: ReactNode;
}) {
  return (
    <section
      aria-label={title}
      className="@container/section bg-surface/70 flex flex-col rounded-3xl border border-line p-5 sm:p-6"
    >
      <div className="flex flex-wrap items-center gap-3">
        <span className="text-lime grid size-11 shrink-0 place-items-center rounded-xl bg-lime/10">
          {icon}
        </span>
        <h2 className="min-w-0 flex-1 text-lg font-semibold">{title}</h2>
        <StatusPill tone={status.tone}>{status.label}</StatusPill>
      </div>
      <p className="text-mist mt-4 text-sm leading-6">{summary}</p>
      {children && <div className="mt-5">{children}</div>}
      <div className="mt-auto pt-6">
        <Button
          asChild
          variant={primaryAction ? "primary" : "secondary"}
          className="w-full @min-[24rem]/section:w-auto"
        >
          <Link href={href}>
            {action}
            <LinkNavigationStatus
              idle={<ArrowRight className="size-4" aria-hidden="true" />}
              pending={<LinkPendingSpinner />}
            />
          </Link>
        </Button>
      </div>
    </section>
  );
}

/** Renders a compact state label for a settings card or row. */
function StatusPill({ tone, children }: { tone: Tone; children: ReactNode }) {
  return (
    <span
      className={cn(
        "inline-flex shrink-0 items-center gap-1.5 rounded-full border px-2.5 py-1 text-[11px] font-medium",
        tone === "ok" && "border-addition/30 text-addition",
        tone === "attention" && "border-lime/30 bg-lime/[.06] text-lime",
        tone === "muted" && "text-mist border-line",
      )}
    >
      <span
        aria-hidden="true"
        className={cn(
          "size-1.5 rounded-full",
          tone === "ok" && "bg-addition",
          tone === "attention" && "bg-lime",
          tone === "muted" && "bg-fog",
        )}
      />
      {children}
    </span>
  );
}

/** Renders one labelled fact inside a settings card. */
function Detail({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="min-w-0 rounded-2xl border border-line bg-ink/25 px-4 py-3">
      <dt className="text-fog text-[10px] font-semibold tracking-[.1em] uppercase">
        {label}
      </dt>
      <dd className="mt-1 text-sm font-medium break-words">{children}</dd>
    </div>
  );
}
