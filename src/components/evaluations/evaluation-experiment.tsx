"use client";

import { ArrowUpRight, Play, Plus, TriangleAlert } from "lucide-react";
import Link from "next/link";
import { useState } from "react";
import { toast } from "sonner";
import { Button } from "~/components/ui/button";
import {
  type EvalCase,
  type EvalMode,
  type EvalSplit,
  MAX_RUN_CASES,
  plural,
} from "~/lib/evaluation-rules";
import { userFacingErrorMessage } from "~/lib/user-facing-error";
import { cn } from "~/lib/utils";
import { api, type RouterOutputs } from "~/trpc/react";
import { shortStageNames, splitNames, stageNames } from "./evaluation-model";
import { RunResults } from "./evaluation-run";
import {
  dangerBox,
  field,
  formatRunDate,
  Label,
  panel,
  useUnsavedChangesWarning,
  warningText,
} from "./evaluation-ui";

type RunSummary = RouterOutputs["evaluations"]["detail"]["runs"][number];
type ExperimentCase = {
  id: string;
  title: string;
  label: EvalCase["label"];
  split: EvalSplit;
};

const stageDescriptions: Record<EvalMode, string> = {
  discovery:
    "Can the scout find the issue without seeing the expected answer? Match reported findings before scoring.",
  verification:
    "Does the production refuter keep real bugs and reject false positives? Decisions are scored automatically.",
};

/** Describes a run in one line for compact pickers. */
function runDescription(run: RunSummary) {
  return [
    run.mode && shortStageNames[run.mode],
    run.split && splitNames[run.split],
    formatRunDate(run.createdAt),
    run.status === "completed" ? null : run.status,
  ]
    .filter(Boolean)
    .join(" · ");
}

/** Configures a candidate prompt and browses immutable experiment history. */
export function Experiment({
  datasetId,
  cases,
  runs,
  runId,
  onRunChange,
  baselineId,
  onBaselineChange,
  onStarted,
}: {
  datasetId: string;
  cases: ExperimentCase[];
  runs: RunSummary[];
  runId: string;
  onRunChange: (id: string) => void;
  baselineId: string;
  onBaselineChange: (id: string) => void;
  onStarted: () => void;
}) {
  return (
    <div className="@container">
      <div
        className={cn(
          "grid gap-5",
          runs.length > 0 &&
            "@4xl:grid-cols-[17rem_minmax(0,1fr)] @4xl:items-start",
        )}
      >
        {runs.length > 0 && (
          <RunHistory runs={runs} runId={runId} onRunChange={onRunChange} />
        )}
        <div className="min-w-0">
          {/* The form stays mounted while a run is open so drafts survive. */}
          <div hidden={Boolean(runId)}>
            <ExperimentForm
              datasetId={datasetId}
              cases={cases}
              onStarted={(id) => {
                onRunChange(id);
                onStarted();
              }}
            />
          </div>
          {runId && runs.length === 0 && (
            <Button
              variant="secondary"
              className="mb-4"
              onClick={() => onRunChange("")}
            >
              <Plus className="size-4" aria-hidden="true" />
              New experiment
            </Button>
          )}
          {runId && (
            <RunResults
              key={runId}
              datasetId={datasetId}
              runId={runId}
              runs={runs}
              baselineId={baselineId}
              onBaselineChange={onBaselineChange}
            />
          )}
        </div>
      </div>
    </div>
  );
}

/** Lists past runs in a side column on wide layouts and a picker on narrow ones. */
function RunHistory({
  runs,
  runId,
  onRunChange,
}: {
  runs: RunSummary[];
  runId: string;
  onRunChange: (id: string) => void;
}) {
  return (
    <>
      <div className="flex items-end gap-2 @4xl:hidden">
        <label className="text-mist min-w-0 flex-1 text-xs font-medium">
          Experiment history
          <select
            aria-label="Experiment history"
            className={cn(field, "mt-2")}
            value={runId}
            onChange={(event) => onRunChange(event.target.value)}
          >
            <option value="">New experiment</option>
            {runs.map((run) => (
              <option key={run.id} value={run.id}>
                {run.name} — {runDescription(run)}
              </option>
            ))}
          </select>
        </label>
        {runId && (
          <Button
            variant="secondary"
            aria-label="New experiment"
            title="New experiment"
            className="size-11 shrink-0 px-0 sm:w-auto sm:px-4"
            onClick={() => onRunChange("")}
          >
            <Plus className="size-4" aria-hidden="true" />
            <span className="hidden sm:inline">New experiment</span>
          </Button>
        )}
      </div>
      <nav
        aria-label="Past experiments"
        className={cn(
          panel,
          "sticky top-4 hidden max-h-[calc(100dvh-2rem)] overflow-y-auto p-2 @4xl:block sm:p-2",
        )}
      >
        <button
          type="button"
          aria-current={runId ? undefined : "page"}
          onClick={() => onRunChange("")}
          className={cn(
            "flex w-full items-center gap-2 rounded-xl px-3 py-2.5 text-left text-sm font-medium transition",
            runId
              ? "text-cloud hover:bg-surface-hover"
              : "bg-lime/10 text-cloud ring-1 ring-lime/40",
          )}
        >
          <Plus className="text-lime size-4" aria-hidden="true" />
          New experiment
        </button>
        <h2 className="text-fog mt-3 mb-1 px-3 text-[11px] font-semibold uppercase tracking-widest">
          History · {runs.length}
        </h2>
        <ul className="space-y-0.5">
          {runs.map((run) => (
            <li key={run.id}>
              <button
                type="button"
                aria-current={run.id === runId ? "page" : undefined}
                onClick={() => onRunChange(run.id)}
                className={cn(
                  "w-full rounded-xl px-3 py-2.5 text-left transition",
                  run.id === runId
                    ? "bg-lime/10 ring-1 ring-lime/40"
                    : "hover:bg-surface-hover",
                )}
              >
                <span className="text-cloud block text-sm font-medium leading-5 [overflow-wrap:anywhere]">
                  {run.name}
                </span>
                <span className="text-mist mt-1 block text-xs">
                  {[
                    run.mode && shortStageNames[run.mode],
                    run.split && splitNames[run.split],
                    run.caseCount !== null && plural(run.caseCount, "case"),
                  ]
                    .filter(Boolean)
                    .join(" · ")}
                </span>
                <span className="text-fog mt-0.5 flex flex-wrap items-center gap-x-2 text-xs">
                  {formatRunDate(run.createdAt)}
                  {run.status !== "completed" && (
                    <span
                      className={cn(
                        "rounded-md px-1.5 py-px text-[11px]",
                        run.status === "running"
                          ? "bg-lime/10 text-lime"
                          : "bg-surface-subtle text-mist",
                      )}
                    >
                      {run.status}
                    </span>
                  )}
                </span>
              </button>
            </li>
          ))}
        </ul>
      </nav>
    </>
  );
}

/** Collects a candidate prompt, stage, split and cases, then starts a run. */
function ExperimentForm({
  datasetId,
  cases,
  onStarted,
}: {
  datasetId: string;
  cases: ExperimentCase[];
  onStarted: (runId: string) => void;
}) {
  const prompts = api.evaluations.prompts.useQuery();
  const [mode, setMode] = useState<EvalMode>("discovery");
  const [split, setSplit] = useState<EvalSplit>("development");
  const [name, setName] = useState("");
  const [drafts, setDrafts] = useState<Partial<Record<EvalMode, string>>>({});
  const [selections, setSelections] = useState<Record<string, string[]>>({});
  const live = prompts.data?.[mode];
  const prompt = drafts[mode] ?? live ?? "";
  const edited = (Object.keys(drafts) as EvalMode[]).filter(
    (key) => drafts[key] !== undefined && drafts[key] !== prompts.data?.[key],
  );
  useUnsavedChangesWarning(edited.length > 0);
  /** Lists the labeled cases of one split. */
  const labeled = (value: EvalSplit) =>
    cases.filter((row) => row.label !== "unlabeled" && row.split === value);
  const eligible = labeled(split);
  const selectionKey = `${datasetId}:${split}`;
  const eligibleIds = new Set(eligible.map((row) => row.id));
  const chosen =
    selections[selectionKey]?.filter((id) => eligibleIds.has(id)) ??
    eligible.slice(0, MAX_RUN_CASES).map((row) => row.id);
  const chosenIds = new Set(chosen);
  const atLimit = chosen.length >= MAX_RUN_CASES;
  const model = prompts.data?.model;
  const start = api.evaluations.startRun.useMutation({
    onSuccess: (run) => {
      setName("");
      onStarted(run.id);
    },
    onError: (e) => toast.error(userFacingErrorMessage(e)),
  });
  /** Replaces the chosen cases for the current dataset and split. */
  function choose(ids: string[]) {
    setSelections({ ...selections, [selectionKey]: ids });
  }
  const blocker = prompts.isLoading
    ? "Loading the live prompt and AI configuration…"
    : prompts.error
      ? "The live prompt could not be loaded."
      : !model
        ? "Configure an AI provider before running experiments."
        : !eligible.length
          ? `No labeled ${split} cases yet. Label cases on the Cases tab first.`
          : !chosen.length
            ? "Select at least one case."
            : !prompt.trim()
              ? "Add a candidate system prompt."
              : !name.trim()
                ? "Name the experiment."
                : null;
  return (
    <form
      className={cn(panel, "space-y-6")}
      aria-labelledby="experiment-form-title"
      onSubmit={(e) => {
        e.preventDefault();
        if (blocker) return;
        start.mutate({
          datasetId,
          name: name.trim(),
          mode,
          split,
          prompt,
          caseIds: chosen,
        });
      }}
    >
      <h2
        id="experiment-form-title"
        className="text-cloud text-lg font-semibold"
      >
        Try a candidate prompt
      </h2>
      <fieldset>
        <legend className="text-mist text-sm">Review stage</legend>
        <div className="mt-2 grid gap-3 sm:grid-cols-2">
          {(["discovery", "verification"] as const).map((value) => (
            <label
              key={value}
              className={cn(
                "relative cursor-pointer rounded-xl border p-3 transition has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-lime sm:p-4",
                mode === value
                  ? "border-lime bg-lime/5"
                  : "border-line hover:border-line-strong",
              )}
            >
              <input
                type="radio"
                name="experiment-stage"
                value={value}
                checked={mode === value}
                onChange={() => setMode(value)}
                className="absolute inset-0 size-full cursor-pointer appearance-none rounded-xl opacity-0"
              />
              <span className="text-cloud flex items-center gap-2 text-sm font-semibold">
                <span
                  aria-hidden="true"
                  className={cn(
                    "grid size-4 shrink-0 place-items-center rounded-full border",
                    mode === value ? "border-lime" : "border-line-strong",
                  )}
                >
                  {mode === value && (
                    <span className="bg-lime size-2 rounded-full" />
                  )}
                </span>
                {stageNames[value]}
              </span>
              <span className="text-mist mt-1.5 block text-xs leading-5">
                {stageDescriptions[value]}
              </span>
            </label>
          ))}
        </div>
      </fieldset>
      <div className="grid gap-4 md:grid-cols-2">
        <label className="text-mist text-sm">
          Experiment name
          <input
            required
            maxLength={120}
            className={cn(field, "mt-2")}
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="Baseline / stronger evidence requirement"
          />
        </label>
        <label className="text-mist text-sm">
          Evaluate split
          <select
            className={cn(field, "mt-2")}
            value={split}
            onChange={(e) => setSplit(e.target.value as EvalSplit)}
          >
            {(["development", "holdout"] as const).map((value) => (
              <option key={value} value={value}>
                {splitNames[value]} (
                {plural(labeled(value).length, "labeled case")})
              </option>
            ))}
          </select>
        </label>
      </div>
      {split === "holdout" && (
        <p className={cn(warningText, "-mt-2 text-sm")}>
          Reserve holdout runs for final validation. Repeated tuning against
          these results turns them into development data.
        </p>
      )}
      <fieldset className="min-w-0">
        {/* Floating the legend lets it share a row with the selection actions. */}
        <legend className="text-mist float-left py-1.5 text-sm">
          Cases in this run
          <span className="text-fog ml-2 text-xs">
            {chosen.length} of{" "}
            {plural(eligible.length, `labeled ${split} case`)} selected
          </span>
        </legend>
        {eligible.length > 1 && (
          <div className="float-right flex gap-1">
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="h-8 px-3"
              disabled={
                chosen.length === Math.min(eligible.length, MAX_RUN_CASES)
              }
              onClick={() =>
                choose(eligible.slice(0, MAX_RUN_CASES).map((row) => row.id))
              }
            >
              {eligible.length > MAX_RUN_CASES
                ? `Select first ${MAX_RUN_CASES}`
                : "Select all"}
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="h-8 px-3"
              disabled={!chosen.length}
              onClick={() => choose([])}
            >
              Clear
            </Button>
          </div>
        )}
        <div className="clear-both" />
        {eligible.length > MAX_RUN_CASES && (
          <p className={cn(warningText, "mt-2 text-sm leading-6")}>
            A run can include at most {MAX_RUN_CASES} cases, and this split has{" "}
            {eligible.length}. Choose which {MAX_RUN_CASES} to run, or move some
            cases to the other split.
          </p>
        )}
        {eligible.length > 0 ? (
          <ul className="@container mt-2 max-h-64 divide-y divide-line overflow-y-auto rounded-xl border border-line">
            {eligible.map((row) => {
              const checked = chosenIds.has(row.id);
              return (
                <li key={row.id}>
                  <label
                    className={cn(
                      "grid grid-cols-[auto_minmax(0,1fr)] items-center gap-x-3 gap-y-1 px-3 py-2 @md:grid-cols-[auto_minmax(0,1fr)_auto]",
                      !checked && atLimit
                        ? "cursor-not-allowed opacity-60"
                        : "hover:bg-surface-hover cursor-pointer",
                    )}
                  >
                    <input
                      type="checkbox"
                      className="accent-lime size-4 shrink-0"
                      checked={checked}
                      disabled={!checked && atLimit}
                      onChange={() =>
                        choose(
                          checked
                            ? chosen.filter((id) => id !== row.id)
                            : [...chosen, row.id],
                        )
                      }
                    />
                    <span className="text-cloud min-w-0 text-sm [overflow-wrap:anywhere]">
                      {row.title}
                    </span>
                    <span className="col-start-2 @md:col-start-3">
                      <Label value={row.label} />
                    </span>
                  </label>
                </li>
              );
            })}
          </ul>
        ) : (
          <p className="text-fog mt-2 rounded-xl border border-dashed border-line px-3 py-4 text-sm">
            No labeled {split} cases. Unlabeled cases never reach the reviewer.
          </p>
        )}
      </fieldset>
      <div>
        <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
          <label htmlFor="candidate-prompt" className="text-mist text-sm">
            Candidate system prompt
            {drafts[mode] !== undefined && drafts[mode] !== live && (
              <span className="bg-violet/10 text-violet ml-2 rounded-md px-1.5 py-0.5 text-[11px]">
                Edited
              </span>
            )}
          </label>
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
            <Button
              variant="ghost"
              size="sm"
              type="button"
              className="h-8 px-3"
              disabled={drafts[mode] === undefined || drafts[mode] === live}
              onClick={() => {
                const { [mode]: _discarded, ...rest } = drafts;
                setDrafts(rest);
              }}
            >
              Reset to live prompt
            </Button>
            <Link
              href="/settings/ai"
              className="text-cyan inline-flex items-center gap-1 whitespace-nowrap text-xs"
            >
              Live prompt settings
              <ArrowUpRight className="size-3" aria-hidden="true" />
            </Link>
          </div>
        </div>
        {prompts.error ? (
          <div
            role="alert"
            className={cn(
              dangerBox,
              "mt-2 flex flex-wrap items-center justify-between gap-3 px-3 py-3 text-sm",
            )}
          >
            Could not load the live prompt:{" "}
            {userFacingErrorMessage(prompts.error)}
            <Button
              type="button"
              variant="secondary"
              size="sm"
              loading={prompts.isFetching}
              onClick={() => void prompts.refetch()}
            >
              Retry
            </Button>
          </div>
        ) : (
          <textarea
            id="candidate-prompt"
            required
            spellCheck={false}
            disabled={prompts.isLoading}
            aria-busy={prompts.isLoading || undefined}
            placeholder={prompts.isLoading ? "Loading live prompt…" : undefined}
            className={cn(
              field,
              "mt-2 h-52 font-mono text-xs leading-5 sm:h-72",
            )}
            value={prompt}
            onChange={(e) => setDrafts({ ...drafts, [mode]: e.target.value })}
          />
        )}
      </div>
      {prompts.data && !model && (
        <div
          role="status"
          className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-amber-400/30 bg-amber-400/10 px-4 py-3"
        >
          <p
            className={cn(
              warningText,
              "flex min-w-0 items-start gap-2 text-sm",
            )}
          >
            <TriangleAlert
              className="mt-0.5 size-4 shrink-0"
              aria-hidden="true"
            />
            No AI provider is configured. Experiments run on your configured
            model, so set one up first.
          </p>
          <Button asChild variant="secondary" size="sm">
            <Link href="/settings/ai">Open AI settings</Link>
          </Button>
        </div>
      )}
      <div className="border-line flex flex-wrap items-center gap-x-4 gap-y-3 border-t pt-5">
        <Button
          type="submit"
          disabled={Boolean(blocker)}
          loading={start.isPending}
          aria-describedby="experiment-run-note"
        >
          <Play className="size-4" aria-hidden="true" />
          Run {plural(chosen.length, "case")}
        </Button>
        <p
          id="experiment-run-note"
          className="text-mist min-w-0 flex-1 basis-64 text-xs leading-5"
        >
          {blocker && !(prompts.data && !model) ? (
            <span className="text-cloud">{blocker}</span>
          ) : model ? (
            <>
              Runs with{" "}
              <span className="text-cloud font-medium">{model.model}</span> (
              {model.provider}).{" "}
            </>
          ) : null}{" "}
          Up to {MAX_RUN_CASES} cases per run and one active run per workspace.{" "}
          {mode === "discovery"
            ? "Up to 6 model steps per case."
            : "One verification call per case."}{" "}
          Provider usage applies; live prompts stay unchanged.
        </p>
      </div>
    </form>
  );
}
