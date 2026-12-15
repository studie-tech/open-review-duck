"use client";

import { useState } from "react";
import { toast } from "sonner";
import { providerLabel } from "~/lib/provider-labels";
import type { ProviderName } from "~/server/providers/types";
import { api } from "~/trpc/react";

/**
 * Brings a pull request branch that is behind its target up to date.
 *
 * The provider writes the new commit after it accepts the request, so the
 * revision it was requested for is remembered: the panel can say the update
 * is under way until the lifecycle reports a different head. The revision
 * probe is refreshed with the lifecycle so the new commit is picked up by the
 * same synchronization that follows any other push.
 */
export function useUpdatePullRequestBranch(
  pullRequestId: string,
  provider: ProviderName,
) {
  const utils = api.useUtils();
  const [requestedHeadSha, setRequestedHeadSha] = useState<string>();
  const mutation = api.review.updatePullRequestBranch.useMutation({
    onSuccess: (result) => {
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
  return {
    onUpdate: () => mutation.mutate({ pullRequestId }),
    pending: mutation.isPending,
    requestedHeadSha,
  };
}
