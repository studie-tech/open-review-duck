"use client";

import { AlertTriangle, Clock3, Code2, ShieldCheck } from "lucide-react";
import { ConfirmationDialog } from "~/components/ui/confirmation-dialog";
import { countLabel } from "~/lib/plural";
import {
  formatAllowanceShare,
  formatRunDuration,
  formatSourceBytes,
  formatTokenRange,
} from "~/lib/repository-run-estimate";
import { formatTokenCount } from "~/lib/token-usage";
import { cn } from "~/lib/utils";
import { api, type RouterOutputs } from "~/trpc/react";

type Estimate = RouterOutputs["repoReviews"]["runEstimate"];

/**
 * Asks before a repository run starts, with what it will review and cost.
 *
 * Every launch path goes through this dialog, so nothing spends tokens on a
 * whole repository without the reviewer having seen the estimate first.
 */
export function RunLaunchDialog({
  monitorId,
  purpose,
  repositoryLabel,
  pending,
  onConfirm,
  onCancel,
}: {
  monitorId: string;
  purpose: "code" | "compliance";
  /** "owner/name · branch", for the dialog's first line. */
  repositoryLabel: string;
  pending: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  const estimate = api.repoReviews.runEstimate.useQuery(
    { monitorId, purpose },
    { staleTime: 30_000, retry: false },
  );
  const Icon = purpose === "compliance" ? ShieldCheck : Code2;
  return (
    <ConfirmationDialog
      size="lg"
      title={
        purpose === "compliance"
          ? "Start a compliance check?"
          : "Start a code audit?"
      }
      icon={<Icon className="size-5 text-lime" />}
      iconClassName="bg-lime/10"
      confirmLabel={purpose === "compliance" ? "Start check" : "Start audit"}
      pending={pending}
      pendingLabel="Starting…"
      confirmDisabled={
        estimate.isLoading || estimate.data?.allowance?.remainingTokens === 0
      }
      onCancel={onCancel}
      onConfirm={onConfirm}
      description={
        <RunEstimateDetails
          purpose={purpose}
          repositoryLabel={repositoryLabel}
          estimate={estimate.data}
          loading={estimate.isLoading}
          error={estimate.error?.message}
        />
      }
    />
  );
}

/** Lays out the estimate inside the launch dialog. */
export function RunEstimateDetails({
  purpose,
  repositoryLabel,
  estimate,
  loading,
  error,
}: {
  purpose: "code" | "compliance";
  repositoryLabel: string;
  estimate: Estimate | undefined;
  loading: boolean;
  error?: string;
}) {
  const subject =
    purpose === "compliance"
      ? `Checks ${estimate ? countLabel(estimate.ruleCount, "enabled rule") : "your enabled rules"} against ${repositoryLabel}`
      : `Reviews ${repositoryLabel}`;
  return (
    <div className="@container/estimate space-y-3">
      <p className="[overflow-wrap:anywhere]">
        {subject} with one AI agent per file. You can stop it at any time from
        Findings; findings it has already produced are kept.
      </p>
      {loading ? (
        <div
          className="grid gap-2 @md/estimate:grid-cols-3"
          role="status"
          aria-label="Estimating this run"
        >
          {["Files", "Tokens", "Time"].map((label) => (
            <EstimateTile key={label} label={label} value="…" detail="" />
          ))}
        </div>
      ) : error || !estimate ? (
        <p
          role="alert"
          className="rounded-xl border border-line bg-surface-subtle/60 px-3 py-2 text-xs leading-5"
        >
          This run could not be estimated{error ? `: ${error}` : ""}. You can
          still start it.
        </p>
      ) : (
        <EstimateBody estimate={estimate} />
      )}
    </div>
  );
}

/** The figures, the allowance and the caveats of one loaded estimate. */
function EstimateBody({ estimate }: { estimate: Estimate }) {
  const { files, tokens, duration, allowance, planUsage } = estimate;
  const timeLimited = duration.filesWithinLimit < files.selected;
  // Every file can fit while the cross-file survey, which follows them, does
  // not.
  const surveyLimited =
    !timeLimited && duration.expectedSeconds > duration.limitSeconds;
  const waivedReasons = estimate.waivedByReason
    .map(({ reason, count }) => `${count} ${reason.replaceAll("_", " ")}`)
    .join(", ");
  return (
    <>
      <div className="grid gap-2 @md/estimate:grid-cols-3">
        <EstimateTile
          label="Files"
          value={files.selected.toLocaleString("en-US")}
          detail={
            files.waived > 0
              ? `${files.waived.toLocaleString("en-US")} waived`
              : "none waived"
          }
        />
        <EstimateTile
          label="Tokens"
          value={formatTokenRange(tokens.low, tokens.high)}
          detail={`≈ ${formatTokenCount(tokens.expected)} expected`}
        />
        <EstimateTile
          label="Time"
          value={formatRunDuration(duration.expectedSeconds).replace("≈ ", "")}
          detail={`${duration.slots} files at once`}
        />
      </div>
      {allowance && planUsage && (
        <AllowanceShare
          expected={tokens.expected}
          remaining={allowance.remainingTokens}
          share={allowance.expectedShare}
          exceeds={allowance.exceeds}
          limit={planUsage.limitTokens}
          resetsAt={planUsage.resetsAt}
        />
      )}
      {timeLimited && (
        <p className="flex gap-2 rounded-xl border border-amber-400/25 bg-amber-400/8 px-3 py-2 text-xs leading-5 text-amber-800 dark:text-amber-100">
          <Clock3 className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
          <span>
            Runs stop after {formatRunDuration(duration.limitSeconds)}. At about{" "}
            {duration.perFileSeconds} s per file, roughly{" "}
            {duration.filesWithinLimit.toLocaleString("en-US")} of{" "}
            {files.selected.toLocaleString("en-US")} files fit (≈{" "}
            {formatTokenCount(duration.tokensWithinLimit)} tokens); the rest are
            recorded as not reviewed.
          </span>
        </p>
      )}
      {surveyLimited && (
        <p className="flex gap-2 rounded-xl border border-amber-400/25 bg-amber-400/8 px-3 py-2 text-xs leading-5 text-amber-800 dark:text-amber-100">
          <Clock3 className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
          <span>
            Runs stop after {formatRunDuration(duration.limitSeconds)}. Every
            file should fit, but the cross-file survey that follows them may not
            finish, so findings that span several files can be missing.
          </span>
        </p>
      )}
      <p className="text-xs leading-5 text-fog">
        {tokens.basis === "history"
          ? `Estimated from ${countLabel(tokens.sampleCount, "file")} this workspace has already reviewed: about ${formatTokenCount(tokens.perFileTokens)} tokens per file plus ${tokens.tokensPerByte} per byte of source, over ${formatSourceBytes(files.sourceBytes)} in scope.`
          : `No finished reviews in this workspace to learn from yet, so this uses a rough default of ${formatTokenCount(tokens.perFileTokens)} tokens per file plus ${tokens.tokensPerByte} per byte of source, over ${formatSourceBytes(files.sourceBytes)} in scope.`}
        {waivedReasons && ` Waived: ${waivedReasons}.`}
      </p>
    </>
  );
}

/**
 * One figure of the estimate. A narrow dialog lists the figures as rows with
 * the value on the right; a wider one sets them side by side as tiles.
 */
function EstimateTile({
  label,
  value,
  detail,
}: {
  label: string;
  value: string;
  detail: string;
}) {
  return (
    <div className="grid min-w-0 grid-cols-[minmax(0,1fr)_auto] gap-x-3 rounded-xl border border-line bg-surface px-3 py-2 @md/estimate:grid-cols-1 @md/estimate:px-2.5">
      <div className="col-start-1 row-start-1 text-[10px] font-medium tracking-[0.12em] text-fog uppercase">
        {label}
      </div>
      <div className="col-start-2 row-span-2 row-start-1 self-center text-base font-semibold whitespace-nowrap text-cloud tabular-nums @md/estimate:col-start-1 @md/estimate:row-span-1 @md/estimate:row-start-2 @md/estimate:mt-0.5">
        {value}
      </div>
      <div className="col-start-1 row-start-2 text-[11px] leading-4 text-mist @md/estimate:row-start-3">
        {detail || " "}
      </div>
    </div>
  );
}

/** Puts the expected cost against what is left of the monthly allowance. */
function AllowanceShare({
  expected,
  remaining,
  share,
  exceeds,
  limit,
  resetsAt,
}: {
  expected: number;
  remaining: number;
  share: number | null;
  exceeds: boolean;
  limit: number;
  resetsAt: Date;
}) {
  const resets = resetsAt.toLocaleDateString("en-US", {
    timeZone: "UTC",
    month: "short",
    day: "numeric",
  });
  if (exceeds) {
    return (
      <p
        role="alert"
        className="flex gap-2 rounded-xl border border-coral/30 bg-coral/[.07] px-3 py-2 text-xs leading-5 text-cloud"
      >
        <AlertTriangle
          className="mt-0.5 size-3.5 shrink-0 text-coral"
          aria-hidden="true"
        />
        <span>
          {remaining > 0
            ? `This likely needs more than the ${formatTokenCount(remaining)} tokens you have left this month (≈ ${formatTokenCount(expected)} expected).`
            : "Your monthly allowance is used up, so this run cannot start until it resets."}{" "}
          {remaining > 0 &&
            "A running run is not stopped at your allowance, so it can go over it."}{" "}
          Allowance resets {resets}.
        </span>
      </p>
    );
  }
  const width = Math.min(100, Math.max(2, (share ?? 0) * 100));
  return (
    <div className="rounded-xl border border-line bg-surface-subtle/50 px-3 py-2 text-xs leading-5">
      <div className="flex flex-wrap items-baseline justify-between gap-x-3">
        <span>
          ≈ {formatAllowanceShare(share ?? 0)} of the{" "}
          {formatTokenCount(remaining)} tokens you have left this month
        </span>
        <span className="text-fog">
          {formatTokenCount(limit)} plan · resets {resets}
        </span>
      </div>
      <div
        className="mt-1.5 h-1.5 overflow-hidden rounded-full bg-ink/25"
        role="progressbar"
        aria-label="Estimated share of remaining monthly tokens"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={Math.round(width)}
      >
        <div
          className={cn(
            "h-full rounded-full",
            (share ?? 0) > 0.5 ? "bg-amber-400" : "bg-violet",
          )}
          style={{ width: `${width}%` }}
        />
      </div>
    </div>
  );
}
