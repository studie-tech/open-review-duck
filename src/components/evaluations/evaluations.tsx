"use client";

import {
  FlaskConical,
  Pencil,
  Plus,
  Trash2,
  TriangleAlert,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { PageContainer } from "~/components/page-container";
import { Button } from "~/components/ui/button";
import { ConfirmationDialog } from "~/components/ui/confirmation-dialog";
import { plural } from "~/lib/evaluation-rules";
import { userFacingErrorMessage } from "~/lib/user-facing-error";
import { cn } from "~/lib/utils";
import { api } from "~/trpc/react";
import {
  CaseEditor,
  type CaseFilters,
  CaseList,
  type EditableCase,
} from "./evaluation-cases";
import { Experiment } from "./evaluation-experiment";
import {
  type EvaluationLocation,
  type EvaluationTab,
  evaluationSearch,
  nextTabIndex,
} from "./evaluation-model";
import { field, panel, useUnsavedChangesWarning } from "./evaluation-ui";

const lastDatasetKey = "reviewduck:evaluations:dataset";
const emptyCase: EditableCase = {
  title: "",
  path: "",
  source: "",
  previousSource: "",
  finding: "",
  existingCode: "",
  label: "unlabeled",
  rationale: "",
  split: "development",
};
const tabs: { value: EvaluationTab; label: string }[] = [
  { value: "cases", label: "Cases" },
  { value: "experiment", label: "Experiments" },
];
const steps = [
  {
    title: "Capture & label",
    body: "Save review findings and missed bugs with their frozen code, then label each one as a real bug or a false positive.",
  },
  {
    title: "Test a prompt",
    body: "Run a candidate prompt against the labeled cases without changing live reviews.",
  },
  {
    title: "Compare results",
    body: "Inspect every outcome, compare runs on the same cases, and confirm on holdout cases.",
  },
];

interface EditorState {
  datasetId: string;
  initial: EditableCase;
  draft: EditableCase;
}

/** Renders dataset selection, curation and isolated prompt experiments. */
export function Evaluations({
  findingId,
  initial,
}: {
  findingId?: string;
  initial: EvaluationLocation;
}) {
  const utils = api.useUtils();
  const datasets = api.evaluations.list.useQuery();
  const [datasetId, setDatasetId] = useState(initial.dataset);
  const [tab, setTab] = useState<EvaluationTab>(initial.tab);
  const [experimentOpened, setExperimentOpened] = useState(
    initial.tab === "experiment",
  );
  const [runId, setRunId] = useState(initial.run);
  const [baselineId, setBaselineId] = useState(initial.baseline);
  const [datasetForm, setDatasetForm] = useState<"create" | "rename" | null>(
    null,
  );
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [captureSaved, setCaptureSaved] = useState(false);
  const [captureDismissed, setCaptureDismissed] = useState(false);
  const [editor, setEditor] = useState<EditorState | null>(null);
  // Bumped whenever the open case changes, so a late case fetch cannot
  // replace a newer draft.
  const editorIntent = useRef(0);
  const [datasetFormDirty, setDatasetFormDirty] = useState(false);
  const [discard, setDiscard] = useState<{
    action: () => void;
    caseEdits: boolean;
    datasetEdits: boolean;
  } | null>(null);
  const [filters, setFilters] = useState<CaseFilters>({
    search: "",
    label: "all",
    split: "all",
  });
  const tabRefs = useRef<(HTMLButtonElement | null)[]>([]);
  const capture = api.evaluations.finding.useQuery(
    { findingId: findingId ?? "" },
    { enabled: Boolean(findingId), retry: false },
  );
  const rows = datasets.data ?? [];
  const selectedId = rows.some((row) => row.id === datasetId)
    ? datasetId
    : (rows[0]?.id ?? "");
  const selected = rows.find((row) => row.id === selectedId);
  const detail = api.evaluations.detail.useQuery(
    { datasetId: selectedId },
    { enabled: Boolean(selectedId) },
  );
  const cases = detail.data?.cases ?? [];
  const runs = detail.data?.runs ?? [];
  const editorDirty = Boolean(
    editor && JSON.stringify(editor.draft) !== JSON.stringify(editor.initial),
  );
  const renameDirty = datasetForm === "rename" && datasetFormDirty;
  useUnsavedChangesWarning(editorDirty || datasetFormDirty);

  useEffect(() => {
    if (initial.dataset) return;
    const remembered = window.localStorage.getItem(lastDatasetKey);
    if (remembered) setDatasetId(remembered);
  }, [initial.dataset]);

  useEffect(() => {
    if (!selectedId) return;
    window.localStorage.setItem(lastDatasetKey, selectedId);
    const search = evaluationSearch(window.location.search, {
      dataset: selectedId,
      tab,
      run: runId,
      baseline: baselineId,
    });
    if (search !== window.location.search)
      window.history.replaceState(
        null,
        "",
        `${window.location.pathname}${search}`,
      );
  }, [selectedId, tab, runId, baselineId]);

  /**
   * Runs an action now, or after confirming that unsaved edits go: case edits
   * always, and dataset rename edits when `withRename` says the action drops them.
   */
  function guard(action: () => void, withRename = false) {
    const datasetEdits = withRename && renameDirty;
    if (editorDirty || datasetEdits)
      setDiscard({ action, caseEdits: editorDirty, datasetEdits });
    else action();
  }
  /** Replaces the open case, invalidating case fetches still in flight. */
  function changeEditor(next: EditorState | null) {
    editorIntent.current++;
    setEditor(next);
  }
  /** Shows another dataset, leaving the current case editor and run. */
  function switchDataset(id: string, next?: EditableCase) {
    guard(() => {
      setDatasetId(id);
      // The rename form holds the previous dataset's name and description.
      setDatasetForm((form) => (form === "rename" ? null : form));
      changeEditor(next ? { datasetId: id, initial: next, draft: next } : null);
      setRunId("");
      setBaselineId("");
      setConfirmDelete(false);
    }, true);
  }
  /** Opens a case in the editor of the selected dataset. */
  function openEditor(next: EditableCase) {
    setTab("cases");
    changeEditor({ datasetId: selectedId, initial: next, draft: next });
  }
  /** Selects a tab, mounting the experiment panel the first time it opens. */
  function selectTab(value: EvaluationTab) {
    setTab(value);
    if (value === "experiment") setExperimentOpened(true);
  }

  const create = api.evaluations.create.useMutation({
    onSuccess: async (row) => {
      await utils.evaluations.list.invalidate();
      setDatasetForm(null);
      switchDataset(row.id, capture.data ?? undefined);
    },
    onError: (e) => toast.error(userFacingErrorMessage(e)),
  });
  const rename = api.evaluations.rename.useMutation({
    onSuccess: async () => {
      await utils.evaluations.list.invalidate();
      setDatasetForm(null);
      toast.success("Dataset renamed");
    },
    onError: (e) => toast.error(userFacingErrorMessage(e)),
  });
  const deleteDataset = api.evaluations.deleteDataset.useMutation({
    onSuccess: async () => {
      setConfirmDelete(false);
      changeEditor(null);
      setRunId("");
      setBaselineId("");
      setDatasetId("");
      window.localStorage.removeItem(lastDatasetKey);
      await utils.evaluations.list.invalidate();
      toast.success("Dataset deleted");
    },
    onError: (e) => toast.error(userFacingErrorMessage(e)),
  });
  const runningRun = runs.some((run) => run.status === "running");
  const onboarding = datasets.data?.length === 0;

  return (
    <PageContainer className="min-w-0 space-y-6">
      <header className="mb-8 flex flex-col gap-5 sm:flex-row sm:items-start sm:justify-between">
        <div className="min-w-0">
          <div className="mb-3 flex items-center gap-2 text-xs font-semibold uppercase tracking-[0.2em] text-lime">
            <FlaskConical className="size-4 shrink-0" aria-hidden="true" />
            Evaluations
          </div>
          <h1 className="text-3xl font-semibold tracking-tight text-cloud sm:text-4xl">
            Reviewer lab
          </h1>
          <p className="mt-2 max-w-2xl text-sm leading-6 text-mist">
            Build datasets, test prompts, compare results.
          </p>
        </div>
        {!onboarding && (
          <details className="relative shrink-0 self-start text-xs text-mist">
            <Button asChild variant="secondary" size="sm">
              <summary className="cursor-pointer">How it works</summary>
            </Button>
            <ol className="absolute left-0 z-10 mt-2 w-80 max-w-[calc(100vw-2.5rem)] space-y-2 rounded-xl border border-line bg-surface p-4 leading-5 shadow-lg sm:left-auto sm:right-0 sm:max-w-[calc(100vw-4rem)]">
              {steps.map((step, index) => (
                <li key={step.title}>
                  <strong className="text-cloud">
                    {index + 1}. {step.title}.
                  </strong>{" "}
                  {step.body}
                </li>
              ))}
            </ol>
          </details>
        )}
      </header>
      {datasets.error && (
        <p role="alert" className="text-coral">
          {userFacingErrorMessage(datasets.error)}
        </p>
      )}
      {datasets.isLoading && (
        <p className="text-mist" role="status">
          Loading datasets…
        </p>
      )}
      {onboarding && (
        <section
          aria-labelledby="evaluations-onboarding-title"
          className={cn(panel, "@container")}
        >
          <div className="grid gap-6 @3xl:grid-cols-[minmax(0,1fr)_minmax(0,1.2fr)] @3xl:gap-10">
            <div>
              <h2
                id="evaluations-onboarding-title"
                className="text-cloud text-lg font-semibold"
              >
                Create your first dataset
              </h2>
              <p className="text-mist mt-2 text-sm leading-6">
                A dataset groups the cases you want a reviewer prompt to get
                right — for example one per language, repository or bug class.
              </p>
              <DatasetForm
                className="mt-5"
                submitLabel="Create dataset"
                pending={create.isPending}
                onDirtyChange={setDatasetFormDirty}
                onSubmit={(value) => create.mutate(value)}
              />
            </div>
            <ol className="grid gap-3">
              {steps.map((step, index) => (
                <li
                  key={step.title}
                  className="flex gap-3 rounded-xl border border-line bg-surface-subtle p-4"
                >
                  <span className="bg-lime/15 text-lime grid size-7 shrink-0 place-items-center rounded-full text-sm font-semibold">
                    {index + 1}
                  </span>
                  <span>
                    <span className="text-cloud block text-sm font-medium">
                      {step.title}
                    </span>
                    <span className="text-mist mt-1 block text-sm leading-6">
                      {step.body}
                    </span>
                  </span>
                </li>
              ))}
            </ol>
          </div>
        </section>
      )}
      {capture.error && !captureDismissed && (
        <div
          role="alert"
          className={cn(
            panel,
            "flex flex-wrap items-center justify-between gap-3 border-coral/30",
          )}
        >
          <div className="flex min-w-0 flex-1 basis-72 gap-3">
            <TriangleAlert
              className="text-coral mt-0.5 size-4 shrink-0"
              aria-hidden="true"
            />
            <div className="min-w-0">
              <p className="text-cloud font-medium">
                This finding can’t be captured
              </p>
              <p className="text-mist mt-1 text-sm">
                {capture.error.data?.zodError
                  ? "The finding link is incomplete or malformed"
                  : userFacingErrorMessage(capture.error)}
              </p>
            </div>
          </div>
          <div className="ml-auto flex flex-wrap gap-2">
            <Button
              variant="ghost"
              size="sm"
              onClick={() => setCaptureDismissed(true)}
            >
              Dismiss
            </Button>
            {selectedId && (
              <Button
                size="sm"
                onClick={() =>
                  guard(() => {
                    setCaptureDismissed(true);
                    openEditor(emptyCase);
                  })
                }
              >
                <Plus className="size-4" aria-hidden="true" />
                Add a case manually
              </Button>
            )}
          </div>
        </div>
      )}
      {capture.data && selectedId && !editor && !captureSaved && (
        <div
          className={cn(
            panel,
            "flex flex-wrap items-center justify-between gap-3 border-cyan/30",
          )}
        >
          <div>
            <p className="text-cloud font-medium">
              Ready to capture: {capture.data.title}
            </p>
            <p className="text-mist mt-1 text-sm">
              Review the frozen context and add a human label.
            </p>
          </div>
          <Button onClick={() => capture.data && openEditor(capture.data)}>
            Add finding to dataset
          </Button>
        </div>
      )}
      {selectedId && (
        <>
          <div className="space-y-3">
            <div className="flex min-w-0 flex-wrap items-center gap-2">
              <label className="min-w-0 basis-full sm:max-w-md sm:flex-1 sm:basis-56">
                <span className="sr-only">Dataset</span>
                <select
                  aria-label="Dataset"
                  className={field}
                  value={selectedId}
                  onChange={(e) => switchDataset(e.target.value)}
                >
                  {rows.map((row) => (
                    <option key={row.id} value={row.id}>
                      {row.name}
                    </option>
                  ))}
                </select>
              </label>
              <div className="grid w-full grid-cols-3 gap-2 sm:flex sm:w-auto">
                <Button
                  variant="secondary"
                  aria-label="New dataset"
                  aria-expanded={datasetForm === "create"}
                  className="h-11 px-3 sm:px-4"
                  onClick={() =>
                    setDatasetForm(datasetForm === "create" ? null : "create")
                  }
                >
                  <Plus className="size-4 shrink-0" aria-hidden="true" />
                  <span>
                    New<span className="hidden sm:inline"> dataset</span>
                  </span>
                </Button>
                <Button
                  variant="secondary"
                  aria-expanded={datasetForm === "rename"}
                  className="h-11 px-3 sm:px-4"
                  onClick={() =>
                    setDatasetForm(datasetForm === "rename" ? null : "rename")
                  }
                >
                  <Pencil className="size-4 shrink-0" aria-hidden="true" />
                  Rename
                </Button>
                <Button
                  variant="secondary"
                  className="h-11 px-3 sm:px-4"
                  onClick={() => setConfirmDelete(true)}
                >
                  <Trash2 className="size-4 shrink-0" aria-hidden="true" />
                  Delete
                </Button>
              </div>
            </div>
            {selected?.description && datasetForm !== "rename" && (
              <p className="text-mist max-w-3xl text-sm leading-6 [overflow-wrap:anywhere]">
                {selected.description}
              </p>
            )}
            {datasetForm && (
              <section
                aria-label={
                  datasetForm === "create" ? "New dataset" : "Rename dataset"
                }
                className={panel}
              >
                <DatasetForm
                  key={datasetForm}
                  submitLabel={
                    datasetForm === "create" ? "Create dataset" : "Save changes"
                  }
                  initial={datasetForm === "rename" ? selected : undefined}
                  withDescription={datasetForm === "rename"}
                  pending={create.isPending || rename.isPending}
                  onDirtyChange={setDatasetFormDirty}
                  onCancel={() => setDatasetForm(null)}
                  onSubmit={(value) =>
                    datasetForm === "create"
                      ? create.mutate(value)
                      : rename.mutate({ datasetId: selectedId, ...value })
                  }
                />
              </section>
            )}
            <div
              role="tablist"
              aria-label="Dataset views"
              className="flex border-b border-line"
            >
              {tabs.map(({ value, label }, index) => (
                <button
                  key={value}
                  ref={(element) => {
                    tabRefs.current[index] = element;
                  }}
                  type="button"
                  role="tab"
                  id={`evaluations-tab-${value}`}
                  aria-controls={`evaluations-panel-${value}`}
                  aria-selected={tab === value}
                  tabIndex={tab === value ? 0 : -1}
                  onClick={() => selectTab(value)}
                  onKeyDown={(event) => {
                    const next = nextTabIndex(event.key, index, tabs.length);
                    if (next === null) return;
                    event.preventDefault();
                    const target = tabs[next];
                    if (!target) return;
                    selectTab(target.value);
                    tabRefs.current[next]?.focus();
                  }}
                  className={cn(
                    "flex min-h-11 flex-1 items-center justify-center gap-2 border-b-2 px-4 text-sm font-medium transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-lime sm:flex-none",
                    tab === value
                      ? "border-lime text-cloud"
                      : "border-transparent text-mist hover:text-cloud",
                  )}
                >
                  {label}
                  <span className="rounded-md bg-surface-subtle px-1.5 py-0.5 text-xs text-fog">
                    {value === "cases" ? cases.length : runs.length}
                  </span>
                </button>
              ))}
            </div>
          </div>
          {detail.isLoading && (
            <p className="text-mist" role="status">
              Loading dataset…
            </p>
          )}
          {detail.error && (
            <p role="alert" className="text-coral">
              {userFacingErrorMessage(detail.error)}
            </p>
          )}
          {detail.data && (
            <>
              <div
                role="tabpanel"
                id="evaluations-panel-cases"
                aria-labelledby="evaluations-tab-cases"
                hidden={tab !== "cases"}
              >
                {editor && editor.datasetId === selectedId ? (
                  <CaseEditor
                    key={
                      editor.initial.id ??
                      editor.initial.sourceFindingId ??
                      "new"
                    }
                    datasetId={selectedId}
                    initial={editor.initial}
                    draft={editor.draft}
                    dirty={editorDirty}
                    onChange={(draft) => setEditor({ ...editor, draft })}
                    onClose={() => guard(() => changeEditor(null))}
                    onSaved={() => {
                      if (editor.initial.sourceFindingId) setCaptureSaved(true);
                      changeEditor(null);
                      void detail.refetch();
                    }}
                  />
                ) : (
                  <CaseList
                    datasetId={selectedId}
                    cases={cases}
                    filters={filters}
                    onFiltersChange={setFilters}
                    onAdd={() => openEditor(emptyCase)}
                    onOpen={async (row) => {
                      const intent = ++editorIntent.current;
                      try {
                        const example = await utils.evaluations.case.fetch({
                          datasetId: selectedId,
                          id: row.id,
                        });
                        if (intent === editorIntent.current)
                          openEditor(example);
                      } catch (error) {
                        if (intent !== editorIntent.current) return;
                        toast.error(
                          userFacingErrorMessage(error, "Could not load case"),
                        );
                      }
                    }}
                    onRemoved={() => void detail.refetch()}
                  />
                )}
              </div>
              {experimentOpened && (
                <div
                  role="tabpanel"
                  id="evaluations-panel-experiment"
                  aria-labelledby="evaluations-tab-experiment"
                  hidden={tab !== "experiment"}
                >
                  <Experiment
                    datasetId={selectedId}
                    cases={cases}
                    runs={runs}
                    runId={runId}
                    onRunChange={(id) => {
                      setRunId(id);
                      setBaselineId("");
                    }}
                    baselineId={baselineId}
                    onBaselineChange={setBaselineId}
                    onStarted={() => void detail.refetch()}
                  />
                </div>
              )}
            </>
          )}
        </>
      )}
      {discard && (
        <ConfirmationDialog
          title="Discard unsaved changes?"
          description={
            discard.caseEdits ? (
              <>
                Your edits to “
                {editor?.draft.title || editor?.initial.title || "this case"}”
                {discard.datasetEdits &&
                  " and to the dataset name and description"}{" "}
                have not been saved.
              </>
            ) : (
              "Your edits to the dataset name and description have not been saved."
            )
          }
          confirmLabel="Discard changes"
          confirmVariant="danger"
          icon={
            <TriangleAlert className="text-coral size-5" aria-hidden="true" />
          }
          onCancel={() => setDiscard(null)}
          onConfirm={() => {
            const { action } = discard;
            setDiscard(null);
            changeEditor(null);
            action();
          }}
        />
      )}
      {confirmDelete && selected && (
        <ConfirmationDialog
          title={`Delete “${selected.name}”?`}
          description={
            runningRun ? (
              "An experiment on this dataset is still running. Cancel it before deleting the dataset."
            ) : (
              <>
                This permanently deletes {plural(cases.length, "case")},{" "}
                {plural(runs.length, "experiment run")} and their results. It
                cannot be undone.
              </>
            )
          }
          confirmLabel="Delete dataset"
          confirmVariant="danger"
          confirmDisabled={runningRun || !detail.data}
          icon={<Trash2 className="text-coral size-5" aria-hidden="true" />}
          pending={deleteDataset.isPending}
          pendingLabel="Deleting…"
          onCancel={() => setConfirmDelete(false)}
          onConfirm={() => deleteDataset.mutate({ datasetId: selectedId })}
        />
      )}
    </PageContainer>
  );
}

/** Collects a dataset name (and description when renaming). */
function DatasetForm({
  initial,
  withDescription = false,
  submitLabel,
  pending,
  className,
  onSubmit,
  onCancel,
  onDirtyChange,
}: {
  initial?: { name: string; description: string };
  withDescription?: boolean;
  submitLabel: string;
  pending: boolean;
  className?: string;
  onSubmit: (value: { name: string; description: string }) => void;
  onCancel?: () => void;
  onDirtyChange: (dirty: boolean) => void;
}) {
  const [name, setName] = useState(initial?.name ?? "");
  const [description, setDescription] = useState(initial?.description ?? "");
  const dirty =
    name !== (initial?.name ?? "") ||
    description !== (initial?.description ?? "");
  useEffect(() => onDirtyChange(dirty), [dirty, onDirtyChange]);
  useEffect(() => () => onDirtyChange(false), [onDirtyChange]);
  return (
    <form
      className={cn("grid gap-3", className)}
      onSubmit={(e) => {
        e.preventDefault();
        onSubmit({ name: name.trim(), description });
      }}
      onKeyDown={(e) => {
        if (e.key === "Escape" && onCancel) {
          e.preventDefault();
          onCancel();
        }
      }}
    >
      <div
        className={cn(
          "grid gap-3",
          withDescription && "md:grid-cols-[minmax(0,1fr)_minmax(0,2fr)]",
        )}
      >
        <label className="text-mist min-w-0 text-sm">
          Dataset name
          <input
            // biome-ignore lint/a11y/noAutofocus: the form opens on request
            autoFocus={Boolean(onCancel)}
            className={cn(field, "mt-2")}
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="e.g. TypeScript correctness"
            required
            maxLength={120}
          />
        </label>
        {withDescription && (
          <label className="text-mist min-w-0 text-sm">
            Description
            <input
              className={cn(field, "mt-2")}
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              placeholder="What these cases cover"
              maxLength={2000}
            />
          </label>
        )}
      </div>
      <div className="flex flex-wrap justify-end gap-2">
        {onCancel && (
          <Button variant="ghost" type="button" onClick={onCancel}>
            Cancel
          </Button>
        )}
        <Button loading={pending} disabled={!name.trim()} type="submit">
          {submitLabel}
        </Button>
      </div>
    </form>
  );
}
