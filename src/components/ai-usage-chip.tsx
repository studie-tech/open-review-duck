"use client";

import { Sparkles } from "lucide-react";
import Link from "next/link";
import { LinkNavigationStatus } from "~/components/ui/link-status";
import { Spinner } from "~/components/ui/spinner";
import { localAiStatus } from "~/lib/ai-status";
import type { DeploymentMode } from "~/lib/deployment";
import { formatTokenCount } from "~/lib/token-usage";
import { cn } from "~/lib/utils";
import { api, type RouterOutputs } from "~/trpc/react";

// Phones show only the icon, so a dot carries the state the label would.
const localStateDotClassName = {
  off: "bg-fog",
  setup: "bg-lime",
  subscriber: "bg-addition",
  connected: "bg-addition",
} as const;

/** Renders a compact AI usage or status control for the workspace header. */
export function AiUsageChip({
  deploymentMode,
  initialPlanUsage,
  initialConfiguration,
}: {
  deploymentMode: DeploymentMode;
  initialPlanUsage?: RouterOutputs["ai"]["planUsage"];
  initialConfiguration?: RouterOutputs["ai"]["configuration"];
}) {
  const localMode = deploymentMode === "local";
  const configuration = api.ai.configuration.useQuery(undefined, {
    enabled: localMode,
    initialData: initialConfiguration,
    refetchOnWindowFocus: true,
  });
  const planUsage = api.ai.planUsage.useQuery(undefined, {
    enabled: !localMode,
    initialData: initialPlanUsage ?? undefined,
    refetchOnWindowFocus: true,
    // Running work adds to the total as it goes, so the chip follows it.
    refetchInterval: (query) =>
      (query.state.data?.activeJobs ?? 0) > 0 ? 15_000 : false,
  });
  const usage = planUsage.data ?? initialPlanUsage;
  const usagePercent = usage
    ? Math.min(100, (usage.usedTokens / usage.limitTokens) * 100)
    : 0;
  const resetLabel = usage?.resetsAt.toLocaleDateString("en-US", {
    timeZone: "UTC",
    month: "short",
    day: "numeric",
  });
  const localStatus = localAiStatus(configuration.data ?? null);
  const stateDotClassName = localMode
    ? localStateDotClassName[localStatus.state]
    : usagePercent >= 90
      ? "bg-coral"
      : undefined;
  const label = localMode
    ? localStatus.label
    : usage
      ? `${formatTokenCount(usage.usedTokens)}/${formatTokenCount(usage.limitTokens)}`
      : "AI";
  const running = usage?.runningTokens ?? 0;
  const detail = localMode
    ? localStatus.detail
    : usage
      ? `${running > 0 ? `Includes ${formatTokenCount(running)} from work still running, provisional until it finishes · ` : ""}${formatTokenCount(usage.remainingTokens)} left · resets ${resetLabel}`
      : "View AI usage and plans";
  const ariaLabel = localMode
    ? `AI assistant, ${localStatus.label}. ${localStatus.detail}`
    : usage
      ? `AI usage, ${formatTokenCount(usage.usedTokens)} of ${formatTokenCount(usage.limitTokens)} tokens used, ${detail}`
      : "AI usage";

  return (
    <>
      <Link
        href="/settings/ai"
        title={detail}
        aria-label={ariaLabel}
        className="text-mist hover:text-cloud hover:bg-surface-hover relative grid size-10 place-items-center rounded-xl border border-line bg-surface/75 px-0 transition sm:flex sm:h-9 sm:w-auto sm:gap-2 sm:px-2.5 sm:text-xs"
      >
        {stateDotClassName && (
          <span
            aria-hidden="true"
            data-ai-state-dot
            className={cn(
              "ring-ink absolute top-1.5 right-1.5 size-2 rounded-full ring-2 sm:hidden",
              stateDotClassName,
            )}
          />
        )}
        <LinkNavigationStatus
          idle={
            <Sparkles
              className="text-violet size-3.5 shrink-0"
              aria-hidden="true"
            />
          }
          pending={
            <Spinner className="navigation-pending-reveal text-violet size-3.5" />
          }
        />
        <span className="hidden tabular-nums sm:inline">{label}</span>
        {!localMode && running > 0 && (
          <span
            aria-hidden="true"
            data-ai-running
            title="Includes work still running"
            className="hidden size-1.5 animate-pulse rounded-full bg-amber-400 sm:block"
          />
        )}
        {!localMode && usage && (
          <span
            className="bg-surface-subtle hidden h-1 w-8 overflow-hidden rounded-full sm:block"
            role="progressbar"
            aria-label="Monthly AI token usage"
            aria-valuemin={0}
            aria-valuemax={usage.limitTokens}
            aria-valuenow={usage.usedTokens}
          >
            <span
              className={cn(
                "block h-full rounded-full",
                usagePercent >= 90 ? "bg-coral" : "bg-violet",
              )}
              style={{ width: `${usagePercent}%` }}
            />
          </span>
        )}
      </Link>
      {/*
        Polling changes the figures above without focus moving, so the running
        work is announced here. It is rounded, so a screen reader hears when
        work starts, grows noticeably or settles rather than every refresh.
      */}
      {!localMode && (
        <span role="status" aria-live="polite" className="sr-only">
          {running > 0
            ? `AI usage includes about ${formatTokenCount(running)} tokens from work still running.`
            : ""}
        </span>
      )}
    </>
  );
}
