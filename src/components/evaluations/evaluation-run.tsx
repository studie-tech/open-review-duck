"use client";

import {
  ArrowUpRight,
  CheckCircle2,
  CircleAlert,
  CircleDashed,
  XCircle,
} from "lucide-react";
import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { Button } from "~/components/ui/button";
import { parseEvalOutput, type VerifiedCase } from "~/lib/evaluation-output";
import {
  describeEvalFailure,
  type EvalMode,
  type EvalOutput,
  plural,
} from "~/lib/evaluation-rules";
import { userFacingErrorMessage } from "~/lib/user-facing-error";
import { cn } from "~/lib/utils";
import { api, type RouterOutputs } from "~/trpc/react";
import {
  caseOutcome,
  type EvalOutcomeTone,
  formatDelta,
  outcomeChange,
  outcomeNames,
  outcomeTones,
  runPollInterval,
  splitNames,
  stageNames,
} from "./evaluation-model";
import {
  dangerBox,
  field,
  formatRunDate,
  Label,
  PathLabel,
  panel,
  warningText,
} from "./evaluation-ui";

type Run = RouterOutputs["evaluations"]["run"];
type RunSummary = RouterOutputs["evaluations"]["detail"]["runs"][number];
type Metric = { value: number | null; tally: string };

/** Lists the three scores of a run, each with its denominator. */
function runMetrics(
  run: Run,
): { title: string; metric: Metric; higherIsBetter: boolean }[] {
  const m = run.metrics;
  return [
    {
      title: "Precision",
      higherIsBetter: true,
      metric: {
        value: m.precision,
        tally: `${m.tp} of ${plural(m.tp + m.fp, "reported case")}`,
      },
    },
    {
      title: run.snapshot.mode === "verification" ? "Bug retention" : "Recall",
      higherIsBetter: true,
      metric: {
        value: m.recall,
        tally: `${m.tp} of ${plural(m.tp + m.fn, "real bug")}`,
      },
    },
    {
      title: "False-positive rate",
      higherIsBetter: false,
      metric: {
        value: m.falsePositiveRate,
        tally: `${m.fp} of ${plural(m.fp + m.tn, "false-positive case")}`,
      },
    },
  ];
}

/** Formats a ratio as a whole percentage, or a dash when nothing was scored. */
function percent(value: number | null) {
  return value === null ? "—" : `${Math.round(value * 100)}%`;
}

/** Shows metrics with denominators, and differences when a baseline is chosen. */
function Metrics({ run, baseline }: { run: Run; baseline?: Run }) {
  const before = baseline ? runMetrics(baseline) : null;
  return (
    <div className="grid gap-2 @2xl:grid-cols-3 @2xl:gap-3">
      {runMetrics(run).map(({ title, metric, higherIsBetter }, index) => {
        const previous = before?.[index]?.metric;
        const delta = previous
          ? formatDelta(metric.value, previous.value)
          : null;
        const better =
          previous && metric.value !== null && previous.value !== null
            ? (metric.value - previous.value) * (higherIsBetter ? 1 : -1)
            : 0;
        return (
          <div
            key={title}
            className="grid min-w-0 grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 rounded-xl border border-line bg-surface-subtle px-3 py-2.5 @2xl:block @2xl:p-5"
          >
            <p className="text-mist text-xs">{title}</p>
            <p className="text-cloud col-start-2 row-span-3 row-start-1 flex items-baseline justify-end gap-2 text-2xl font-semibold @2xl:mt-3 @2xl:justify-start @2xl:text-3xl">
              {percent(metric.value)}
              {delta && (
                <span
                  className={cn(
                    "text-xs font-medium",
                    better > 0
                      ? "text-success"
                      : better < 0
                        ? "text-coral"
                        : "text-fog",
                  )}
                >
                  {delta}
                </span>
              )}
            </p>
            <p className="text-fog col-start-1 row-start-2 mt-1 text-[11px] leading-4 @2xl:mt-2 @2xl:text-xs">
              {metric.tally}
            </p>
            {previous && (
              <p className="text-fog col-start-1 row-start-3 text-[11px] leading-4 @2xl:mt-1 @2xl:text-xs">
                Baseline {percent(previous.value)} · {previous.tally}
              </p>
            )}
          </div>
        );
      })}
    </div>
  );
}

/** Summarizes a run's status, including runs whose cases all failed. */
function statusLabel(run: Run, failed: number, executed: number) {
  if (run.status === "running") return "Running";
  if (run.status === "cancelled") return "Cancelled";
  if (run.status === "failed" || (executed > 0 && failed === executed))
    return "Failed";
  return failed ? "Completed with errors" : "Completed";
}

const outcomeStyles: Record<
  EvalOutcomeTone,
  { className: string; Icon: typeof CheckCircle2 }
> = {
  pass: {
    className: "border-success/30 bg-success/10 text-success",
    Icon: CheckCircle2,
  },
  fail: {
    className: "border-coral/30 bg-coral/10 text-coral",
    Icon: XCircle,
  },
  neutral: { className: "border-line text-mist", Icon: CircleDashed },
};

/** Shows a case result as a status chip whose icon and colour agree. */
function OutcomeChip({ text, tone }: { text: string; tone: EvalOutcomeTone }) {
  const { className, Icon } = outcomeStyles[tone];
  return (
    <span
      className={cn(
        "inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-xs whitespace-nowrap",
        className,
      )}
    >
      <Icon className="size-3 shrink-0" aria-hidden="true" />
      {text}
    </span>
  );
}

/** Presents per-case outcomes and explicit human matching for discovery runs. */
export function RunResults({
  datasetId,
  runId,
  runs,
  baselineId,
  onBaselineChange,
}: {
  datasetId: string;
  runId: string;
  runs: RunSummary[];
  baselineId: string;
  onBaselineChange: (id: string) => void;
}) {
  const utils = api.useUtils();
  const run = api.evaluations.run.useQuery(
    { datasetId, runId },
    {
      refetchInterval: (query) => {
        const data = query.state.data;
        return runPollInterval(
          data && {
            status: data.status,
            completedAt: data.completedAt,
            pending: data.cases.filter((row) => !row.result).length,
          },
        );
      },
    },
  );
  const data = run.data;
  const baselineOptions = runs.filter(
    (row) =>
      row.id !== runId &&
      row.status !== "running" &&
      data &&
      row.mode === data.snapshot.mode &&
      row.split === data.snapshot.split,
  );
  const activeBaseline = baselineOptions.some((row) => row.id === baselineId)
    ? baselineId
    : "";
  const baseline = api.evaluations.run.useQuery(
    { datasetId, runId: activeBaseline },
    { enabled: Boolean(activeBaseline) },
  );
  const [changedOnly, setChangedOnly] = useState(false);
  const status = run.data?.status;
  const seenStatus = useRef(status);
  useEffect(() => {
    // Refresh the history list once the run leaves the running state.
    if (seenStatus.current === "running" && status !== "running")
      void utils.evaluations.detail.invalidate();
    seenStatus.current = status;
  }, [status, utils]);
  const grade = api.evaluations.grade.useMutation({
    onSuccess: () => void utils.evaluations.run.invalidate(),
    onError: (e) => toast.error(userFacingErrorMessage(e)),
  });
  const cancel = api.evaluations.cancel.useMutation({
    onSuccess: () => {
      void run.refetch();
      void utils.evaluations.detail.invalidate();
    },
    onError: (e) => toast.error(userFacingErrorMessage(e)),
  });
  if (!data)
    return (
      <p
        className={run.error ? "text-coral" : "text-mist"}
        role={run.error ? "alert" : "status"}
      >
        {run.error ? userFacingErrorMessage(run.error) : "Loading experiment…"}
      </p>
    );
  const pending = data.cases.filter((row) => !row.result).length;
  const executed = data.cases.length - pending;
  const ungraded = data.cases.filter(
    (row) => row.result?.prediction === "ungraded",
  ).length;
  const failures = data.cases.flatMap((row) =>
    row.result?.prediction === "error" ? [row.result] : [],
  );
  const failed = failures.length;
  const allFailed =
    executed > 0 &&
    pending === 0 &&
    failed === executed &&
    data.status !== "running";
  const inFlightId =
    data.status === "running"
      ? data.cases.find((row) => !row.result)?.id
      : undefined;
  const comparable =
    baseline.data?.snapshot.casesFingerprint === data.snapshot.casesFingerprint
      ? baseline.data
      : undefined;
  const rows = data.cases.map((row) => {
    const outcome = caseOutcome(row.label, row.result?.prediction, {
      status: data.status,
      inFlight: row.id === inFlightId,
    });
    const previous = comparable?.cases.find((other) => other.id === row.id);
    const before = previous
      ? caseOutcome(previous.label, previous.result?.prediction, {
          status: comparable?.status ?? "completed",
          inFlight: false,
        })
      : undefined;
    return {
      row,
      outcome,
      before,
      change: before ? outcomeChange(before, outcome) : null,
    };
  });
  const changes = rows.filter((entry) => entry.change);
  const fixed = changes.filter((entry) => entry.change === "fixed").length;
  const regressed = changes.filter(
    (entry) => entry.change === "regressed",
  ).length;
  const shown = changedOnly && comparable ? changes : rows;
  const failureGroups = new Map<
    string,
    { count: number; output: EvalOutput }
  >();
  for (const output of failures) {
    const key = describeEvalFailure(output.failure).title;
    const group = failureGroups.get(key);
    if (group) group.count++;
    else failureGroups.set(key, { count: 1, output });
  }
  const statusText = statusLabel(data, failed, executed);
  return (
    <section className={cn(panel, "@container space-y-5")}>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <p className="text-lime text-xs font-semibold uppercase tracking-widest">
            {stageNames[data.snapshot.mode]} · {splitNames[data.snapshot.split]}
          </p>
          <h2 className="text-cloud mt-2 text-lg font-semibold [overflow-wrap:anywhere] sm:text-xl">
            {data.name}
          </h2>
          <p className="text-fog mt-2 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs [overflow-wrap:anywhere]">
            <span>
              {data.snapshot.model} ({data.snapshot.provider})
            </span>
            <span aria-hidden="true">·</span>
            <span>{formatRunDate(data.createdAt)}</span>
            <span
              className={cn(
                "rounded-md border px-1.5 py-px",
                statusText === "Failed"
                  ? "border-coral/30 text-coral"
                  : statusText === "Completed"
                    ? "border-success/30 text-success"
                    : "border-line text-mist",
              )}
            >
              {statusText}
            </span>
          </p>
        </div>
        {data.status === "running" ? (
          <Button
            variant="secondary"
            loading={cancel.isPending}
            onClick={() => cancel.mutate({ datasetId, runId })}
          >
            Cancel run
          </Button>
        ) : null}
      </div>
      <div
        className="h-1.5 overflow-hidden rounded-full bg-surface-subtle"
        role="progressbar"
        aria-label="Cases executed"
        aria-valuemin={0}
        aria-valuemax={data.cases.length}
        aria-valuenow={executed}
      >
        <div
          className={cn(
            "h-full rounded-full transition-all",
            allFailed ? "bg-coral" : failed ? "bg-amber-400" : "bg-lime",
          )}
          style={{ width: `${(100 * executed) / data.cases.length}%` }}
        />
      </div>
      <p className="text-mist text-sm" role="status">
        {executed}/{data.cases.length} executed · {data.metrics.graded} scored ·{" "}
        {ungraded} need matching · {failed} failed
        {pending
          ? ` · ${pending} ${
              data.status === "running"
                ? "pending"
                : data.status === "cancelled"
                  ? "skipped"
                  : "not executed"
            }`
          : ""}
      </p>
      {allFailed ? (
        <div role="alert" className={cn(dangerBox, "space-y-3 p-4")}>
          <p className="flex items-start gap-2 text-sm font-semibold">
            <CircleAlert
              className="mt-0.5 size-4 shrink-0"
              aria-hidden="true"
            />
            Every case failed, so this run has no scores.
          </p>
          <ul className="space-y-2 text-sm">
            {[...failureGroups.entries()].map(([title, group]) => (
              <li key={title}>
                <span className="font-medium">
                  {title}
                  {group.count > 1 ? ` · ${plural(group.count, "case")}` : ""}
                </span>
                <span className="block opacity-90">
                  {describeEvalFailure(group.output.failure).hint}
                </span>
              </li>
            ))}
          </ul>
          {failures.some(
            (output) => describeEvalFailure(output.failure).settings,
          ) && (
            <Button asChild variant="secondary" size="sm">
              <Link href="/settings/ai">
                Open AI settings
                <ArrowUpRight className="size-3.5" aria-hidden="true" />
              </Link>
            </Button>
          )}
        </div>
      ) : (
        <>
          {(pending > 0 || ungraded > 0 || failed > 0) && (
            <p className={cn(warningText, "text-sm")}>
              {plural(pending + ungraded + failed, "case")} not scored yet.
              Scores are provisional; compare complete runs before choosing a
              prompt.
            </p>
          )}
          <Metrics run={data} baseline={comparable} />
        </>
      )}
      {!allFailed && (
        <div className="space-y-3">
          {baselineOptions.length > 0 ? (
            <label className="text-mist flex flex-wrap items-center gap-3 text-sm">
              Compare with
              <select
                className={cn(field, "max-w-full @2xl:w-auto")}
                aria-label="Compare baseline"
                value={activeBaseline}
                onChange={(e) => {
                  setChangedOnly(false);
                  onBaselineChange(e.target.value);
                }}
              >
                <option value="">Choose a baseline</option>
                {baselineOptions.map((row) => (
                  <option key={row.id} value={row.id}>
                    {row.name} — {formatRunDate(row.createdAt)}
                    {row.status === "completed" ? "" : ` · ${row.status}`}
                  </option>
                ))}
              </select>
            </label>
          ) : (
            <p className="text-fog text-xs">
              Run another {stageNames[data.snapshot.mode].toLowerCase()}{" "}
              experiment on the {data.snapshot.split} split to compare results.
            </p>
          )}
          {baseline.data && !comparable && (
            <p className={cn(warningText, "text-sm")}>
              “{baseline.data.name}” used different cases or annotations, so its
              scores are not directly comparable.
            </p>
          )}
          {comparable && (
            <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-line px-4 py-3">
              <p className="text-cloud text-sm">
                {changes.length
                  ? `${plural(changes.length, "case")} changed against “${comparable.name}”: ${fixed} fixed, ${regressed} regressed`
                  : `No case changed against “${comparable.name}”.`}
              </p>
              {changes.length > 0 && (
                <label className="text-mist flex items-center gap-2 text-sm">
                  <input
                    type="checkbox"
                    className="accent-lime size-4"
                    checked={changedOnly}
                    onChange={(e) => setChangedOnly(e.target.checked)}
                  />
                  Show changed cases only
                </label>
              )}
            </div>
          )}
        </div>
      )}
      <details className="text-mist text-xs">
        <summary className="text-cyan cursor-pointer py-1">
          How scoring works
        </summary>
        <p className="text-fog mt-2 text-xs leading-5">
          Metrics describe these curated cases, not production-wide accuracy.{" "}
          {data.snapshot.mode === "verification"
            ? "Bug retention measures known findings kept by the refuter; it does not measure discovery recall."
            : "Recall requires known missed bugs as well as previously reported findings. Only the specific target issue counts as a match."}{" "}
          Failures, pending cases and unmatched outputs do not count as passes.
          A dash means no scored samples for that denominator.
        </p>
      </details>
      <details className="text-mist text-sm">
        <summary className="cursor-pointer">Captured prompt & usage</summary>
        <p className="my-3 text-xs">
          {data.cases
            .reduce((sum, row) => sum + (row.result?.inputTokens ?? 0), 0)
            .toLocaleString("en-US")}{" "}
          input tokens ·{" "}
          {data.cases
            .reduce((sum, row) => sum + (row.result?.outputTokens ?? 0), 0)
            .toLocaleString("en-US")}{" "}
          output tokens · Runner v{data.snapshot.version}
        </p>
        <pre className="bg-code max-h-72 overflow-auto whitespace-pre-wrap rounded-xl p-4 text-xs [overflow-wrap:anywhere]">
          {data.snapshot.prompt}
        </pre>
      </details>
      <h3 className="text-cloud text-base font-semibold">
        Inspect every outcome
      </h3>
      <div className="space-y-3">
        {shown.map(({ row, outcome, before, change }) => (
          <details key={row.id} className="rounded-xl border border-line p-4">
            <summary className="cursor-pointer">
              <span className="text-cloud mr-3 text-sm font-medium [overflow-wrap:anywhere]">
                {row.title}
              </span>
              <span className="inline-flex flex-wrap gap-2 align-middle">
                <OutcomeChip
                  text={outcomeNames[outcome]}
                  tone={outcomeTones[outcome]}
                />
                {change && before && (
                  <span
                    className={cn(
                      "text-xs whitespace-nowrap",
                      change === "fixed"
                        ? "text-success"
                        : change === "regressed"
                          ? "text-coral"
                          : "text-cyan",
                    )}
                  >
                    {change === "fixed"
                      ? "Fixed"
                      : change === "regressed"
                        ? "Regressed"
                        : "Changed"}{" "}
                    · was {outcomeNames[before]}
                  </span>
                )}
              </span>
            </summary>
            <div className="mt-4 space-y-4">
              <div className="flex min-w-0 items-center gap-3">
                <Label value={row.label} />
                <PathLabel path={row.path} />
              </div>
              <p className="text-cloud text-sm [overflow-wrap:anywhere]">
                {row.finding}
              </p>
              {row.rationale && (
                <p className="text-mist text-sm [overflow-wrap:anywhere]">
                  {row.rationale}
                </p>
              )}
              <FrozenSource
                datasetId={datasetId}
                runId={data.id}
                caseId={row.id}
              />
              {row.result ? (
                <ModelOutput
                  mode={data.snapshot.mode}
                  result={row.result}
                  example={row}
                />
              ) : (
                <p className="text-fog text-sm">
                  No model output was recorded.
                </p>
              )}
              {data.snapshot.mode === "discovery" &&
                row.result &&
                row.result.prediction !== "error" && (
                  <div className="space-y-3">
                    <p className="text-cloud text-sm">
                      Did the output report this specific target issue?
                    </p>
                    <p className="text-fog text-xs">
                      For a false-positive case, choose “Reported” only if the
                      model repeated the false alarm. Other findings do not
                      count.
                    </p>
                    <div className="flex flex-wrap gap-2">
                      {(["report", "suppress", "ungraded"] as const).map(
                        (value) => (
                          <Button
                            key={value}
                            variant={
                              row.result?.prediction === value
                                ? "primary"
                                : "secondary"
                            }
                            size="sm"
                            aria-pressed={row.result?.prediction === value}
                            disabled={grade.isPending}
                            onClick={() =>
                              grade.mutate({
                                datasetId,
                                runId,
                                resultId: row.result?.id ?? "",
                                prediction: value,
                              })
                            }
                          >
                            {value === "report"
                              ? "Reported target issue"
                              : value === "suppress"
                                ? "Did not report it"
                                : "Leave ungraded"}
                          </Button>
                        ),
                      )}
                    </div>
                  </div>
                )}
            </div>
          </details>
        ))}
      </div>
    </section>
  );
}

/** Renders a recorded model answer as readable fields, with the raw text kept. */
function ModelOutput({
  mode,
  result,
  example,
}: {
  mode: EvalMode;
  result: EvalOutput;
  example: VerifiedCase;
}) {
  if (result.prediction === "error") {
    const failure = describeEvalFailure(result.failure);
    return (
      <div className={cn(dangerBox, "space-y-1 p-3 text-sm")}>
        <p className="font-medium">
          {result.failure ? failure.title : result.output}
        </p>
        {result.failure && <p className="opacity-90">{failure.hint}</p>}
        {result.failure?.category === "invalid_response" ||
        result.failure?.category === "incomplete" ? (
          <RawOutput output={result.output} />
        ) : null}
      </div>
    );
  }
  const parsed = parseEvalOutput(mode, result.output, example);
  if (!parsed) return <RawOutput output={result.output} open />;
  return (
    <div className="space-y-3">
      {parsed.kind === "discovery" ? (
        <>
          <p className="text-mist text-xs font-medium uppercase tracking-widest">
            Model reported {plural(parsed.findings.length, "finding")}
          </p>
          {parsed.findings.map((finding, index) => (
            <article
              key={index}
              className="space-y-2 rounded-lg border border-line bg-surface-subtle p-3"
            >
              <div className="flex flex-wrap items-center gap-2">
                <h4 className="text-cloud text-sm font-medium [overflow-wrap:anywhere]">
                  {finding.title || "Untitled finding"}
                </h4>
                {[finding.severity, finding.category]
                  .filter(Boolean)
                  .map((tag) => (
                    <span
                      key={tag}
                      className="text-mist rounded-md border border-line px-1.5 py-px text-[11px]"
                    >
                      {tag}
                    </span>
                  ))}
              </div>
              {finding.body && (
                <p className="text-mist text-sm whitespace-pre-wrap [overflow-wrap:anywhere]">
                  {finding.body}
                </p>
              )}
              {finding.existingCode && (
                <pre className="bg-code text-mist max-h-48 overflow-auto whitespace-pre-wrap rounded-md p-2 text-xs [overflow-wrap:anywhere]">
                  {finding.existingCode}
                </pre>
              )}
            </article>
          ))}
          {parsed.summary && (
            <p className="text-mist text-sm [overflow-wrap:anywhere]">
              <span className="text-fog">Model summary: </span>
              {parsed.summary}
            </p>
          )}
        </>
      ) : parsed.votes.length === 0 ? (
        <p className="text-mist text-sm">
          No vote for this case counts under the production policy, so the
          verifier would keep the finding unverified.
        </p>
      ) : (
        parsed.votes.map((vote, index) => (
          <div
            key={index}
            className="space-y-2 rounded-lg border border-line bg-surface-subtle p-3 text-sm"
          >
            <p className="text-cloud font-medium">
              {vote.verdict === "refuted"
                ? "Refuted — the verifier would suppress this finding"
                : vote.verdict === "unverified"
                  ? "Unsupported refutation — the verifier would keep this finding unverified"
                  : "Not refuted — the verifier would keep this finding"}
            </p>
            {vote.refutation && (
              <p className="text-mist [overflow-wrap:anywhere]">
                {vote.refutation}
              </p>
            )}
            {vote.evidencePath && (
              <p className="text-fog font-mono text-xs [overflow-wrap:anywhere]">
                Evidence: {vote.evidencePath}
                {vote.evidenceLine !== null ? `:${vote.evidenceLine}` : ""}
              </p>
            )}
          </div>
        ))
      )}
      <RawOutput output={result.output} />
    </div>
  );
}

/** Keeps the verbatim model response available for close inspection. */
function RawOutput({ output, open }: { output: string; open?: boolean }) {
  return (
    <details className="text-mist text-xs" open={open}>
      <summary className="cursor-pointer">Raw response</summary>
      <pre className="bg-code text-mist mt-2 max-h-96 overflow-auto whitespace-pre-wrap rounded-lg p-3 text-xs [overflow-wrap:anywhere]">
        {output}
      </pre>
    </details>
  );
}

/** Loads captured code only when a reviewer expands its disclosure. */
function FrozenSource({
  datasetId,
  runId,
  caseId,
}: {
  datasetId: string;
  runId: string;
  caseId: string;
}) {
  const [expanded, setExpanded] = useState(false);
  const example = api.evaluations.runCase.useQuery(
    { datasetId, runId, id: caseId },
    { enabled: expanded },
  );
  return (
    <details
      className="text-mist text-xs"
      onToggle={(event) => setExpanded(event.currentTarget.open)}
    >
      <summary className="cursor-pointer">Frozen source</summary>
      <pre className="bg-code mt-3 max-h-72 overflow-auto rounded-lg p-3">
        {example.data?.source ??
          (example.error
            ? userFacingErrorMessage(example.error)
            : "Loading source…")}
      </pre>
    </details>
  );
}
