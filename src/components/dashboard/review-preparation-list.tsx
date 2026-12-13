"use client";

import {
  CircleAlert,
  GitPullRequest,
  Loader2,
  RefreshCw,
  X,
} from "lucide-react";
import Link from "next/link";
import { useState } from "react";
import { SyncProgressMeter } from "~/components/review/sync-progress-meter";
import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import { LinkPendingSpinner } from "~/components/ui/link-status";
import { providerLabel } from "~/lib/provider-labels";
import { syncProgressLabel } from "~/lib/sync-progress";
import { cn } from "~/lib/utils";
import type { RouterOutputs } from "~/trpc/react";

type ActiveSyncs = RouterOutputs["review"]["activeSyncs"];
type FailedSyncs = RouterOutputs["review"]["recentSyncFailures"];

/** Failed preparations listed before the rest fold behind "Show more". */
export const VISIBLE_FAILED_PREPARATIONS = 3;

/** Whether retrying the same preparation could succeed without other changes. */
export function preparationRetryable(failureKind: string) {
  return failureKind !== "not_found";
}

/** Whether the provider connection, not the pull request, needs attention. */
export function preparationNeedsConnection(failureKind: string) {
  return ["unauthorized", "forbidden", "sso"].includes(failureKind);
}

/** Renders preparation progress and failures as first-class inbox entries. */
export function ReviewPreparationList({
  dismissingIds,
  failedSyncs,
  onDismiss,
  onRetry,
  retryingKeys,
  synchronizing,
}: {
  dismissingIds?: ReadonlySet<string>;
  failedSyncs: FailedSyncs;
  onDismiss: (sync: FailedSyncs[number]) => void;
  onRetry: (sync: FailedSyncs[number]) => void;
  retryingKeys?: ReadonlySet<string>;
  synchronizing: ActiveSyncs;
}) {
  const [showAllFailures, setShowAllFailures] = useState(false);
  if (failedSyncs.length + synchronizing.length === 0) return null;
  const listedFailures = showAllFailures
    ? failedSyncs
    : failedSyncs.slice(0, VISIBLE_FAILED_PREPARATIONS);
  const foldedFailures = failedSyncs.length - listedFailures.length;

  return (
    <section
      aria-label="Review preparation status"
      aria-live="polite"
      className="@container/prep overflow-hidden rounded-2xl border border-line"
    >
      {failedSyncs.length > 0 && (
        <PreparationGroupHeading
          count={failedSyncs.length}
          label="Preparation needs attention"
          tone="failure"
        />
      )}
      {listedFailures.map((sync) => {
        const key = `${sync.repositoryId}:${sync.pullRequestNumber}`;
        const retrying = retryingKeys?.has(key) ?? false;
        const dismissing = dismissingIds?.has(sync.id) ?? false;
        const retryable = preparationRetryable(sync.failureKind);
        return (
          <article
            key={sync.id}
            className="border-coral/15 bg-coral/[.035] relative flex border-b border-line last:border-b-0"
          >
            <div className="grid min-w-0 flex-1 grid-cols-[auto_minmax(0,1fr)] items-start gap-x-3 gap-y-2 p-4 @xl/prep:flex @xl/prep:gap-4 @xl/prep:p-5">
              <span className="text-coral bg-coral/10 grid size-9 shrink-0 place-items-center rounded-xl @xl/prep:size-10">
                <CircleAlert className="size-4" />
              </span>
              <div className="min-w-0 flex-1">
                <PreparationIdentity
                  className={cn("@xl/prep:pr-0", retryable ? "pr-20" : "pr-11")}
                  sync={sync}
                />
                <p className="mt-1.5 text-sm leading-5 font-medium">
                  {sync.title ?? `Pull request #${sync.pullRequestNumber}`}
                </p>
                <p className="text-mist mt-1 text-[11px] leading-5">
                  Failed at {sync.progress}% while{" "}
                  {syncProgressLabel("running", sync.progress).toLowerCase()}.{" "}
                  {sync.message}{" "}
                  {preparationNeedsConnection(sync.failureKind) && (
                    <Link
                      href="/settings/providers"
                      className="text-coral inline-flex items-center gap-1 font-medium hover:underline"
                    >
                      Review connection
                      <LinkPendingSpinner className="size-3" />
                    </Link>
                  )}
                </p>
              </div>
            </div>
            <div className="absolute top-3 right-3 flex items-center gap-1 @xl/prep:static @xl/prep:shrink-0 @xl/prep:gap-1.5 @xl/prep:border-l @xl/prep:border-line @xl/prep:px-3">
              {retryable && (
                <Button
                  aria-label="Retry"
                  size="sm"
                  variant="secondary"
                  disabled={retrying || dismissing}
                  onClick={() => onRetry(sync)}
                >
                  <RefreshCw
                    className={retrying ? "size-3.5 animate-spin" : "size-3.5"}
                  />
                  <span className="hidden @xl/prep:inline">Retry</span>
                </Button>
              )}
              <Button
                aria-label={`Dismiss ${sync.repositoryOwner}/${sync.repositoryName} #${sync.pullRequestNumber}`}
                size="sm"
                variant="ghost"
                loading={dismissing}
                disabled={retrying}
                onClick={() => onDismiss(sync)}
              >
                {!dismissing && <X className="size-3.5" />}
                <span className="hidden @xl/prep:inline">Dismiss</span>
              </Button>
            </div>
          </article>
        );
      })}
      {foldedFailures > 0 && (
        <button
          type="button"
          onClick={() => setShowAllFailures(true)}
          className="text-coral hover:bg-coral/[.05] w-full border-b border-line px-5 py-2.5 text-left text-xs font-medium last:border-b-0"
        >
          Show {foldedFailures} more{" "}
          {foldedFailures === 1 ? "failed preparation" : "failed preparations"}
        </button>
      )}

      {synchronizing.length > 0 && (
        <PreparationGroupHeading
          count={synchronizing.length}
          label="Preparing for review"
          tone="progress"
        />
      )}
      {synchronizing.map((sync) => (
        <article
          key={sync.id}
          className="bg-surface/70 flex border-b border-line last:border-b-0"
        >
          <div className="grid min-w-0 flex-1 grid-cols-[auto_minmax(0,1fr)] items-start gap-x-3 gap-y-2 p-4 @xl/prep:flex @xl/prep:items-center @xl/prep:gap-4 @xl/prep:p-5">
            <span className="text-cyan bg-cyan/10 grid size-9 shrink-0 place-items-center rounded-xl @xl/prep:size-10">
              {sync.status === "queued" ? (
                <GitPullRequest className="size-4" />
              ) : (
                <Loader2 className="size-4 animate-spin" />
              )}
            </span>
            <div className="min-w-0 flex-1">
              <PreparationIdentity sync={sync} />
              <p className="mt-1.5 truncate text-sm leading-5 font-medium">
                {sync.title ?? `Pull request #${sync.pullRequestNumber}`}
              </p>
            </div>
            <div className="col-start-2 min-w-0 @xl/prep:ml-auto @xl/prep:w-72 @xl/prep:shrink-0">
              <SyncProgressMeter
                label={`${sync.repositoryOwner}/${sync.repositoryName} #${sync.pullRequestNumber} synchronization progress`}
                progress={sync.progress}
                status={sync.status}
              />
            </div>
          </div>
        </article>
      ))}
    </section>
  );
}

/** Renders the familiar provider and repository identity for a status row. */
function PreparationIdentity({
  className,
  sync,
}: {
  className?: string;
  sync: ActiveSyncs[number] | FailedSyncs[number];
}) {
  return (
    <div className={cn("flex min-w-0 items-center gap-2", className)}>
      <Badge>{providerLabel(sync.provider)}</Badge>
      <span className="text-fog truncate text-xs">
        {sync.repositoryOwner}/{sync.repositoryName} #{sync.pullRequestNumber}
      </span>
    </div>
  );
}

/** Labels one preparation state using the inbox's existing group anatomy. */
function PreparationGroupHeading({
  count,
  label,
  tone,
}: {
  count: number;
  label: string;
  tone: "failure" | "progress";
}) {
  return (
    <div className="bg-surface-subtle/65 flex items-center gap-3 border-b border-line px-5 py-3">
      <span
        aria-hidden="true"
        className={
          tone === "failure"
            ? "bg-coral size-1.5 rounded-full"
            : "bg-cyan size-1.5 rounded-full"
        }
      />
      <h3 className="min-w-0 flex-1 text-[11px] font-semibold tracking-[.08em] uppercase">
        {label}
      </h3>
      <span className="text-fog text-[10px] tabular-nums">{count}</span>
    </div>
  );
}
