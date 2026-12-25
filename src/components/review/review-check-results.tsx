"use client";

import { CircleCheck, CircleHelp, CircleX, Undo2 } from "lucide-react";
import { toast } from "sonner";
import { Button } from "~/components/ui/button";
import type { ReviewCheckOutcome } from "~/lib/review-check";
import { userFacingErrorMessage } from "~/lib/user-facing-error";
import { cn } from "~/lib/utils";
import { api, type RouterOutputs } from "~/trpc/react";

type CheckResult = NonNullable<
  RouterOutputs["review"]["deepReviewFindings"]
>["checks"][number];

const outcomes = {
  failed: { label: "Failed", icon: CircleX, tone: "text-coral" },
  inconclusive: {
    label: "Undecided",
    icon: CircleHelp,
    tone: "text-amber-700 dark:text-amber-300",
  },
  passed: { label: "Passed", icon: CircleCheck, tone: "text-success" },
} satisfies Record<ReviewCheckOutcome, object>;

/** Lists what a review concluded about each of the repository's own checks. */
export function ReviewCheckResults({
  results,
}: {
  results: readonly CheckResult[];
}) {
  const utils = api.useUtils();
  const accept = api.check.accept.useMutation({
    onSuccess: () => utils.review.deepReviewFindings.invalidate(),
    onError: (error) => toast.error(userFacingErrorMessage(error)),
  });
  if (results.length === 0) return null;
  return (
    <div className="mt-3">
      <p className="text-fog px-1.5 text-[10px] leading-4">Checks</p>
      <ul className="mt-1 grid grid-cols-1 gap-1.5">
        {results.map((result) => {
          const { icon: Icon, label, tone } = outcomes[result.outcome];
          return (
            <li key={result.id} className="flex min-w-0 gap-1.5 px-1.5">
              <Icon
                role="img"
                aria-label={label}
                className={cn(
                  "mt-0.5 size-3 shrink-0",
                  result.accepted ? "text-fog" : tone,
                )}
              />
              <div className="min-w-0 flex-1">
                <p className="text-cloud text-[11px] leading-4 break-words">
                  {result.name}
                </p>
                {result.explanation && (
                  <p className="text-mist text-[10px] leading-4 break-words">
                    {result.explanation}
                  </p>
                )}
                {result.accepted ? (
                  <p className="text-fog mt-0.5 flex items-center gap-1 text-[10px] leading-4">
                    <span className="min-w-0">
                      Accepted{result.acceptedBy && ` by ${result.acceptedBy}`}
                    </span>
                    <Button
                      size="icon"
                      variant="ghost"
                      className="size-6 shrink-0"
                      aria-label={`Take back accepting ${result.name}`}
                      title="Take back"
                      disabled={accept.isPending}
                      onClick={() =>
                        accept.mutate({ accepted: false, resultId: result.id })
                      }
                    >
                      <Undo2 className="size-3" />
                    </Button>
                  </p>
                ) : (
                  result.outcome !== "passed" && (
                    <Button
                      size="sm"
                      variant="ghost"
                      className="mt-1 h-7 border border-line px-2.5 text-[10px]"
                      aria-label={`Accept ${result.name} anyway`}
                      disabled={accept.isPending}
                      onClick={() =>
                        accept.mutate({ accepted: true, resultId: result.id })
                      }
                    >
                      Accept anyway
                    </Button>
                  )
                )}
              </div>
            </li>
          );
        })}
      </ul>
    </div>
  );
}
