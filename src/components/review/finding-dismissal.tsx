"use client";

import { Ban, Undo2 } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";
import { toast } from "sonner";
import { Button } from "~/components/ui/button";
import {
  DISMISSAL_NOTE_LENGTH,
  FINDING_DISMISSALS,
  type FindingDismissal,
  findingDismissals,
} from "~/lib/finding-dismissal";
import { userFacingErrorMessage } from "~/lib/user-facing-error";
import { api, type RouterOutputs } from "~/trpc/react";

type DeepReviewRun = NonNullable<RouterOutputs["review"]["deepReviewFindings"]>;

/** Dismisses findings of the open pull request and takes dismissals back. */
export function useFindingDismissal(onDismissed: (findingId: string) => void) {
  const utils = api.useUtils();
  /** Rereads the findings, and the counts other pages take from them. */
  const refresh = () =>
    Promise.all([
      utils.review.deepReviewFindings.invalidate(),
      utils.review.dashboard.invalidate(),
    ]);
  const dismiss = api.finding.dismiss.useMutation({
    onSuccess: async (_result, { findingId }) => {
      onDismissed(findingId);
      await refresh();
    },
    onError: (error) => toast.error(userFacingErrorMessage(error)),
  });
  const restore = api.finding.restore.useMutation({
    onSuccess: refresh,
    onError: (error) => toast.error(userFacingErrorMessage(error)),
  });
  return { dismiss, restore };
}

/** Asks why a finding is dismissed; choosing a reason dismisses it. */
export function FindingDismissalForm({
  onCancel,
  onDismiss,
  pending,
}: {
  onCancel: () => void;
  onDismiss: (dismissal: FindingDismissal, note: string) => void;
  pending: boolean;
}) {
  const id = useId();
  const [note, setNote] = useState("");
  const field = useRef<HTMLTextAreaElement>(null);
  useEffect(() => field.current?.focus(), []);
  return (
    <fieldset
      disabled={pending}
      // The card closes on Escape; from here it only closes the question.
      onKeyDown={(event) => {
        if (event.key !== "Escape") return;
        event.preventDefault();
        event.stopPropagation();
        onCancel();
      }}
      className="bg-surface/70 mt-3 rounded-lg border border-line p-3"
    >
      <legend className="sr-only">Dismiss this finding</legend>
      <label htmlFor={id} className="text-mist block text-xs leading-5">
        What should later reviews of this repository know?{" "}
        <span className="text-fog">Optional</span>
      </label>
      <textarea
        ref={field}
        id={id}
        rows={2}
        value={note}
        maxLength={DISMISSAL_NOTE_LENGTH}
        placeholder="The gateway already checks this."
        onChange={(event) => setNote(event.target.value)}
        className="bg-surface text-cloud placeholder:text-fog focus:border-lime/50 focus-visible:ring-2 focus-visible:ring-lime/40 mt-1.5 block w-full resize-y rounded-lg border border-line px-2.5 py-2 text-xs leading-5 outline-none"
      />
      <div className="mt-2 flex flex-wrap items-center gap-1.5">
        <span className="text-mist mr-0.5 text-xs">Dismiss as</span>
        {FINDING_DISMISSALS.map((dismissal) => (
          <Button
            key={dismissal}
            size="sm"
            variant="secondary"
            className="h-7 px-2 text-[10px]"
            title={findingDismissals[dismissal].description}
            onClick={() => onDismiss(dismissal, note)}
          >
            {findingDismissals[dismissal].label}
          </Button>
        ))}
      </div>
    </fieldset>
  );
}

/** Lists the findings the reviewer dismissed, each with a way back. */
export function DismissedDeepReviewFindings({
  findings,
  onRestore,
  restoring,
}: {
  findings: DeepReviewRun["dismissedFindings"];
  onRestore: (findingId: string) => void;
  restoring: boolean;
}) {
  if (findings.length === 0) return null;
  return (
    <div className="mt-3">
      <p className="text-mist flex items-center gap-1.5 px-1.5 text-[10px] leading-4">
        <Ban className="text-fog size-3" aria-hidden="true" />
        <span className="min-w-0 flex-1">Dismissed</span>
        <span className="text-fog tabular-nums">{findings.length}</span>
      </p>
      <ul className="mt-1 grid grid-cols-1 gap-1">
        {findings.map((finding) => {
          const title = finding.title || "Could not be decrypted";
          return (
            <li
              key={finding.id}
              className="flex min-w-0 items-start gap-1 px-1.5 pl-6"
            >
              <span className="min-w-0 flex-1">
                <span className="text-mist block text-[11px] leading-4 break-words">
                  {title}
                </span>
                <span
                  title={finding.path ?? undefined}
                  className="text-fog block truncate text-[9px] leading-4"
                >
                  {finding.dismissal &&
                    findingDismissals[finding.dismissal].label}
                  {finding.path && (
                    <span className="font-mono"> · {finding.path}</span>
                  )}
                </span>
              </span>
              <Button
                size="icon"
                variant="ghost"
                className="size-7 shrink-0"
                aria-label={`Restore ${title}`}
                title="Restore"
                disabled={restoring}
                onClick={() => onRestore(finding.id)}
              >
                <Undo2 className="size-3" />
              </Button>
            </li>
          );
        })}
      </ul>
    </div>
  );
}
