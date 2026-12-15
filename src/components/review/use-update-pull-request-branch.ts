"use client";

import { useEffect, useState } from "react";
import { toast } from "sonner";
import { providerLabel } from "~/lib/provider-labels";
import type { ProviderMergeBlockedFix } from "~/lib/provider-merge-gate";
import type { ProviderName } from "~/server/providers/types";
import { api } from "~/trpc/react";

/** How long an accepted update may leave the head unchanged before it is offered again. */
export const BRANCH_UPDATE_WAIT_MS = 60_000;

/**
 * Brings a pull request branch that is behind its target up to date.
 *
 * The provider writes the new commit after it accepts the request, so the
 * revision it was requested for is remembered: the panel can say the update
 * is under way until the lifecycle reports a different head. If the head has
 * not moved after a minute, or a manual refresh still shows the same branch
 * behind, the wait ends and the update is offered again as stalled. The
 * revision probe is refreshed with the lifecycle so the new commit is picked
 * up by the same synchronization that follows any other push.
 */
export function useUpdatePullRequestBranch(
  pullRequestId: string,
  provider: ProviderName,
) {
  const utils = api.useUtils();
  const [requestedHeadSha, setRequestedHeadSha] = useState<string>();
  const [stalledHeadSha, setStalledHeadSha] = useState<string>();
  const mutation = api.review.updatePullRequestBranch.useMutation({
    onSuccess: (result) => {
      setStalledHeadSha(undefined);
      setRequestedHeadSha(result.requestedHeadSha);
      toast.success(
        `Branch update started on ${providerLabel(provider)}. Checks will run on the new commit.`,
      );
      void Promise.all([
        utils.review.providerLifecycle.invalidate({ pullRequestId }),
        utils.review.revisionProbe.invalidate({ pullRequestId }),
      ]);
    },
    onError: (error) => {
      toast.error("Branch was not updated", { description: error.message });
      void utils.review.providerLifecycle.invalidate({ pullRequestId });
    },
  });

  useEffect(() => {
    if (!requestedHeadSha) return;
    const timer = window.setTimeout(() => {
      setStalledHeadSha(requestedHeadSha);
      setRequestedHeadSha(undefined);
    }, BRANCH_UPDATE_WAIT_MS);
    return () => window.clearTimeout(timer);
  }, [requestedHeadSha]);

  return {
    onUpdate: () => mutation.mutate({ pullRequestId }),
    pending: mutation.isPending,
    error: mutation.error,
    reset: mutation.reset,
    requestedHeadSha,
    stalledHeadSha,
    /** Ends the wait when a manual refresh still shows the same branch behind. */
    refreshed: (
      state:
        | { headSha: string; mergeBlockedFix?: ProviderMergeBlockedFix }
        | undefined,
    ) => {
      if (
        requestedHeadSha &&
        state?.headSha === requestedHeadSha &&
        state.mergeBlockedFix === "update_branch"
      ) {
        setStalledHeadSha(requestedHeadSha);
        setRequestedHeadSha(undefined);
      }
    },
  };
}
