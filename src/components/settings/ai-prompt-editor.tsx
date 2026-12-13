"use client";

import { Loader2, RotateCcw } from "lucide-react";
import { type KeyboardEvent, useEffect, useId, useMemo, useState } from "react";
import { toast } from "sonner";
import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import { ConfirmationDialog } from "~/components/ui/confirmation-dialog";
import {
  AI_PROMPT_FLOWS,
  type AiPromptFlow,
  type AiPromptFlowId,
  type AiPromptFlowNode,
} from "~/config/ai-prompt-flows";
import { userFacingErrorMessage } from "~/lib/user-facing-error";
import { cn } from "~/lib/utils";
import { api, type RouterOutputs } from "~/trpc/react";
import { MAX_AI_PROMPT_LENGTH } from "~/validators/ai-fields";

type PromptRecord = RouterOutputs["ai"]["prompts"][number];

/**
 * Lets an administrator edit the seeded model prompts for this deployment.
 * `onDirtyChange` reports whether any prompt has unsaved edits.
 */
export function AiPromptEditor({
  onDirtyChange,
}: {
  onDirtyChange?: (dirty: boolean) => void;
} = {}) {
  const utils = api.useUtils();
  const tabsId = useId();
  const prompts = api.ai.prompts.useQuery();
  const [flowId, setFlowId] = useState<AiPromptFlowId>("explanations");
  const [nodeId, setNodeId] = useState(AI_PROMPT_FLOWS[0]?.nodes[0]?.id ?? "");
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [confirmingRestore, setConfirmingRestore] = useState(false);

  const byKey = useMemo(() => {
    const map = new Map<string, PromptRecord>();
    for (const prompt of prompts.data ?? []) map.set(prompt.key, prompt);
    return map;
  }, [prompts.data]);

  const flow =
    AI_PROMPT_FLOWS.find((entry) => entry.id === flowId) ?? AI_PROMPT_FLOWS[0];
  const node =
    flow?.nodes.find((entry) => entry.id === nodeId) ?? flow?.nodes[0];
  const availableParts = (node?.parts ?? []).filter((part) =>
    byKey.has(part.key),
  );
  const selected =
    byKey.get(selectedKey ?? "") ??
    byKey.get(availableParts[0]?.key ?? "") ??
    null;

  useEffect(() => {
    if (!node) return;
    const keys = node.parts
      .map((part) => part.key)
      .filter((key) => byKey.has(key));
    if (keys.length === 0) return;
    if (!selectedKey || !keys.some((key) => key === selectedKey)) {
      setSelectedKey(keys[0] ?? null);
    }
  }, [byKey, node, selectedKey]);

  useEffect(() => {
    if (!selected) return;
    setDrafts((current) =>
      selected.key in current
        ? current
        : { ...current, [selected.key]: selected.body },
    );
  }, [selected]);

  const save = api.ai.savePrompt.useMutation({
    onSuccess: async (result, input) => {
      await utils.ai.prompts.invalidate();
      // The server stores a normalized body; mirror it so the draft is clean.
      setDrafts((current) => ({ ...current, [input.key]: result.body }));
      toast.success("Prompt saved");
    },
    onError: (error) => toast.error(userFacingErrorMessage(error)),
  });
  const restore = api.ai.restorePrompt.useMutation({
    onSuccess: async (_result, input) => {
      await utils.ai.prompts.invalidate();
      const record = byKey.get(input.key);
      if (record) {
        setDrafts((current) => ({
          ...current,
          [input.key]: record.defaultBody,
        }));
      }
      setConfirmingRestore(false);
      toast.success("Prompt restored to the shipped default");
    },
    onError: (error) => {
      setConfirmingRestore(false);
      toast.error(userFacingErrorMessage(error));
    },
  });

  const draft = selected ? (drafts[selected.key] ?? selected.body) : "";
  const dirty = Boolean(selected && draft !== selected.body);
  const draftLength = draft.trim().length;
  const tooLong = draftLength > MAX_AI_PROMPT_LENGTH;
  const busy = save.isPending || restore.isPending;
  const selectedPart = availableParts.find(
    (part) => part.key === selected?.key,
  );
  const anyDirty = Object.entries(drafts).some(([key, body]) => {
    const record = byKey.get(key);
    return Boolean(record && body !== record.body);
  });
  const showSidebar =
    availableParts.length > 1 || Boolean(selected?.placeholders.length);

  useEffect(() => {
    onDirtyChange?.(anyDirty);
  }, [anyDirty, onDirtyChange]);
  useEffect(() => () => onDirtyChange?.(false), [onDirtyChange]);

  /** Switches pipelines and opens the first step's first prompt. */
  const selectFlow = (entry: AiPromptFlow) => {
    setFlowId(entry.id);
    setNodeId(entry.nodes[0]?.id ?? "");
    setSelectedKey(entry.nodes[0]?.parts[0]?.key ?? null);
  };

  /** Moves between pipeline tabs with the arrow, Home, and End keys. */
  const handleTabKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
    const index = AI_PROMPT_FLOWS.findIndex((entry) => entry.id === flow?.id);
    const last = AI_PROMPT_FLOWS.length - 1;
    const nextIndex =
      event.key === "ArrowRight"
        ? index === last
          ? 0
          : index + 1
        : event.key === "ArrowLeft"
          ? index === 0
            ? last
            : index - 1
          : event.key === "Home"
            ? 0
            : event.key === "End"
              ? last
              : null;
    const next = nextIndex === null ? undefined : AI_PROMPT_FLOWS[nextIndex];
    if (!next) return;
    event.preventDefault();
    selectFlow(next);
    document.getElementById(`${tabsId}-tab-${next.id}`)?.focus();
  };

  return (
    <section
      aria-labelledby="ai-prompts-heading"
      className="bg-surface/70 @container mt-4 overflow-hidden rounded-2xl border border-line"
    >
      <div className="border-b border-line px-5 py-5 sm:px-6">
        <h2 id="ai-prompts-heading" className="text-base font-medium">
          Model prompts
        </h2>
        <p className="text-mist mt-1 max-w-3xl text-xs leading-5">
          Click a pipeline, then a step, to edit the instructions ReviewDuck
          sends to the model. Placeholders like {"{{pull_request}}"} are filled
          with escaped repository data. On this deployment, edits apply to every
          review.
        </p>
      </div>
      {prompts.isPending ? (
        <div className="text-mist flex min-h-48 items-center justify-center gap-2 text-sm">
          <Loader2 className="size-4 animate-spin" />
          Loading prompts…
        </div>
      ) : prompts.error ? (
        <p className="px-5 py-5 text-sm text-red-700 sm:px-6 dark:text-red-300">
          {userFacingErrorMessage(prompts.error)}
        </p>
      ) : flow && node ? (
        <>
          <div className="px-5 pt-4 sm:px-6">
            <div
              role="tablist"
              aria-label="Prompt pipelines"
              className="flex flex-wrap gap-2"
            >
              {AI_PROMPT_FLOWS.map((entry) => {
                const active = entry.id === flow.id;
                return (
                  <button
                    key={entry.id}
                    id={`${tabsId}-tab-${entry.id}`}
                    type="button"
                    role="tab"
                    aria-selected={active}
                    aria-controls={`${tabsId}-panel`}
                    tabIndex={active ? 0 : -1}
                    onClick={() => selectFlow(entry)}
                    onKeyDown={handleTabKeyDown}
                    className={cn(
                      "min-h-11 rounded-xl border px-3 py-2 text-sm transition",
                      active
                        ? "border-violet/40 bg-violet/10 text-cloud"
                        : "border-line text-mist hover:border-line-strong hover:bg-surface-hover",
                    )}
                  >
                    {entry.title}
                  </button>
                );
              })}
            </div>
          </div>
          <div
            id={`${tabsId}-panel`}
            role="tabpanel"
            aria-labelledby={`${tabsId}-tab-${flow.id}`}
          >
            <div className="border-b border-line px-5 pt-3 pb-4 sm:px-6">
              <p className="text-mist max-w-3xl text-xs leading-5">
                {flow.description}
              </p>
              <PromptFlowGraph
                flow={flow}
                nodeId={node.id}
                modifiedKeys={modifiedKeys(byKey, drafts)}
                onSelect={(next) => {
                  setNodeId(next.id);
                  setSelectedKey(next.parts[0]?.key ?? null);
                }}
              />
            </div>
            <div
              className={cn(
                "grid",
                showSidebar &&
                  "@4xl:grid-cols-[minmax(16rem,20rem)_minmax(0,1fr)]",
              )}
            >
              {showSidebar && (
                <aside
                  aria-label={`${node.title} prompts`}
                  className="border-b border-line @4xl:border-r @4xl:border-b-0"
                >
                  <div className="px-5 pt-4 pb-2 sm:px-6">
                    <p className="text-cloud text-sm font-medium">
                      {node.title}
                    </p>
                    <p className="text-mist mt-1 text-xs leading-5">
                      {node.summary}
                    </p>
                  </div>
                  {availableParts.length > 1 && (
                    <ul className="pb-3">
                      {availableParts.map((part) => {
                        const record = byKey.get(part.key);
                        const partDraft = drafts[part.key] ?? record?.body;
                        const edited =
                          Boolean(record?.modified) ||
                          Boolean(record && partDraft !== record.body);
                        return (
                          <li key={part.key}>
                            <button
                              type="button"
                              aria-current={
                                part.key === selected?.key ? "true" : undefined
                              }
                              onClick={() => setSelectedKey(part.key)}
                              className={cn(
                                "hover:bg-surface-hover flex w-full flex-col items-start gap-1 px-5 py-2.5 text-left sm:px-6",
                                part.key === selected?.key
                                  ? "bg-surface-subtle text-cloud"
                                  : "text-mist",
                              )}
                            >
                              <span className="flex w-full items-center justify-between gap-2 text-sm">
                                <span>{part.label}</span>
                                {edited && (
                                  <Badge className="border-violet/25 bg-violet/10 text-violet shrink-0">
                                    Edited
                                  </Badge>
                                )}
                              </span>
                              <span className="text-fog text-[11px] leading-4">
                                {part.note}
                              </span>
                            </button>
                          </li>
                        );
                      })}
                    </ul>
                  )}
                  {selected && selected.placeholders.length > 0 && (
                    <div className="border-t border-line px-5 py-4 sm:px-6">
                      <p className="text-fog text-[11px] font-medium tracking-wide uppercase">
                        Placeholders
                      </p>
                      <dl className="mt-2 grid gap-2 text-xs">
                        {selected.placeholders.map((placeholder) => (
                          <div key={placeholder.name} className="min-w-0">
                            <dt className="text-cloud font-mono [overflow-wrap:anywhere]">
                              {`{{${placeholder.name}}}`}
                            </dt>
                            <dd className="text-mist mt-0.5">
                              {placeholder.description}
                            </dd>
                          </div>
                        ))}
                      </dl>
                    </div>
                  )}
                </aside>
              )}
              {selected && (
                <div className="flex min-w-0 flex-col">
                  <div className="border-b border-line px-5 py-4 sm:px-6">
                    <div className="flex flex-wrap items-start justify-between gap-3">
                      <div className="min-w-0 flex-1 basis-64">
                        <h3 className="text-cloud text-sm font-medium">
                          {selected.title}
                        </h3>
                        <p className="text-mist mt-1 text-xs leading-5">
                          {selected.description}
                        </p>
                        {(showSidebar ? selectedPart?.note : node.summary) && (
                          <p className="text-fog mt-2 text-[11px] leading-4">
                            {showSidebar ? selectedPart?.note : node.summary}
                          </p>
                        )}
                      </div>
                      {selected.modified && (
                        <Badge className="border-violet/25 bg-violet/10 text-violet shrink-0">
                          Different from default
                        </Badge>
                      )}
                    </div>
                  </div>
                  <textarea
                    value={draft}
                    spellCheck={false}
                    onChange={(event) => {
                      const value = event.target.value;
                      setDrafts((current) => ({
                        ...current,
                        [selected.key]: value,
                      }));
                    }}
                    aria-label={selected.title}
                    aria-describedby="ai-prompt-length"
                    aria-invalid={tooLong || undefined}
                    className="bg-surface text-cloud focus:border-violet/40 min-h-[22rem] w-full flex-1 resize-y border-0 border-b border-line px-5 py-4 font-mono text-xs leading-5 outline-none sm:px-6"
                  />
                  <div className="flex flex-col gap-3 px-5 py-4 sm:px-6 @xl:flex-row @xl:items-center">
                    <div className="grid gap-0.5 text-xs @xl:mr-auto">
                      <p className="text-mist">
                        {dirty
                          ? "Unsaved changes"
                          : selected.modified
                            ? "Saved. Differs from the shipped default."
                            : "Matches the shipped default."}
                      </p>
                      <span aria-live="polite" className="sr-only">
                        {tooLong
                          ? `The prompt is over the ${MAX_AI_PROMPT_LENGTH.toLocaleString("en-US")} character limit.`
                          : ""}
                      </span>
                      <p
                        id="ai-prompt-length"
                        className={cn(
                          "tabular-nums",
                          tooLong
                            ? "text-red-700 dark:text-red-300"
                            : "text-fog",
                        )}
                      >
                        {tooLong
                          ? `${(draftLength - MAX_AI_PROMPT_LENGTH).toLocaleString("en-US")} characters over the ${MAX_AI_PROMPT_LENGTH.toLocaleString("en-US")} limit`
                          : `${draftLength.toLocaleString("en-US")} / ${MAX_AI_PROMPT_LENGTH.toLocaleString("en-US")} characters`}
                      </p>
                    </div>
                    <div className="grid gap-2 @md:flex @md:flex-wrap @md:justify-end">
                      {dirty && (
                        <Button
                          variant="ghost"
                          disabled={busy}
                          onClick={() =>
                            setDrafts((current) => ({
                              ...current,
                              [selected.key]: selected.body,
                            }))
                          }
                        >
                          Discard changes
                        </Button>
                      )}
                      <Button
                        variant="secondary"
                        disabled={!selected.modified || busy}
                        onClick={() => setConfirmingRestore(true)}
                      >
                        <RotateCcw className="size-4" />
                        Restore default
                      </Button>
                      <Button
                        variant={dirty ? "primary" : "secondary"}
                        disabled={
                          !dirty || draftLength === 0 || tooLong || busy
                        }
                        onClick={() =>
                          save.mutate({ key: selected.key, body: draft })
                        }
                      >
                        {save.isPending && (
                          <Loader2 className="size-4 animate-spin" />
                        )}
                        Save prompt
                      </Button>
                    </div>
                  </div>
                  {confirmingRestore && (
                    <ConfirmationDialog
                      title="Restore the shipped default?"
                      description={`Your custom “${selected.title}” prompt${
                        dirty ? ", including unsaved edits," : ""
                      } will be replaced by the default. This cannot be undone.`}
                      icon={<RotateCcw className="text-coral size-5" />}
                      confirmLabel="Restore default"
                      confirmVariant="danger"
                      pending={restore.isPending}
                      pendingLabel={
                        <>
                          <Loader2 className="size-4 animate-spin" />
                          Restoring…
                        </>
                      }
                      onCancel={() => setConfirmingRestore(false)}
                      onConfirm={() => restore.mutate({ key: selected.key })}
                    />
                  )}
                </div>
              )}
            </div>
          </div>
        </>
      ) : null}
    </section>
  );
}

/**
 * Renders the ordered, clickable steps of one prompt pipeline. Steps sit in
 * one row joined by arrows when the card is wide enough, and in a numbered
 * grid otherwise, so an arrow never starts a wrapped line.
 */
function PromptFlowGraph({
  flow,
  nodeId,
  modifiedKeys,
  onSelect,
}: {
  flow: AiPromptFlow;
  nodeId: string;
  modifiedKeys: ReadonlySet<string>;
  onSelect: (node: AiPromptFlowNode) => void;
}) {
  return (
    <ol className="mt-4 grid grid-cols-2 gap-2 @2xl:flex @2xl:items-stretch">
      {flow.nodes.map((entry, index) => {
        const selected = entry.id === nodeId;
        const edited = entry.keys.some((key) => modifiedKeys.has(key));
        const name = entry.optional
          ? `Optional: ${entry.title}`
          : `Step ${index + 1}: ${entry.title}`;
        return (
          <li
            key={entry.id}
            className="flex min-w-0 items-center gap-2 @2xl:flex-1"
          >
            {index > 0 && (
              <span
                aria-hidden="true"
                className="text-fog hidden text-sm @2xl:inline"
              >
                →
              </span>
            )}
            <button
              type="button"
              aria-label={edited ? `${name}, edited` : name}
              aria-current={selected ? "step" : undefined}
              onClick={() => onSelect(entry)}
              className={cn(
                "h-full min-h-11 w-full min-w-0 rounded-xl border px-3 py-2 text-left transition",
                selected
                  ? "border-violet/40 bg-violet/10"
                  : "border-line hover:border-line-strong hover:bg-surface-hover",
              )}
            >
              <span className="text-fog flex items-center gap-2 text-[10px] font-medium tracking-wide uppercase">
                {entry.optional ? "Optional" : `Step ${index + 1}`}
                {edited && <span className="bg-violet size-1.5 rounded-full" />}
              </span>
              <span
                className={cn(
                  "mt-0.5 block text-sm",
                  selected ? "text-cloud" : "text-mist",
                )}
              >
                {entry.title}
              </span>
            </button>
          </li>
        );
      })}
    </ol>
  );
}

/** Keys whose stored body or unsaved draft differs from the shipped default. */
function modifiedKeys(
  byKey: Map<string, PromptRecord>,
  drafts: Record<string, string>,
) {
  const keys = new Set<string>();
  for (const [key, record] of byKey) {
    const draft = drafts[key] ?? record.body;
    if (record.modified || draft !== record.defaultBody) keys.add(key);
  }
  return keys;
}
