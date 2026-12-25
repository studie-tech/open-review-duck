"use client";

import {
  ArrowUpRight,
  Boxes,
  FolderSearch,
  MessageSquareText,
  ScanSearch,
} from "lucide-react";
import dynamic from "next/dynamic";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { toast } from "sonner";
import { PageContainer } from "~/components/page-container";
import {
  AiPreferencesForm,
  useAiPreferenceDraft,
} from "~/components/settings/ai-preferences-form";
import { AiPromptEditor } from "~/components/settings/ai-prompt-editor";
import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import { useUnsavedChangesGuard } from "~/components/unsaved-changes-guard";
import { useWorkspaceAdministrator } from "~/components/workspace-access";
import { hydratedQueryOptions } from "~/lib/hydration-clock";
import { formatTokenCount } from "~/lib/token-usage";
import { userFacingErrorMessage } from "~/lib/user-facing-error";
import { cn } from "~/lib/utils";
import { api, type RouterOutputs } from "~/trpc/react";

type Configuration = RouterOutputs["ai"]["configuration"];
type PlanUsage = NonNullable<RouterOutputs["ai"]["planUsage"]>;

const saasPreferenceDeployment = {
  kind: "saas",
  introduction:
    "Choose when ReviewDuck should spend tokens. The managed model and privacy controls are fixed by the SaaS deployment.",
  deepReviewDescription: {
    available: "Request evidence-backed findings after a new revision syncs.",
    unavailable:
      "Pull-request review needs a paid plan. A full review fans out one agent per changed file.",
  },
  autoPublishDescription: {
    available:
      "Post each publishable finding to the pull request when a review finishes. Leave this off to validate findings first.",
    unavailable:
      "Publishing findings automatically needs a paid plan. Free accounts review and post each finding themselves.",
  },
  reviewSummaryDescription: {
    available:
      "Keep one comment on the pull request that lists what the latest review found. Each review updates it.",
    unavailable: "A review summary needs a paid plan.",
  },
  tokenCapDescription:
    "Optional cap on one review. Leave empty to let a review use what is left of your monthly plan tokens. Work stops when they run out.",
  unavailableBadge: "Paid",
} as const;

const pricingTableFallback = (
  <div className="text-mist grid min-h-48 place-items-center text-sm">
    Loading subscription options…
  </div>
);

/** Loads Clerk's billing button after first paint, holding its space. */
const ManageSubscriptionButton = dynamic(
  () =>
    import("./ai-billing.saas").then(
      (module) => module.ManageSubscriptionButton,
    ),
  {
    ssr: false,
    loading: () => (
      <Button variant="secondary" className="w-full sm:w-auto" disabled>
        Manage subscription <ArrowUpRight className="size-4" />
      </Button>
    ),
  },
);

/** Loads Clerk's plan picker after first paint, holding its space. */
const AiPlansPricingTable = dynamic(
  () =>
    import("./ai-billing.saas").then((module) => module.AiPlansPricingTable),
  { ssr: false, loading: () => pricingTableFallback },
);

const planDetails = {
  free: { name: "Free", monthlyPrice: null },
  pro: { name: "Pro", monthlyPrice: 20 },
  growth: { name: "Growth", monthlyPrice: 50 },
  scale: { name: "Scale", monthlyPrice: 100 },
  ultra: { name: "Ultra", monthlyPrice: 200 },
} as const;

const paidPlanTiers = ["pro", "growth", "scale", "ultra"] as const;

const allowanceFormat = new Intl.NumberFormat("en-US", {
  notation: "compact",
  compactDisplay: "long",
  maximumFractionDigits: 1,
});

/** Spells an allowance out for prose: "100,000" or "20 million". */
function allowanceLabel(tokens: number) {
  return tokens >= 1_000_000
    ? allowanceFormat.format(tokens)
    : tokens.toLocaleString("en-US");
}

/** Joins phrases as prose: "a", "a or b", "a, b, or c". */
function listOr(items: readonly string[]) {
  if (items.length <= 2) return items.join(" or ");
  return `${items.slice(0, -1).join(", ")}, or ${items.at(-1)}`;
}

const tokenUses = [
  {
    icon: MessageSquareText,
    title: "Explanations",
    body: "What a review unit does, and answers to questions about a line.",
  },
  {
    icon: ScanSearch,
    title: "Pull request reviews",
    body: "Evidence-backed findings across the whole change.",
  },
  {
    icon: Boxes,
    title: "Grouping",
    body: "Changed code arranged into concepts to review together.",
  },
  {
    icon: FolderSearch,
    title: "Repository audits and compliance checks",
    body: "One agent per file across a whole branch, so these are by far the largest use. Each one shows its estimated cost before it starts, and you can stop it at any time.",
  },
];

/** Renders SaaS AI preferences, monthly usage, and Clerk subscription controls. */
export function SaasAiSettings({
  initialConfiguration,
  initialPlanUsage,
  fetchedAt,
}: {
  initialConfiguration: Configuration;
  initialPlanUsage: PlanUsage;
  fetchedAt: number;
}) {
  const administrator = useWorkspaceAdministrator();
  const router = useRouter();
  const utils = api.useUtils();
  const preferences = useAiPreferenceDraft(initialConfiguration);
  const [promptsDirty, setPromptsDirty] = useState(false);
  const leaveGuard = useUnsavedChangesGuard(
    preferences.dirty || promptsDirty,
    "You have unsaved AI settings on this page. Leave without saving them?",
  );
  // Read from the configuration rather than from `planUsage.subscribed`, so
  // this page and the review workspace gate on exactly one predicate.
  const deepReviewAvailable = initialConfiguration.deepReviewAvailable;
  const planUsage = api.ai.planUsage.useQuery(undefined, {
    ...hydratedQueryOptions(initialPlanUsage, fetchedAt),
    refetchInterval: (query) =>
      (query.state.data?.activeJobs ?? 0) > 0 ? 15_000 : false,
  });
  const usage = planUsage.data ?? initialPlanUsage;
  const currentPlan = planDetails[usage.tier];
  const usagePercent = Math.min(
    100,
    Math.round((usage.usedTokens / usage.limitTokens) * 100),
  );
  const resetLabel = usage.resetsAt.toLocaleDateString("en-US", {
    timeZone: "UTC",
    month: "long",
    day: "numeric",
  });
  const planTokenLimit = usage.limitTokens.toLocaleString("en-US");
  const save = api.ai.saveConfiguration.useMutation({
    onSuccess: () => {
      void Promise.all([
        utils.ai.configuration.invalidate(),
        utils.workspace.guidance.invalidate(),
      ]);
      router.refresh();
      toast.success("AI preferences saved");
    },
    onError: (error) => toast.error(userFacingErrorMessage(error)),
  });

  return (
    <PageContainer>
      <div className="flex flex-col justify-between gap-6 sm:flex-row sm:items-end">
        <div>
          <p className="text-violet text-xs font-semibold tracking-[.18em] uppercase">
            AI assistant
          </p>
          <h1 className="font-editorial mt-2 text-3xl font-medium tracking-[-.04em] sm:text-4xl">
            Usage, preferences, and billing
          </h1>
          <p className="text-mist mt-2 max-w-2xl text-sm leading-6">
            ReviewDuck manages one privacy-protected model for every account.
            Your plan controls how many tokens you can use each month. Work that
            is running when the allowance runs out stops there, and the
            allowance resets at the start of each month.
          </p>
        </div>
        <div className="flex w-full flex-col gap-2 sm:w-auto sm:flex-row">
          {usage.subscribed && <ManageSubscriptionButton />}
          <Button asChild variant="secondary" className="w-full sm:w-auto">
            <a href="#plans">
              {usage.subscribed ? "Change plan" : "View plans"}{" "}
              <ArrowUpRight className="size-4" />
            </a>
          </Button>
        </div>
      </div>

      <div className="mt-8 grid gap-4 lg:grid-cols-2 lg:items-stretch">
        <section
          aria-labelledby="ai-plan-usage-heading"
          className="bg-surface/70 flex h-full min-w-0 flex-col rounded-2xl border border-line p-5 sm:p-6"
        >
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div>
              <h2
                id="ai-plan-usage-heading"
                className="text-mist text-xs font-medium tracking-wide uppercase"
              >
                Monthly token usage
              </h2>
              <p className="text-fog mt-2 text-xs leading-5">
                {currentPlan.monthlyPrice
                  ? `${planTokenLimit} managed AI tokens each month for $${currentPlan.monthlyPrice} USD.`
                  : `${planTokenLimit} managed AI tokens included each month.`}
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <p className="text-lg font-semibold tracking-tight">
                {currentPlan.name}
              </p>
              <Badge
                className={
                  usage.subscribed
                    ? "border-violet/25 bg-violet/10 text-violet"
                    : undefined
                }
              >
                {usage.subscribed ? "Active" : "Current"}
              </Badge>
            </div>
          </div>
          <div className="@container mt-5 flex flex-1 flex-col gap-5">
            <p className="text-2xl font-semibold tracking-tight sm:text-3xl">
              <span className="tabular-nums">
                {usage.usedTokens.toLocaleString("en-US")}
              </span>{" "}
              <span className="text-mist text-base font-normal">
                / {planTokenLimit}
              </span>
            </p>
            {usage.runningTokens > 0 && (
              <p className="text-fog -mt-3 text-xs leading-5">
                Includes{" "}
                <span className="text-cloud tabular-nums">
                  {usage.runningTokens.toLocaleString("en-US")}
                </span>{" "}
                tokens from work still running. That part is provisional until
                the work finishes or is stopped.
              </p>
            )}
            {/*
              The figure above refreshes while work runs; a rounded copy is
              announced, so a screen reader hears meaningful changes only.
            */}
            <span role="status" aria-live="polite" className="sr-only">
              {usage.runningTokens > 0
                ? `Includes about ${formatTokenCount(usage.runningTokens)} tokens from work still running.`
                : ""}
            </span>
            <div
              className="bg-surface-subtle h-2 overflow-hidden rounded-full"
              role="progressbar"
              aria-label="Monthly AI token usage"
              aria-valuemin={0}
              aria-valuemax={usage.limitTokens}
              aria-valuenow={usage.usedTokens}
            >
              <div
                className={cn(
                  "h-full rounded-full transition-[width]",
                  usagePercent >= 90 ? "bg-lime" : "bg-violet",
                )}
                style={{ width: `${usagePercent}%` }}
              />
            </div>
            <dl className="grid grid-cols-1 gap-2 @xs:grid-cols-3">
              {[
                { label: "Used", value: `${usagePercent}%` },
                {
                  label: "Left",
                  value: formatTokenCount(usage.remainingTokens),
                },
                {
                  label: "Resets",
                  value: (
                    <time dateTime={usage.resetsAt.toISOString()}>
                      {resetLabel}
                    </time>
                  ),
                },
              ].map((stat) => (
                <div
                  key={stat.label}
                  className="bg-surface-subtle flex items-baseline justify-between gap-3 rounded-xl border border-line px-3 py-2.5 @xs:block"
                >
                  <dt className="text-fog text-xs">{stat.label}</dt>
                  <dd className="text-cloud text-sm font-medium tabular-nums @xs:mt-1">
                    {stat.value}
                  </dd>
                </div>
              ))}
            </dl>
            <div className="mt-auto border-t border-line pt-4">
              <h3 className="text-mist text-xs font-medium">
                What uses tokens
              </h3>
              <ul className="mt-3 grid gap-3">
                {tokenUses.map(({ icon: Icon, title, body }) => (
                  <li key={title} className="flex gap-3">
                    <span className="bg-violet/10 text-violet grid size-8 shrink-0 place-items-center rounded-lg">
                      <Icon className="size-4" aria-hidden="true" />
                    </span>
                    <span className="min-w-0">
                      <span className="text-cloud block text-sm font-medium">
                        {title}
                      </span>
                      <span className="text-fog block text-xs leading-5">
                        {body}
                      </span>
                    </span>
                  </li>
                ))}
              </ul>
              <p className="text-fog mt-3 text-xs leading-5">
                Reading, sign-offs and repository syncs never use tokens.
              </p>
            </div>
          </div>
        </section>

        <fieldset disabled={!administrator} className="contents">
          <AiPreferencesForm
            values={preferences.values}
            onValuesChange={preferences.setValues}
            deepReviewAvailable={deepReviewAvailable}
            deployment={
              administrator
                ? saasPreferenceDeployment
                : {
                    ...saasPreferenceDeployment,
                    introduction:
                      "How ReviewDuck spends tokens in this workspace. Only its administrators can change this.",
                  }
            }
            persistence={{
              pending: save.isPending,
              dirty: preferences.dirty,
              onSave: () =>
                save.mutate({
                  provider: "openrouter",
                  model: initialConfiguration.managedModel,
                  clearApiKey: false,
                  clearHeaders: false,
                  headers: {},
                  useManagedModels: true,
                  mode: preferences.values.mode,
                  reviewPullRequests: preferences.values.reviewPullRequests,
                  autoPublishFindings: preferences.values.autoPublishFindings,
                  publishReviewSummary: preferences.values.publishReviewSummary,
                  maxReviewTokens: preferences.maxReviewTokens.cap,
                }),
            }}
          />
        </fieldset>
      </div>

      {initialConfiguration.canEditPrompts && (
        <AiPromptEditor onDirtyChange={setPromptsDirty} />
      )}
      {leaveGuard}

      <section
        id="plans"
        aria-labelledby="ai-plans-heading"
        className="mt-4 scroll-mt-32 md:scroll-mt-20"
      >
        <div className="bg-surface/70 overflow-hidden rounded-2xl border border-line">
          <div className="border-b border-line px-5 py-5 sm:px-6">
            <h2 id="ai-plans-heading" className="text-base font-medium">
              {usage.subscribed ? "Change plan" : "Plans"}
            </h2>
            <p className="text-mist mt-1 max-w-3xl text-sm leading-6">
              {usage.subscribed
                ? `You are on ${currentPlan.name}. `
                : `The free plan includes ${allowanceLabel(usage.planLimits.free)} managed AI tokens a month. `}
              Paid plans include{" "}
              {listOr(
                paidPlanTiers.map(
                  (tier, index) =>
                    `${allowanceLabel(usage.planLimits[tier])}${index === 0 ? " tokens a month" : ""} on ${planDetails[tier].name} ($${planDetails[tier].monthlyPrice})`,
                ),
              )}
              , priced in USD. You can change or cancel at any time.
            </p>
          </div>
          <div className="p-5 sm:p-6">
            <div className="min-w-0 overflow-x-auto">
              <AiPlansPricingTable fallback={pricingTableFallback} />
            </div>
          </div>
        </div>
      </section>
    </PageContainer>
  );
}
