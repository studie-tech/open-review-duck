"use client";

import { Download, Loader2 } from "lucide-react";
import { type FormEvent, useId, useState } from "react";
import { toast } from "sonner";
import { Button } from "~/components/ui/button";
import { api } from "~/trpc/react";
import type { ImportedRepository } from "./provider-common";

/** The longest retention this deployment allows for source snapshots. */
export interface RetentionLimits {
  days: number;
  snapshots: number;
}

const numberInputClassName =
  "bg-surface text-cloud h-10 w-24 rounded-xl border border-line px-3 text-sm tabular-nums outline-none transition focus:border-lime/50 focus-visible:ring-2 focus-visible:ring-lime/40 aria-[invalid=true]:border-coral/60";

/** Names the file a repository export is saved as. */
export function repositoryExportFileName(
  repository: Pick<ImportedRepository, "owner" | "name">,
  now = new Date(),
) {
  const slug = `${repository.owner}-${repository.name}`
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return `reviewduck-${slug}-${now.toISOString().slice(0, 10)}.json`;
}

/** Saves a JSON document through a temporary download link. */
function downloadJson(fileName: string, data: unknown) {
  const url = URL.createObjectURL(
    new Blob([JSON.stringify(data, null, 2)], { type: "application/json" }),
  );
  const link = document.createElement("a");
  link.href = url;
  link.download = fileName;
  document.body.append(link);
  link.click();
  link.remove();
  URL.revokeObjectURL(url);
}

/** Returns a whole number within bounds, or undefined for anything else. */
function boundedWholeNumber(value: string, maximum: number) {
  if (!/^\d+$/.test(value.trim())) return undefined;
  const number = Number(value);
  return number >= 1 && number <= maximum ? number : undefined;
}

/** Exports one repository's review records as a JSON file. */
export function useRepositoryExport(
  repository: Pick<ImportedRepository, "id" | "owner" | "name">,
) {
  const utils = api.useUtils();
  const [pending, setPending] = useState(false);
  /** Fetches the export and hands it to the browser as a download. */
  async function exportData() {
    if (pending) return;
    setPending(true);
    try {
      const data = await utils.provider.exportRepositoryData.fetch(
        { repositoryId: repository.id },
        { staleTime: 0 },
      );
      downloadJson(repositoryExportFileName(repository), data);
      toast.success("Review data exported");
    } catch (cause) {
      toast.error("Could not export review data", {
        description: cause instanceof Error ? cause.message : undefined,
      });
    } finally {
      setPending(false);
    }
  }
  return { exportData, pending };
}

/** Shows how long source snapshots are kept and exports review records. */
export function RepositoryData({
  limits,
  onRetentionSaved,
  repository,
}: {
  limits: RetentionLimits;
  onRetentionSaved: (retention: { days: number; snapshots: number }) => void;
  repository: ImportedRepository;
}) {
  const id = useId();
  const [days, setDays] = useState(String(repository.sourceRetentionDays));
  const [snapshots, setSnapshots] = useState(
    String(repository.sourceRetentionSnapshots),
  );
  const exporter = useRepositoryExport(repository);
  const saveRetention = api.provider.updateRepositoryRetention.useMutation({
    onSuccess: ({ prunedSnapshots }, input) => {
      onRetentionSaved({ days: input.days, snapshots: input.snapshots });
      toast.success("Retention updated", {
        description:
          prunedSnapshots > 0
            ? `${prunedSnapshots} older ${prunedSnapshots === 1 ? "snapshot was" : "snapshots were"} deleted.`
            : undefined,
      });
    },
    onError: (error) =>
      toast.error("Could not update retention", {
        description: error.message,
      }),
  });
  const parsedDays = boundedWholeNumber(days, limits.days);
  const parsedSnapshots = boundedWholeNumber(snapshots, limits.snapshots);
  const changed =
    parsedDays !== repository.sourceRetentionDays ||
    parsedSnapshots !== repository.sourceRetentionSnapshots;
  const valid = parsedDays !== undefined && parsedSnapshots !== undefined;

  /** Saves both retention bounds once they are valid. */
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!valid || !changed || saveRetention.isPending) return;
    saveRetention.mutate({
      repositoryId: repository.id,
      days: parsedDays,
      snapshots: parsedSnapshots,
    });
  }

  return (
    <section
      aria-labelledby={`${id}-title`}
      className="bg-surface/70 grid gap-5 rounded-2xl border border-line p-5 @3xl:grid-cols-[minmax(0,1fr)_minmax(0,16rem)]"
    >
      <form onSubmit={submit} noValidate className="min-w-0">
        <h3 id={`${id}-title`} className="text-sm font-medium">
          Source snapshot retention
        </h3>
        <p className="text-mist mt-0.5 text-xs leading-5">
          The snapshot under review is always kept. Older ones stay only while
          review history still needs them, and never past either limit. This
          deployment allows up to {limits.days}{" "}
          {limits.days === 1 ? "day" : "days"} and {limits.snapshots}{" "}
          {limits.snapshots === 1 ? "snapshot" : "snapshots"}.
        </p>
        <div className="mt-4 flex flex-wrap items-end gap-x-5 gap-y-3">
          <div className="grid gap-1.5">
            <label htmlFor={`${id}-days`} className="text-cloud text-xs">
              Keep for (days)
            </label>
            <input
              id={`${id}-days`}
              type="number"
              inputMode="numeric"
              min={1}
              max={limits.days}
              value={days}
              aria-invalid={parsedDays === undefined ? true : undefined}
              onChange={(event) => setDays(event.target.value)}
              className={numberInputClassName}
            />
          </div>
          <div className="grid gap-1.5">
            <label htmlFor={`${id}-snapshots`} className="text-cloud text-xs">
              Keep at most (snapshots)
            </label>
            <input
              id={`${id}-snapshots`}
              type="number"
              inputMode="numeric"
              min={1}
              max={limits.snapshots}
              value={snapshots}
              aria-invalid={parsedSnapshots === undefined ? true : undefined}
              onChange={(event) => setSnapshots(event.target.value)}
              className={numberInputClassName}
            />
          </div>
          <Button
            type="submit"
            size="sm"
            variant="secondary"
            disabled={!valid || !changed || saveRetention.isPending}
          >
            {saveRetention.isPending && (
              <Loader2 className="size-3.5 animate-spin" />
            )}
            Save retention
          </Button>
        </div>
        {!valid && (
          <p role="alert" className="text-coral mt-2 text-[11px] leading-4">
            Enter whole numbers from 1 to {limits.days} days and 1 to{" "}
            {limits.snapshots} snapshots.
          </p>
        )}
      </form>
      <div className="border-line min-w-0 border-t pt-5 @3xl:border-t-0 @3xl:border-l @3xl:pt-0 @3xl:pl-5">
        <h3 className="text-sm font-medium">Export review data</h3>
        <p className="text-mist mt-0.5 text-xs leading-5">
          Pull requests, snapshots, comments, sign-offs, and AI jobs for this
          repository as JSON. Credentials are never included.
        </p>
        <Button
          type="button"
          size="sm"
          variant="secondary"
          className="mt-4"
          disabled={exporter.pending}
          onClick={() => void exporter.exportData()}
        >
          {exporter.pending ? (
            <Loader2 className="size-3.5 animate-spin" />
          ) : (
            <Download className="size-3.5" />
          )}
          Export JSON
        </Button>
      </div>
    </section>
  );
}
