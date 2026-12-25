"use client";

import {
  Activity,
  ArrowRight,
  BookOpenCheck,
  CheckCircle2,
  Clock3,
  Code2,
  GitBranch,
  GitPullRequest,
  PlugZap,
  ShieldCheck,
  Sparkles,
} from "lucide-react";
import Link from "next/link";
import { useEffect, useMemo, useRef } from "react";

import { DashboardSyncPanel } from "~/components/dashboard/dashboard-panels";
import { PageContainer } from "~/components/page-container";
import { useLiveRepositoryProgress } from "~/components/repo-reviews/use-live-repository-progress";
import { Button } from "~/components/ui/button";
import {
  LinkNavigationStatus,
  LinkPendingSpinner,
} from "~/components/ui/link-status";
import { hydratedQueryOptions } from "~/lib/hydration-clock";
import { inboxViewHref } from "~/lib/inbox-view";
import { nextReviewAction } from "~/lib/next-review-action";
import { countLabel } from "~/lib/plural";
import { prioritizeInbox } from "~/lib/priority-inbox";
import { formatRelativeTime, useRelativeClock } from "~/lib/relative-time";
import { activeRunStatuses } from "~/lib/repository-run-progress";
import { partitionReviewQueue } from "~/lib/review-queue";
import {
  type SidebarGuidanceCard,
  sidebarGuidance,
} from "~/lib/sidebar-guidance";
import { followActiveReviewJobs } from "~/lib/sync-progress";
import { cn } from "~/lib/utils";
import { api, type RouterOutputs } from "~/trpc/react";

type PullRequests = RouterOutputs["review"]["dashboard"];
type RecentPullRequests = RouterOutputs["review"]["recentPullRequests"];
type Monitors = RouterOutputs["repoReviews"]["list"];
type Monitor = Monitors[number];
type ActivityKind = "pull-request" | "repository" | "code" | "compliance";

interface WorkspaceActivity {
  id: string;
  kind: ActivityKind;
  title: string;
  detail: string;
  date: Date;
  href: string;
}

/** Chooses the latest durable timestamp represented by one monitor. */
function monitorActivityDate(monitor: Monitor) {
  const candidates = [
    monitor.latestCodeRun?.completedAt ?? monitor.latestCodeRun?.createdAt,
    monitor.latestComplianceRun?.completedAt ??
      monitor.latestComplianceRun?.createdAt,
    monitor.snapshot?.createdAt,
    monitor.lastSyncedAt,
    monitor.lastCheckedAt,
    monitor.createdAt,
  ].filter((value): value is Date => Boolean(value));
  return new Date(
    Math.max(...candidates.map((candidate) => candidate.getTime())),
  );
}

/** Ranks repository work by errors, changed code, and unread understanding. */
function monitorAttentionScore(monitor: Monitor) {
  if (monitor.lastError) return 4;
  if (monitor.progress.changed > 0) return 3;
  if (monitor.progress.unseen > 0) return 2;
  if (monitor.activeSync) return 1;
  return 0;
}

/** Builds one combined, chronologically ordered activity stream. */
function workspaceActivity(
  pullRequests: RecentPullRequests,
  monitors: Monitors,
): WorkspaceActivity[] {
  const activities: WorkspaceActivity[] = pullRequests.map((pullRequest) => ({
    id: `pull-request:${pullRequest.id}`,
    kind: "pull-request",
    title: pullRequest.title,
    detail: `${pullRequest.repositoryOwner}/${pullRequest.repositoryName} #${pullRequest.number} · updated`,
    date: pullRequest.updatedAt,
    href: `/review/${pullRequest.id}`,
  }));

  for (const monitor of monitors) {
    const href = `/repo-reviews?monitor=${encodeURIComponent(monitor.id)}`;
    if (monitor.snapshot) {
      activities.push({
        id: `repository:${monitor.id}:${monitor.snapshot.id}`,
        kind: "repository",
        title:
          monitor.progress.changed > 0
            ? `${monitor.progress.changed} review ${monitor.progress.changed === 1 ? "unit changed" : "units changed"}`
            : "Repository snapshot refreshed",
        detail: `${monitor.repositoryOwner}/${monitor.repositoryName} · ${monitor.branch}`,
        date: monitor.snapshot.createdAt,
        href,
      });
    }
    for (const [kind, run] of [
      ["code", monitor.latestCodeRun],
      ["compliance", monitor.latestComplianceRun],
    ] as const) {
      if (!run) continue;
      const label = kind === "code" ? "Code audit" : "Compliance check";
      activities.push({
        id: `${kind}:${run.id}`,
        kind,
        title: `${label} ${run.status.replaceAll("_", " ")}`,
        detail: `${monitor.repositoryOwner}/${monitor.repositoryName} · ${monitor.branch}`,
        date: run.completedAt ?? run.createdAt,
        href,
      });
    }
  }

  return activities
    .sort((left, right) => right.date.getTime() - left.date.getTime())
    .slice(0, 6);
}

/** Renders a calm workspace overview that routes users to the right review mode. */
export function DashboardOverview({
  initialPullRequests,
  initialRecentPullRequests,
  initialMonitors,
  fetchedAt,
}: {
  initialPullRequests: PullRequests;
  initialRecentPullRequests: RecentPullRequests;
  initialMonitors: Monitors;
  fetchedAt: number;
}) {
  const now = useRelativeClock(fetchedAt);
  const activeSyncs = api.review.activeSyncs.useQuery(undefined, {
    refetchOnMount: "always",
    refetchOnWindowFocus: true,
    refetchInterval: followActiveReviewJobs,
  });
  const pullRequestsQuery = api.review.dashboard.useQuery(
    undefined,
    hydratedQueryOptions(initialPullRequests, fetchedAt),
  );
  const recentPullRequestsQuery = api.review.recentPullRequests.useQuery(
    undefined,
    hydratedQueryOptions(initialRecentPullRequests, fetchedAt),
  );
  const monitorsQuery = api.repoReviews.list.useQuery(
    undefined,
    hydratedQueryOptions(initialMonitors, fetchedAt),
  );
  const hadActiveSync = useRef(false);
  useEffect(() => {
    const hasActiveSync = (activeSyncs.data?.length ?? 0) > 0;
    if (hadActiveSync.current && !hasActiveSync) {
      void pullRequestsQuery.refetch();
      void recentPullRequestsQuery.refetch();
      void monitorsQuery.refetch();
    }
    hadActiveSync.current = hasActiveSync;
  }, [
    activeSyncs.data,
    monitorsQuery,
    pullRequestsQuery,
    recentPullRequestsQuery,
  ]);
  const pullRequests = pullRequestsQuery.data ?? initialPullRequests;
  const recentPullRequests =
    recentPullRequestsQuery.data ?? initialRecentPullRequests;
  // The queue read holds only open work; the activity feed also spans the
  // merged and closed history, so either one says whether any exist.
  const hasPullRequests =
    pullRequests.length > 0 || recentPullRequests.length > 0;
  const monitors = monitorsQuery.data ?? initialMonitors;
  useLiveRepositoryProgress(monitors, monitorsQuery.dataUpdatedAt);
  const { needsReview, reviewed } = useMemo(
    () => partitionReviewQueue(pullRequests),
    [pullRequests],
  );
  const prioritizedPullRequests = useMemo(
    () => prioritizeInbox(needsReview),
    [needsReview],
  );
  const sortedMonitors = useMemo(
    () =>
      [...monitors].sort((left, right) => {
        const attention =
          monitorAttentionScore(right) - monitorAttentionScore(left);
        if (attention !== 0) return attention;
        return (
          monitorActivityDate(right).getTime() -
          monitorActivityDate(left).getTime()
        );
      }),
    [monitors],
  );
  const activities = useMemo(
    () => workspaceActivity(recentPullRequests, monitors),
    [monitors, recentPullRequests],
  );
  const nextPullRequest = prioritizedPullRequests[0];
  const nextMonitor = sortedMonitors[0];
  const inProgressCount = needsReview.filter(
    ({ signedUnits }) => signedUnits > 0,
  ).length;
  const repositoryAttentionCount = monitors.filter(
    ({ progress, lastError }) =>
      progress.changed > 0 || progress.unseen > 0 || Boolean(lastError),
  ).length;
  const unreadUnits = monitors.reduce(
    (total, { progress }) => total + progress.unseen,
    0,
  );
  const activeRepositoryWork = monitors.filter(
    ({ activeSync, latestCodeRun, latestComplianceRun }) =>
      activeSync ||
      [latestCodeRun?.status, latestComplianceRun?.status].some((status) =>
        activeRunStatuses.has(status ?? ""),
      ),
  ).length;
  const attentionCount = needsReview.length + repositoryAttentionCount;
  const attentionParts = [
    needsReview.length > 0 && countLabel(needsReview.length, "pull request"),
    repositoryAttentionCount > 0 &&
      countLabel(
        repositoryAttentionCount,
        "monitored repository",
        "monitored repositories",
      ),
  ].filter((part): part is string => Boolean(part));
  // The shell already loaded the onboarding state, so this reads its cache.
  const guidanceQuery = api.workspace.guidance.useQuery();
  const guidance = guidanceQuery.data
    ? sidebarGuidance(guidanceQuery.data)
    : null;
  const needsProvider = guidance?.kind === "provider";
  // Connecting code comes before everything else; finishing AI setup only
  // takes the header once there is no review work waiting.
  const setupStep =
    needsProvider || (guidance?.kind === "ai" && attentionCount === 0)
      ? guidance
      : null;

  return (
    <PageContainer className="@container/dashboard">
      <header className="grid gap-8 @min-[60rem]/dashboard:grid-cols-[minmax(0,1fr)_auto] @min-[60rem]/dashboard:items-end">
        <div>
          <div className="flex items-center gap-2 text-xs font-semibold tracking-[.18em] text-lime uppercase">
            <Sparkles className="size-4" /> Workspace overview
          </div>
          <h1 className="font-editorial mt-3 max-w-3xl text-4xl font-medium tracking-[-.045em] text-balance sm:text-5xl">
            Choose where to focus.
          </h1>
          <p className="mt-3 max-w-2xl text-sm leading-6 text-mist">
            Review proposed changes before they merge, or keep your
            understanding of an entire repository current over time.
          </p>
        </div>
        {setupStep ? (
          <SetupStep step={setupStep} />
        ) : (
          <div
            className={cn(
              "flex items-start gap-3 rounded-2xl border px-4 py-3 @min-[60rem]/dashboard:max-w-md",
              attentionCount > 0
                ? "border-coral/25 bg-coral/[.06]"
                : "border-lime/25 bg-lime/[.06]",
            )}
          >
            {attentionCount > 0 ? (
              <Activity className="mt-0.5 size-4 shrink-0 text-coral" />
            ) : (
              <CheckCircle2 className="mt-0.5 size-4 shrink-0 text-lime" />
            )}
            <div>
              <p className="text-sm font-medium">
                {attentionCount > 0
                  ? `${countLabel(attentionCount, "item")} ${attentionCount === 1 ? "needs" : "need"} your attention`
                  : "Your workspace is caught up"}
              </p>
              <p className="mt-1 text-xs leading-5 text-mist">
                {attentionCount > 0
                  ? `${attentionParts.join(" and ")}.`
                  : "New pull requests and repository changes will surface here."}
              </p>
            </div>
          </div>
        )}
      </header>

      <div className="mt-8">
        <DashboardSyncPanel synchronizing={activeSyncs.data ?? []} />
      </div>

      <div className="mt-10 grid grid-cols-1 gap-5 @min-[60rem]/dashboard:grid-cols-[minmax(0,1fr)_22rem] @min-[100rem]/dashboard:grid-cols-[minmax(0,2fr)_minmax(24rem,1fr)]">
        <section
          className="grid grid-cols-1 gap-5 @min-[46rem]/dashboard:grid-cols-2 @min-[60rem]/dashboard:col-span-2 @min-[100rem]/dashboard:col-span-1"
          aria-label="Review modes"
        >
          <ReviewModeCard
            icon={GitPullRequest}
            eyebrow="Change review"
            title="Pull requests"
            description="Inspect a bounded change, follow its logic, and sign off before it merges."
            href={needsProvider ? "/settings/providers" : "/pullrequests"}
            action={
              needsProvider ? "Connect provider" : "Open pull request inbox"
            }
            accent="coral"
            metrics={[
              [needsReview.length, "Need review", inboxViewHref("all")],
              [inProgressCount, "In progress", inboxViewHref("continue")],
              [reviewed.length, "Awaiting merge", inboxViewHref("reviewed")],
            ]}
          >
            {nextPullRequest ? (
              <Link
                href={`/review/${nextPullRequest.id}`}
                className="group flex items-center gap-3 rounded-2xl border border-line bg-ink/25 p-4 transition hover:border-coral/30 hover:bg-surface-hover"
              >
                <span className="grid size-9 shrink-0 place-items-center rounded-xl bg-coral/10 text-coral">
                  <GitPullRequest className="size-4" />
                </span>
                <span className="min-w-0 flex-1">
                  <span className="text-fog text-[10px] font-semibold tracking-[.1em] uppercase">
                    Next pull request
                  </span>
                  <span className="mt-1 line-clamp-2 text-sm font-medium break-words">
                    {nextPullRequest.title}
                  </span>
                  <span className="mt-1 block text-xs text-mist break-words">
                    {nextPullRequest.repositoryOwner}/
                    {nextPullRequest.repositoryName} #{nextPullRequest.number} ·{" "}
                    <span className="text-cloud">
                      {nextReviewAction(nextPullRequest).label}
                    </span>
                  </span>
                </span>
                <ArrowRight className="size-4 shrink-0 text-mist transition group-hover:translate-x-0.5 group-hover:text-cloud" />
              </Link>
            ) : (
              <ModeEmptyState
                icon={CheckCircle2}
                title={
                  hasPullRequests
                    ? "Pull requests caught up"
                    : "No pull requests yet"
                }
                detail={
                  hasPullRequests
                    ? "Finished work remains available in the pull request history."
                    : needsProvider
                      ? "Connect GitHub, GitLab, Azure DevOps, or Bitbucket to bring proposed changes into your inbox."
                      : "Pull requests from your connected repositories will appear here."
                }
              />
            )}
          </ReviewModeCard>

          <ReviewModeCard
            icon={BookOpenCheck}
            eyebrow="Repository understanding"
            title="Repo reviews"
            description="Learn a complete branch once, then return only to code that is new or changed."
            href={needsProvider ? "/settings/providers" : "/repo-reviews"}
            action={
              needsProvider ? "Connect provider" : "Open repository reviews"
            }
            accent="lime"
            metrics={[
              [monitors.length, "Monitored", "/repo-reviews"],
              [
                unreadUnits,
                "Unread units",
                nextMonitor
                  ? `/repo-reviews?monitor=${encodeURIComponent(nextMonitor.id)}`
                  : "/repo-reviews",
              ],
              [activeRepositoryWork, "Running now", "/repo-reviews"],
            ]}
          >
            {nextMonitor ? (
              <Link
                href={`/repo-reviews?monitor=${encodeURIComponent(nextMonitor.id)}`}
                className="group flex items-center gap-3 rounded-2xl border border-line bg-ink/25 p-4 transition hover:border-lime/30 hover:bg-surface-hover"
              >
                <span className="grid size-9 shrink-0 place-items-center rounded-xl bg-lime/10 text-lime">
                  <GitBranch className="size-4" />
                </span>
                <span className="min-w-0 flex-1">
                  <span className="text-fog text-[10px] font-semibold tracking-[.1em] uppercase">
                    {nextMonitor.lastError
                      ? "Needs reconnection"
                      : nextMonitor.progress.changed > 0
                        ? "Changed since your review"
                        : nextMonitor.progress.unseen > 0
                          ? "Continue reading"
                          : "Latest repository"}
                  </span>
                  <span className="mt-1 line-clamp-2 text-sm font-medium break-words">
                    {nextMonitor.repositoryOwner}/{nextMonitor.repositoryName}
                  </span>
                  <span className="mt-1 block text-xs text-mist break-words">
                    {nextMonitor.branch} · {nextMonitor.progress.signed}/
                    {nextMonitor.progress.total} read
                  </span>
                </span>
                <ArrowRight className="size-4 shrink-0 text-mist transition group-hover:translate-x-0.5 group-hover:text-cloud" />
              </Link>
            ) : (
              <ModeEmptyState
                icon={GitBranch}
                title="No repositories monitored"
                detail={
                  needsProvider
                    ? "Connect a provider, then choose a branch to build living, full-codebase understanding."
                    : "Add a repository branch to build living, full-codebase understanding."
                }
              />
            )}
          </ReviewModeCard>
        </section>

        <div className="overflow-hidden rounded-3xl border border-line bg-surface/55">
          <div className="flex items-end justify-between gap-4 border-b border-line px-5 py-5 sm:px-6">
            <div>
              <p className="text-fog text-[10px] font-semibold tracking-[.12em] uppercase">
                Across your workspace
              </p>
              <h2 className="mt-1 text-lg font-medium">Latest updates</h2>
            </div>
            <Clock3 className="size-4 text-fog" />
          </div>
          {activities.length > 0 ? (
            <div className="divide-y divide-line">
              {activities.map((item) => (
                <ActivityRow key={item.id} item={item} now={now} />
              ))}
            </div>
          ) : (
            <div className="grid min-h-52 place-items-center px-6 py-10 text-center">
              <div>
                <Activity className="mx-auto size-5 text-fog" />
                <h3 className="mt-4 text-sm font-medium">No activity yet</h3>
                <p className="mx-auto mt-1 max-w-sm text-xs leading-5 text-mist">
                  Connect a provider or monitor a repository branch. Your latest
                  updates will stay together here.
                </p>
              </div>
            </div>
          )}
        </div>

        <aside className="@container/guide rounded-3xl border border-line bg-panel p-6 @min-[100rem]/dashboard:col-span-2">
          <div className="grid gap-5 @min-[56rem]/guide:grid-cols-[minmax(0,18rem)_minmax(0,1fr)_minmax(0,1fr)] @min-[56rem]/guide:gap-x-10">
            <div>
              <p className="text-lime text-[10px] font-semibold tracking-[.12em] uppercase">
                Pick the right mode
              </p>
              <h2 className="mt-2 text-lg font-medium">
                One codebase, two questions
              </h2>
            </div>
            <GuideRow
              icon={GitPullRequest}
              title="What is this change doing?"
              detail="Use Pull requests for a proposed diff with a clear merge boundary."
              className="mt-1 @min-[56rem]/guide:row-span-2 @min-[56rem]/guide:mt-0"
            />
            <GuideRow
              icon={BookOpenCheck}
              title="How does this repository work?"
              detail="Use Repo reviews for full-branch knowledge and ongoing change awareness."
              className="@min-[56rem]/guide:row-span-2"
            />
            <div className="mt-1 border-t border-line pt-5 @min-[56rem]/guide:col-start-1 @min-[56rem]/guide:row-start-2 @min-[56rem]/guide:mt-0 @min-[56rem]/guide:border-t-0 @min-[56rem]/guide:pt-0">
              <Link
                href="/settings/providers"
                className="group flex items-center justify-between gap-3 text-xs font-medium text-mist transition hover:text-cloud @min-[56rem]/guide:justify-start"
              >
                Manage connected repositories
                <ArrowRight className="size-3.5 transition group-hover:translate-x-0.5" />
              </Link>
            </div>
          </div>
        </aside>
      </div>
    </PageContainer>
  );
}

/** Renders one of the two primary destination cards. */
function ReviewModeCard({
  icon: Icon,
  eyebrow,
  title,
  description,
  href,
  action,
  accent,
  metrics,
  children,
}: {
  icon: typeof GitPullRequest;
  eyebrow: string;
  title: string;
  description: string;
  href: string;
  action: string;
  accent: "coral" | "lime";
  metrics: Array<readonly [value: number, label: string, href: string]>;
  children: React.ReactNode;
}) {
  // A row of zeros says nothing the empty state below does not already say.
  const showMetrics = metrics.some(([value]) => value > 0);
  return (
    <article
      className={cn(
        "@container/card flex flex-col rounded-3xl border bg-surface/60 p-5 shadow-[0_24px_70px_var(--app-shadow)] sm:p-6",
        accent === "coral" ? "border-coral/20" : "border-lime/20",
      )}
    >
      <div
        className={cn(
          "flex items-center gap-2 text-[10px] font-semibold tracking-[.12em] uppercase",
          accent === "coral" ? "text-coral" : "text-lime",
        )}
      >
        <Icon className="size-4" /> {eyebrow}
      </div>
      <h2 className="mt-3 text-2xl font-semibold tracking-tight">{title}</h2>
      <p className="mt-2 max-w-lg text-sm leading-6 text-mist">{description}</p>
      <div
        className={cn(
          "mt-6 grid grid-cols-1 gap-4",
          showMetrics &&
            "@min-[40rem]/card:grid-cols-[minmax(0,1fr)_minmax(0,1.15fr)] @min-[40rem]/card:items-center",
        )}
      >
        {showMetrics && (
          <div className="grid grid-cols-3 gap-2">
            {metrics.map(([value, label, metricHref]) => (
              <Link
                key={label}
                href={metricHref}
                aria-label={`${value} ${label}`}
                className={cn(
                  "group/metric min-w-0 rounded-2xl border border-line bg-ink/25 p-3 transition hover:bg-surface-hover",
                  accent === "coral"
                    ? "hover:border-coral/30"
                    : "hover:border-lime/30",
                )}
              >
                <span className="flex items-start justify-between gap-1">
                  <span className="text-xl font-semibold tabular-nums">
                    {metricValueLabel(value)}
                  </span>
                  <ArrowRight
                    aria-hidden="true"
                    className="mt-1.5 size-3 shrink-0 text-fog transition group-hover/metric:translate-x-0.5 group-hover/metric:text-cloud"
                  />
                </span>
                <span className="mt-1 block text-[10px] leading-4 text-mist">
                  {label}
                </span>
              </Link>
            ))}
          </div>
        )}
        <div className="min-w-0">{children}</div>
      </div>
      <div className="mt-auto pt-5">
        <Button asChild variant="secondary" className="w-full sm:w-auto">
          <Link href={href}>
            {action}
            <LinkNavigationStatus
              idle={<ArrowRight className="size-4" />}
              pending={<LinkPendingSpinner />}
            />
          </Link>
        </Button>
      </div>
    </article>
  );
}

/** Shows the next onboarding step where the workspace status would sit. */
function SetupStep({ step }: { step: SidebarGuidanceCard }) {
  const Icon = step.kind === "provider" ? PlugZap : Sparkles;
  return (
    <div className="flex flex-wrap items-center gap-x-4 gap-y-3 rounded-2xl border border-lime/25 bg-lime/[.06] px-4 py-3 @min-[60rem]/dashboard:max-w-md">
      <div className="flex min-w-0 flex-1 basis-56 items-start gap-3">
        <span className="mt-0.5 grid size-8 shrink-0 place-items-center rounded-lg bg-lime/10 text-lime">
          <Icon className="size-4" aria-hidden="true" />
        </span>
        <div className="min-w-0">
          <p className="text-lime text-[10px] font-semibold tracking-[.1em] uppercase">
            {step.eyebrow}
          </p>
          <p className="mt-1 text-sm font-medium">{step.title}</p>
          <p className="mt-1 text-xs leading-5 text-mist">{step.description}</p>
        </div>
      </div>
      <Button asChild size="sm" className="w-full sm:w-auto">
        <Link href={step.href}>
          {step.action}
          <LinkNavigationStatus
            idle={<ArrowRight className="size-3.5" />}
            pending={<LinkPendingSpinner />}
          />
        </Link>
      </Button>
    </div>
  );
}

/** Renders an informative empty destination preview. */
function ModeEmptyState({
  icon: Icon,
  title,
  detail,
}: {
  icon: typeof GitBranch;
  title: string;
  detail: string;
}) {
  return (
    <div className="flex min-h-24 items-center gap-3 rounded-2xl border border-dashed border-line-strong bg-ink/20 p-4">
      <span className="grid size-9 shrink-0 place-items-center rounded-xl bg-surface-subtle text-mist">
        <Icon className="size-4" />
      </span>
      <div>
        <p className="text-sm font-medium">{title}</p>
        <p className="mt-1 text-xs leading-5 text-mist">{detail}</p>
      </div>
    </div>
  );
}

/**
 * Shortens counts of five digits or more, so a three-up tile row keeps the
 * number clear of its arrow on a phone; the tile's label keeps the exact count.
 */
function metricValueLabel(value: number) {
  return value < 10_000
    ? value.toLocaleString("en-US")
    : new Intl.NumberFormat("en-US", {
        notation: "compact",
        maximumFractionDigits: 1,
      }).format(value);
}

/** Renders one event in the cross-workspace activity feed. */
function ActivityRow({ item, now }: { item: WorkspaceActivity; now: number }) {
  const Icon =
    item.kind === "pull-request"
      ? GitPullRequest
      : item.kind === "code"
        ? Code2
        : item.kind === "compliance"
          ? ShieldCheck
          : GitBranch;
  return (
    <Link
      href={item.href}
      className="group flex items-center gap-3 px-5 py-4 transition hover:bg-surface-hover sm:px-6"
    >
      <span
        className={cn(
          "grid size-9 shrink-0 place-items-center rounded-xl",
          item.kind === "pull-request"
            ? "bg-coral/10 text-coral"
            : "bg-lime/10 text-lime",
        )}
      >
        <Icon className="size-4" />
      </span>
      <span className="min-w-0 flex-1">
        <span className="line-clamp-2 text-sm font-medium break-words">
          {item.title}
        </span>
        <span className="mt-1 block text-xs text-mist break-words">
          {item.detail}
          {/* The time has its own column from `sm` up. */}
          <span className="sm:hidden">
            {" · "}
            {formatRelativeTime(item.date, now)}
          </span>
        </span>
      </span>
      <span className="hidden shrink-0 text-[11px] text-fog sm:block">
        {formatRelativeTime(item.date, now)}
      </span>
      <ArrowRight className="size-3.5 shrink-0 text-fog transition group-hover:translate-x-0.5 group-hover:text-cloud" />
    </Link>
  );
}

/** Explains when one review mode is the better fit. */
function GuideRow({
  icon: Icon,
  title,
  detail,
  className,
}: {
  icon: typeof GitPullRequest;
  title: string;
  detail: string;
  className?: string;
}) {
  return (
    <div className={cn("flex gap-3", className)}>
      <span className="mt-0.5 grid size-8 shrink-0 place-items-center rounded-lg bg-surface-subtle text-mist">
        <Icon className="size-3.5" />
      </span>
      <div>
        <p className="text-sm font-medium">{title}</p>
        <p className="mt-1 text-xs leading-5 text-mist">{detail}</p>
      </div>
    </div>
  );
}
