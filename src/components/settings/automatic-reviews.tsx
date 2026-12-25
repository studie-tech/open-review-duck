"use client";

import { CircleAlert } from "lucide-react";
import Link from "next/link";
import { toast } from "sonner";
import { Switch } from "~/components/ui/switch";
import { AUTOMATIC_REVIEW_PAUSE_AFTER } from "~/lib/automatic-reviews";
import { api } from "~/trpc/react";
import type { ImportedRepository } from "./provider-common";

/** Turns AI reviews of every new revision on or off for one repository. */
export function AutomaticReviews({
  onChanged,
  repository,
}: {
  onChanged: (enabled: boolean) => void;
  repository: Pick<
    ImportedRepository,
    "id" | "automaticReviews" | "automaticReviewLastError"
  >;
}) {
  const configuration = api.ai.configuration.useQuery();
  const update = api.provider.updateRepositoryAutomaticReviews.useMutation({
    onSuccess: (result) => {
      onChanged(result.automaticReviews);
      toast.success(
        result.automaticReviews
          ? "Automatic reviews are on"
          : "Automatic reviews are off",
      );
    },
    onError: (error) =>
      toast.error("Could not change automatic reviews", {
        description: error.message,
      }),
  });
  const enabled = repository.automaticReviews;
  const blocker = !configuration.data
    ? undefined
    : configuration.data.mode === "off"
      ? "AI assistance is turned off."
      : !configuration.data.ready
        ? "No AI provider is set up."
        : !configuration.data.deepReviewAvailable
          ? "Automatic reviews need a paid plan."
          : undefined;

  return (
    <section className="bg-surface/70 rounded-2xl border border-line p-5">
      <div className="flex items-start justify-between gap-4">
        <div className="min-w-0">
          <h3 className="text-sm font-medium">Automatic AI reviews</h3>
          <p className="text-mist mt-1 text-xs leading-5">
            Review each new revision ReviewDuck prepares, before anyone opens
            it, and share the findings with everyone in the workspace. Drafts
            wait until they are ready. After {AUTOMATIC_REVIEW_PAUSE_AFTER}{" "}
            automatic reviews in a row, a pull request waits until someone
            starts one.
          </p>
        </div>
        <Switch
          label="Automatic AI reviews"
          checked={enabled}
          // Turning them off never depends on what turning them on needs.
          disabled={
            update.isPending ||
            (!enabled && (!configuration.data || blocker !== undefined))
          }
          onCheckedChange={(checked) =>
            update.mutate({ repositoryId: repository.id, enabled: checked })
          }
        />
      </div>
      {blocker ? (
        <p className="text-mist mt-3 text-xs">
          {blocker}{" "}
          <Link href="/settings/ai" className="text-cloud underline">
            Open AI settings
          </Link>
        </p>
      ) : (
        enabled &&
        repository.automaticReviewLastError && (
          <div
            role="alert"
            className="border-coral/25 bg-coral/[.055] mt-4 flex gap-3 rounded-xl border px-4 py-3"
          >
            <CircleAlert className="text-coral mt-0.5 size-4 shrink-0" />
            <div>
              <p className="text-xs font-medium">
                The last revision was not reviewed
              </p>
              <p className="text-mist mt-1 text-[11px] leading-5">
                {repository.automaticReviewLastError}
              </p>
            </div>
          </div>
        )
      )}
    </section>
  );
}
