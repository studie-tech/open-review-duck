"use client";

import { useId } from "react";
import { toast } from "sonner";
import {
  FINDING_THRESHOLDS,
  type FindingThreshold,
} from "~/lib/finding-severity";
import { userFacingErrorMessage } from "~/lib/user-facing-error";
import { api } from "~/trpc/react";

const LABELS: Record<FindingThreshold, string> = {
  low: "Every finding",
  medium: "Medium and above",
  high: "High and above",
};

/** Chooses how severe a finding has to be for AI reviews to report it. */
export function FindingThresholdSetting({
  repositoryId,
}: {
  repositoryId: string;
}) {
  const id = useId();
  const utils = api.useUtils();
  const input = { repositoryId };
  const threshold = api.finding.threshold.useQuery(input);
  const save = api.finding.setThreshold.useMutation({
    onMutate: (saved) => {
      const previous = utils.finding.threshold.getData(input);
      utils.finding.threshold.setData(input, saved.threshold);
      return { previous };
    },
    onError: (error, _saved, context) => {
      utils.finding.threshold.setData(input, context?.previous);
      toast.error("Could not change what is reported", {
        description: userFacingErrorMessage(error),
      });
    },
    onSettled: () => utils.finding.threshold.invalidate(input),
  });

  return (
    <section className="bg-surface/70 flex flex-wrap items-center justify-between gap-x-4 gap-y-3 rounded-2xl border border-line p-5">
      <div className="min-w-0 flex-1 basis-64">
        <h3 className="text-sm font-medium">
          <label htmlFor={id}>Findings to report</label>
        </h3>
        <p className="text-mist mt-1 text-xs leading-5">
          AI reviews leave out anything milder. This applies from the next
          review on.
        </p>
      </div>
      <select
        id={id}
        value={threshold.data ?? "low"}
        disabled={threshold.data === undefined || save.isPending}
        onChange={({ target }) => {
          const chosen = FINDING_THRESHOLDS.find(
            (option) => option === target.value,
          );
          if (chosen) save.mutate({ ...input, threshold: chosen });
        }}
        className="bg-surface focus-visible:ring-lime/40 h-9 rounded-lg border border-line px-2.5 text-xs outline-none focus-visible:ring-2 disabled:opacity-45"
      >
        {FINDING_THRESHOLDS.map((option) => (
          <option key={option} value={option}>
            {LABELS[option]}
          </option>
        ))}
      </select>
    </section>
  );
}
