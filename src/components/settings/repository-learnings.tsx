"use client";

import { X } from "lucide-react";
import { toast } from "sonner";
import { Button } from "~/components/ui/button";
import { findingDismissals } from "~/lib/finding-dismissal";
import { userFacingErrorMessage } from "~/lib/user-facing-error";
import { api } from "~/trpc/react";

/** Lists what AI reviews of a repository learned from dismissed findings. */
export function RepositoryLearnings({
  repositoryId,
}: {
  repositoryId: string;
}) {
  const utils = api.useUtils();
  const learnings = api.finding.learnings.useQuery({ repositoryId });
  const forget = api.finding.forget.useMutation({
    onSuccess: () => utils.finding.learnings.invalidate({ repositoryId }),
    onError: (error) => toast.error(userFacingErrorMessage(error)),
  });
  if (!learnings.data) return null;
  return (
    <section className="bg-surface/70 rounded-2xl border border-line">
      <div className="px-5 py-4">
        <h3 className="text-sm font-medium">What AI reviews learned</h3>
        <p className="text-mist mt-0.5 text-xs leading-5">
          {learnings.data.length > 0
            ? "Findings dismissed here, and why. Later reviews are told not to raise them again."
            : "Nothing yet. Dismiss a finding in a review and say why, and later reviews are told not to raise it again."}
        </p>
      </div>
      {learnings.data.length > 0 && (
        <ul className="max-h-96 divide-y divide-line overflow-y-auto border-t border-line">
          {learnings.data.map((learning) => (
            <li key={learning.id} className="flex items-start gap-3 px-5 py-3">
              <div className="min-w-0 flex-1">
                <p className="text-sm break-words">
                  {learning.note ?? learning.title}
                </p>
                {learning.note && (
                  <p className="text-mist mt-0.5 text-xs leading-5 break-words">
                    {learning.title}
                  </p>
                )}
                <p className="text-fog mt-0.5 text-xs leading-5 break-words">
                  {findingDismissals[learning.dismissal].label}
                  {learning.path && (
                    <span className="font-mono break-all">
                      {" "}
                      · {learning.path}
                    </span>
                  )}
                  {learning.createdBy && ` · ${learning.createdBy}`}
                </p>
              </div>
              <Button
                size="icon"
                variant="ghost"
                className="size-8 shrink-0"
                aria-label={`Forget ${learning.title}`}
                title="Forget"
                disabled={forget.isPending}
                onClick={() => forget.mutate({ learningId: learning.id })}
              >
                <X className="size-4" />
              </Button>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
