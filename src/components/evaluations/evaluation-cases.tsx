"use client";

import { ArrowLeft, FlaskConical, Plus, Search, Trash2 } from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";
import { Button } from "~/components/ui/button";
import { ConfirmationDialog } from "~/components/ui/confirmation-dialog";
import {
  type EvalCase,
  evalCaseProblem,
  MAX_DATASET_CASES,
  plural,
} from "~/lib/evaluation-rules";
import { userFacingErrorMessage } from "~/lib/user-facing-error";
import { cn } from "~/lib/utils";
import { api, type RouterOutputs } from "~/trpc/react";
import { labelNames, matchesCaseSearch, splitNames } from "./evaluation-model";
import { field, Label, PathLabel, panel } from "./evaluation-ui";

export type CaseSummary =
  RouterOutputs["evaluations"]["detail"]["cases"][number];
export type EditableCase = EvalCase & { id?: string };

export interface CaseFilters {
  search: string;
  label: "all" | EvalCase["label"];
  split: "all" | EvalCase["split"];
}

/** Lists a dataset's cases with search, label and split filters. */
export function CaseList({
  datasetId,
  cases,
  filters,
  onFiltersChange,
  onOpen,
  onAdd,
  onRemoved,
}: {
  datasetId: string;
  cases: CaseSummary[];
  filters: CaseFilters;
  onFiltersChange: (filters: CaseFilters) => void;
  onOpen: (row: CaseSummary) => void;
  onAdd: () => void;
  onRemoved: () => void;
}) {
  const [removing, setRemoving] = useState<CaseSummary | null>(null);
  const remove = api.evaluations.deleteCase.useMutation({
    onSuccess: () => {
      setRemoving(null);
      onRemoved();
      toast.success("Case removed. Past runs keep their captured copy.");
    },
    onError: (e) => toast.error(userFacingErrorMessage(e)),
  });
  const visible = cases.filter(
    (row) =>
      (filters.label === "all" || row.label === filters.label) &&
      (filters.split === "all" || row.split === filters.split) &&
      matchesCaseSearch(row, filters.search),
  );
  /** Counts the cases matching a condition. */
  const count = (predicate: (row: CaseSummary) => boolean) =>
    cases.filter(predicate).length;
  const full = cases.length >= MAX_DATASET_CASES;
  return (
    <section className={cn(panel, "@container")}>
      <div className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 gap-y-2">
        <h2 className="text-cloud text-base font-semibold sm:text-lg">
          Your ground truth
        </h2>
        <Button
          size="sm"
          onClick={onAdd}
          disabled={full}
          title={
            full
              ? `A dataset can contain up to ${MAX_DATASET_CASES} cases`
              : undefined
          }
        >
          <Plus className="hidden size-4 min-[360px]:block" />
          Add case
        </Button>
        <p className="text-mist col-span-2 text-xs leading-5 sm:text-sm">
          {plural(
            count((row) => row.label === "bug"),
            "real bug",
          )}{" "}
          ·{" "}
          {plural(
            count((row) => row.label === "false_positive"),
            "false positive",
          )}{" "}
          · {count((row) => row.label === "unlabeled").toLocaleString("en-US")}{" "}
          need labeling
          <span className="text-fog">
            {" "}
            — {count((row) => row.split === "development")} development,{" "}
            {count((row) => row.split === "holdout")} holdout
          </span>
        </p>
      </div>
      <div className="my-4 grid grid-cols-2 gap-2 @xl:grid-cols-[minmax(0,1fr)_11rem_11rem]">
        <div className="relative col-span-2 min-w-0 @xl:col-span-1">
          <Search
            className="text-fog absolute top-3 left-3 size-4"
            aria-hidden="true"
          />
          <input
            type="search"
            className={cn(field, "pl-9")}
            placeholder="Search title, path, finding"
            aria-label="Search cases"
            value={filters.search}
            onChange={(e) =>
              onFiltersChange({ ...filters, search: e.target.value })
            }
          />
        </div>
        <select
          className={field}
          aria-label="Filter by label"
          value={filters.label}
          onChange={(e) =>
            onFiltersChange({
              ...filters,
              label: e.target.value as CaseFilters["label"],
            })
          }
        >
          <option value="all">All labels</option>
          {Object.entries(labelNames).map(([value, text]) => (
            <option key={value} value={value}>
              {text}
            </option>
          ))}
        </select>
        <select
          className={field}
          aria-label="Filter by split"
          value={filters.split}
          onChange={(e) =>
            onFiltersChange({
              ...filters,
              split: e.target.value as CaseFilters["split"],
            })
          }
        >
          <option value="all">All splits</option>
          {Object.entries(splitNames).map(([value, text]) => (
            <option key={value} value={value}>
              {text}
            </option>
          ))}
        </select>
      </div>
      {visible.length ? (
        <>
          {visible.length < cases.length && (
            <p className="text-fog mb-1 text-xs" role="status">
              Showing {visible.length} of {plural(cases.length, "case")}
            </p>
          )}
          <ul className="divide-line divide-y">
            {visible.map((row) => (
              <li
                key={row.id}
                className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 gap-y-2 py-3 @2xl:grid-cols-[minmax(0,1fr)_6.5rem_7.5rem_auto] @2xl:py-4"
              >
                <button
                  type="button"
                  className="min-w-0 text-left"
                  onClick={() => onOpen(row)}
                >
                  <span className="text-cloud block text-sm font-medium leading-5 [overflow-wrap:anywhere] hover:underline">
                    {row.title}
                  </span>
                  <PathLabel path={row.path} className="mt-1" />
                </button>
                <span className="text-fog hidden text-xs @2xl:block">
                  {splitNames[row.split]}
                </span>
                <div className="col-start-1 row-start-2 flex items-center gap-2 @2xl:col-auto @2xl:row-auto">
                  <Label value={row.label} />
                  <span className="text-fog text-xs @2xl:hidden">
                    {splitNames[row.split]}
                  </span>
                </div>
                <Button
                  variant="ghost"
                  size="icon"
                  className="col-start-2 row-start-1 self-start @2xl:col-auto @2xl:row-auto @2xl:self-center"
                  aria-label={`Delete ${row.title}`}
                  disabled={remove.isPending && remove.variables?.id === row.id}
                  onClick={() => setRemoving(row)}
                >
                  <Trash2 className="size-4" />
                </Button>
              </li>
            ))}
          </ul>
        </>
      ) : (
        <div className="py-12 text-center">
          <FlaskConical
            className="text-fog mx-auto mb-4 size-8"
            aria-hidden="true"
          />
          <h3 className="text-cloud font-medium">
            {cases.length
              ? "No cases match these filters"
              : "Start with a finding you disagree with"}
          </h3>
          {cases.length ? (
            <Button
              variant="secondary"
              size="sm"
              className="mt-4"
              onClick={() =>
                onFiltersChange({ search: "", label: "all", split: "all" })
              }
            >
              Clear filters
            </Button>
          ) : (
            <p className="text-mist mx-auto mt-2 max-w-lg text-sm leading-6">
              Use “Save to evals” on a review finding, or add a case here.
              Include missed bugs as real bugs to measure recall, and reserve
              some examples for holdout testing.
            </p>
          )}
        </div>
      )}
      <p className="text-fog mt-4 border-t border-line pt-4 text-xs leading-5">
        Labels are human judgments, never inferred from the reviewer’s verdict.
        Unlabeled cases are excluded from runs. Source code is encrypted at
        rest.
      </p>
      {removing && (
        <ConfirmationDialog
          title="Remove this case?"
          description={
            <>
              “{removing.title}” leaves this dataset and future runs. Past runs
              keep their captured copy.
            </>
          }
          confirmLabel="Remove case"
          confirmVariant="danger"
          icon={<Trash2 className="text-coral size-5" aria-hidden="true" />}
          pending={remove.isPending}
          pendingLabel="Removing…"
          onCancel={() => setRemoving(null)}
          onConfirm={() => remove.mutate({ datasetId, id: removing.id })}
        />
      )}
    </section>
  );
}

/** Edits one human annotation and its reproducible, bounded source context. */
export function CaseEditor({
  datasetId,
  initial,
  draft,
  dirty,
  onChange,
  onClose,
  onSaved,
}: {
  datasetId: string;
  initial: EditableCase;
  draft: EditableCase;
  dirty: boolean;
  onChange: (draft: EditableCase) => void;
  onClose: () => void;
  onSaved: () => void;
}) {
  const [error, setError] = useState("");
  const save = api.evaluations.saveCase.useMutation({
    onSuccess: () => {
      toast.success("Evaluation case saved");
      onSaved();
    },
    onError: (e) => setError(userFacingErrorMessage(e)),
  });
  /** Applies a field edit and clears the previous validation message. */
  function update(patch: Partial<EditableCase>) {
    setError("");
    onChange({ ...draft, ...patch });
  }
  return (
    <form
      className={cn(panel, "space-y-5")}
      onSubmit={(e) => {
        e.preventDefault();
        const problem = evalCaseProblem(draft);
        if (problem) {
          setError(problem);
          return;
        }
        const { id: _id, ...example } = draft;
        save.mutate({ datasetId, id: initial.id, example });
      }}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-cloud text-lg font-semibold">
          {initial.id ? "Edit case" : "Add evaluation case"}
        </h2>
        <Button variant="ghost" type="button" onClick={onClose}>
          <ArrowLeft className="size-4" />
          Back to cases
        </Button>
      </div>
      <div className="grid gap-4 md:grid-cols-2">
        <label className="text-mist text-sm">
          Case title
          <input
            required
            maxLength={180}
            className={cn(field, "mt-2")}
            value={draft.title}
            onChange={(e) => update({ title: e.target.value })}
            placeholder="Null user causes a crash"
          />
        </label>
        <label className="text-mist text-sm">
          File path
          <input
            required
            maxLength={500}
            className={cn(field, "mt-2")}
            value={draft.path}
            onChange={(e) => update({ path: e.target.value })}
            placeholder="src/auth/session.ts"
          />
        </label>
      </div>
      <div className="grid gap-4 md:grid-cols-2">
        <label className="text-mist text-sm">
          Ground-truth label
          <select
            className={cn(field, "mt-2")}
            value={draft.label}
            onChange={(e) =>
              update({ label: e.target.value as EvalCase["label"] })
            }
          >
            {Object.entries(labelNames).map(([value, text]) => (
              <option key={value} value={value}>
                {text}
              </option>
            ))}
          </select>
        </label>
        <label className="text-mist text-sm">
          Dataset split
          <select
            className={cn(field, "mt-2")}
            value={draft.split}
            onChange={(e) =>
              update({ split: e.target.value as EvalCase["split"] })
            }
          >
            <option value="development">Development — tune prompts here</option>
            <option value="holdout">
              Holdout — check generalization later
            </option>
          </select>
        </label>
      </div>
      <label className="text-mist block text-sm">
        Finding or missed bug
        <textarea
          required
          className={cn(field, "mt-2 min-h-24")}
          value={draft.finding}
          onChange={(e) => update({ finding: e.target.value })}
          placeholder="Describe the specific issue the reviewer should report or reject."
        />
      </label>
      <label className="text-mist block text-sm">
        Why is this label correct?
        <textarea
          className={cn(field, "mt-2 min-h-20")}
          value={draft.rationale}
          onChange={(e) => update({ rationale: e.target.value })}
          placeholder="Explain the behavior, invariant or test that establishes ground truth."
        />
      </label>
      <label className="text-mist block text-sm">
        Frozen source code
        <textarea
          required
          spellCheck={false}
          className={cn(field, "mt-2 min-h-56 font-mono text-xs")}
          value={draft.source}
          onChange={(e) => update({ source: e.target.value })}
        />
      </label>
      <p className="text-fog text-xs leading-5">
        Capture enough context to decide this issue. Discovery reviews this
        entire file, without seeing the label, title, rationale or expected
        finding. It cannot inspect the rest of the repository.
      </p>
      <details className="text-mist text-sm">
        <summary className="cursor-pointer">
          Verification context: quoted code and previous source
        </summary>
        <label className="mt-4 block">
          Quoted code
          <textarea
            className={cn(field, "mt-2 min-h-20 font-mono text-xs")}
            value={draft.existingCode}
            onChange={(e) => update({ existingCode: e.target.value })}
          />
        </label>
        <label className="mt-4 block">
          Previous source
          <textarea
            className={cn(field, "mt-2 min-h-24 font-mono text-xs")}
            value={draft.previousSource}
            onChange={(e) => update({ previousSource: e.target.value })}
          />
        </label>
      </details>
      {error && (
        <p role="alert" className="text-coral text-sm">
          {error}
        </p>
      )}
      <div className="flex flex-wrap items-center justify-end gap-3">
        {dirty && (
          <p className="text-fog mr-auto text-xs" role="status">
            Unsaved changes
          </p>
        )}
        <Button variant="secondary" type="button" onClick={onClose}>
          Cancel
        </Button>
        <Button loading={save.isPending} type="submit">
          Save case
        </Button>
      </div>
    </form>
  );
}
