"use client";

import { Square } from "lucide-react";
import { toast } from "sonner";
import { ConfirmationDialog } from "~/components/ui/confirmation-dialog";
import { repositoryRunName } from "~/lib/repository-run-estimate";
import { formatTokenCount } from "~/lib/token-usage";
import { api } from "~/trpc/react";

/** The run a stop request names; the rest is read live when asking. */
export interface StoppableRun {
  id: string;
  reviewPurpose: string | null;
}

/**
 * Confirms stopping a running repository run, then cancels it.
 *
 * Cancelling goes through `ai.cancel`, which ends the workflow, closes every
 * file still waiting, keeps the findings already reported, and settles the
 * tokens spent so far against the monthly allowance.
 */
export function RunStopDialog({
  monitorId,
  run,
  onClose,
}: {
  monitorId: string;
  run: StoppableRun;
  onClose: () => void;
}) {
  const utils = api.useUtils();
  // Read when the dialog opens, so the figures are the run's current ones
  // wherever the stop was asked from.
  const history = api.repoReviews.history.useQuery(
    { monitorId },
    { refetchOnMount: "always" },
  );
  const live = history.data?.find(({ id }) => id === run.id);
  // Only managed accounts have a monthly allowance; the appliance returns none.
  const planUsage = api.ai.planUsage.useQuery(undefined, {
    staleTime: 60_000,
  });
  const name = repositoryRunName(run.reviewPurpose);
  const cancel = api.ai.cancel.useMutation({
    onSuccess: async ({ status }) => {
      onClose();
      const title = `${name.charAt(0).toUpperCase()}${name.slice(1)}`;
      if (status === "cancelled") {
        toast.success(`${title} stopped`, {
          description: "Findings from the files it reviewed are kept.",
        });
      } else {
        // The run reached its own end while the stop was on its way, and it
        // keeps that outcome.
        toast.info(`${title} had already finished`, {
          description:
            status === "completed"
              ? "It completed before it could be stopped; its report is unchanged."
              : "It ended before it could be stopped; its report is unchanged.",
        });
      }
      await Promise.all([
        utils.repoReviews.history.invalidate({ monitorId }),
        utils.repoReviews.findings.invalidate(),
        utils.repoReviews.list.invalidate(),
        utils.ai.planUsage.invalidate(),
      ]);
    },
    onError: (error) => {
      onClose();
      toast.error(`Could not stop the ${name}`, {
        description: `${error.message.replace(/\.?$/, ".")} You can try again from its report or from History.`,
      });
    },
  });
  // A stop that was recorded but did not close the run is finished by asking
  // again; the server reports which of the two this run is.
  const finishing = Boolean(live?.stopPending);
  return (
    <ConfirmationDialog
      title={finishing ? `Finish stopping this ${name}?` : `Stop this ${name}?`}
      icon={<Square className="size-4 fill-current text-coral" />}
      confirmLabel={`Stop ${name.split(" ")[1]}`}
      confirmVariant="danger"
      pending={cancel.isPending}
      pendingLabel="Stopping…"
      onCancel={onClose}
      onConfirm={() => cancel.mutate({ jobId: run.id })}
      description={
        <div className="space-y-2">
          {finishing && (
            <p>
              The stop was recorded, but files it had not reached are still open
              and its tokens are not settled. Trying again closes them.
            </p>
          )}
          <p>
            {live
              ? `So far it has reviewed ${live.filesReviewed.toLocaleString("en-US")} of ${live.filesPlanned.toLocaleString("en-US")} files and used ${formatTokenCount(live.tokensUsed)} tokens.`
              : "Checking what it has used so far…"}
          </p>
          <p>
            Findings from the files it already reviewed stay in this report, and
            files it has not reached are recorded as not reviewed.
            {planUsage.data &&
              " The tokens already used still count toward your monthly allowance."}
          </p>
        </div>
      }
    />
  );
}
