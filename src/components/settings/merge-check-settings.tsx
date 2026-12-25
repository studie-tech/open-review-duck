"use client";

import { CircleAlert } from "lucide-react";
import { useId } from "react";
import { toast } from "sonner";
import { Switch } from "~/components/ui/switch";
import {
  hasMergeCheck,
  MERGE_CHECK_SEVERITIES,
  type MergeCheckConditions,
} from "~/lib/merge-check";
import { userFacingErrorMessage } from "~/lib/user-facing-error";
import { api } from "~/trpc/react";
import type { ImportedRepository } from "./provider-common";

const severityLabels = {
  critical: "Critical",
  high: "Critical or high",
} as const;

/** Where each provider lets a team insist on a status before merging. */
const requirement = {
  github:
    "To block merging, add ReviewDuck to the required status checks of the branch on GitHub.",
  gitlab:
    "To block merging, turn on “Pipelines must succeed” in the project's merge request settings on GitLab.",
  azure_devops:
    "To block merging, add a status check policy for reviewduck/ReviewDuck to the branch in Azure DevOps.",
  bitbucket:
    "To block merging, require successful builds in the branch restrictions of the repository on Bitbucket.",
} as const;

/** Sets the conditions of the status reported on a repository's pull requests. */
export function MergeCheckSettings({
  repository,
}: {
  repository: Pick<ImportedRepository, "id" | "provider" | "reviewIntakeMode">;
}) {
  const severityId = useId();
  const utils = api.useUtils();
  const input = { repositoryId: repository.id };
  const settings = api.mergeCheck.settings.useQuery(input);
  const save = api.mergeCheck.save.useMutation({
    onMutate: ({ repositoryId: _repositoryId, ...changed }) =>
      utils.mergeCheck.settings.setData(input, { ...changed, lastError: null }),
    onError: (error) =>
      toast.error("Could not change the merge check", {
        description: userFacingErrorMessage(error),
      }),
    onSettled: () => utils.mergeCheck.settings.invalidate(input),
  });
  const conditions: MergeCheckConditions = settings.data ?? {
    severity: null,
    checks: false,
    signOffs: false,
  };
  const enabled = hasMergeCheck(conditions);
  const pending = settings.data === undefined || save.isPending;
  /** Saves the conditions with one of them changed. */
  const change = (changed: Partial<MergeCheckConditions>) =>
    save.mutate({
      ...input,
      severity: conditions.severity,
      checks: conditions.checks,
      signOffs: conditions.signOffs,
      ...changed,
    });

  return (
    <section className="bg-surface/70 rounded-2xl border border-line p-5">
      <h3 className="text-sm font-medium">Merge check</h3>
      <p className="text-mist mt-1 text-xs leading-5">
        Reports a ReviewDuck status on each pull request, which passes once
        these conditions are met.
      </p>
      <div className="bg-surface-subtle mt-4 divide-y divide-line rounded-xl border border-line">
        <div className="flex min-h-14 items-center justify-between gap-3 px-4 py-2">
          <label htmlFor={severityId} className="min-w-0 text-xs font-medium">
            No open AI finding
          </label>
          <select
            id={severityId}
            value={conditions.severity ?? "off"}
            disabled={pending}
            onChange={({ target }) =>
              change({
                severity:
                  MERGE_CHECK_SEVERITIES.find(
                    (severity) => severity === target.value,
                  ) ?? null,
              })
            }
            className="bg-surface focus-visible:ring-lime/40 h-9 min-w-0 rounded-lg border border-line px-2.5 text-xs outline-none focus-visible:ring-2 disabled:opacity-45"
          >
            <option value="off">Not required</option>
            {MERGE_CHECK_SEVERITIES.map((severity) => (
              <option key={severity} value={severity}>
                {severityLabels[severity]}
              </option>
            ))}
          </select>
        </div>
        {(
          [
            ["checks", "Every check passes"],
            ["signOffs", "Every unit signed off"],
          ] as const
        ).map(([condition, label]) => (
          <div
            key={condition}
            className="flex min-h-14 items-center justify-between gap-3 px-4 py-2"
          >
            <span className="min-w-0 text-xs font-medium">{label}</span>
            <Switch
              label={label}
              checked={conditions[condition]}
              disabled={pending}
              onCheckedChange={(required) => change({ [condition]: required })}
            />
          </div>
        ))}
      </div>
      {enabled && (
        <p className="text-mist mt-3 text-xs leading-5">
          {requirement[repository.provider]}
          {repository.reviewIntakeMode !== "all" &&
            " Only pull requests prepared in ReviewDuck get the status, so take in every open one before you require it."}
        </p>
      )}
      {settings.data?.lastError && (
        <div
          role="alert"
          className="border-coral/25 bg-coral/[.055] mt-4 flex gap-3 rounded-xl border px-4 py-3"
        >
          <CircleAlert className="text-coral mt-0.5 size-4 shrink-0" />
          <div>
            <p className="text-xs font-medium">The status is not reported</p>
            <p className="text-mist mt-1 text-[11px] leading-5">
              {settings.data.lastError}
            </p>
          </div>
        </div>
      )}
    </section>
  );
}
