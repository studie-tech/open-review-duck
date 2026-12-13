import { cn } from "~/lib/utils";

export interface ReviewHeaderProgressCounts {
  signedUnits: number;
  totalUnits: number;
  signedConcepts: number;
  totalConcepts: number;
}

/** Rounds signed-off units to the whole percentage the progress bar draws. */
export function reviewProgressPercent({
  signedUnits,
  totalUnits,
}: Pick<ReviewHeaderProgressCounts, "signedUnits" | "totalUnits">) {
  return totalUnits > 0 ? Math.round((signedUnits / totalUnits) * 100) : 0;
}

/**
 * Names the two review metrics separately.
 *
 * The bar measures signed-off units. A concept only counts once every one of
 * its units is signed off, so it trails the bar and reads as a contradiction
 * when both share one label.
 */
export function reviewProgressLabels(counts: ReviewHeaderProgressCounts) {
  const percent = reviewProgressPercent(counts);
  const unitNoun = counts.totalUnits === 1 ? "unit" : "units";
  const conceptNoun = counts.totalConcepts === 1 ? "concept" : "concepts";
  return {
    percent,
    units: `${counts.signedUnits}/${counts.totalUnits} ${unitNoun}`,
    concepts: `${counts.signedConcepts} of ${counts.totalConcepts} ${conceptNoun} complete`,
    valueText: `${counts.signedUnits} of ${counts.totalUnits} review ${unitNoun} signed off (${percent}%)`,
  };
}

/** Draws review progress as units signed off, with concepts as a footnote. */
export function ReviewHeaderProgress({
  className,
  counts,
}: {
  className?: string;
  counts: ReviewHeaderProgressCounts;
}) {
  const labels = reviewProgressLabels(counts);
  return (
    <div className={cn("w-40 flex-col gap-1", className)}>
      <div className="flex items-baseline justify-between gap-2 text-xs">
        <span className="text-mist whitespace-nowrap">{labels.units}</span>
        <span className="text-cloud font-medium tabular-nums">
          {labels.percent}%
        </span>
      </div>
      <div className="h-1.5 overflow-hidden rounded-full bg-surface-hover">
        <div
          role="progressbar"
          aria-label="Review progress"
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={labels.percent}
          aria-valuetext={labels.valueText}
          className="bg-lime h-full rounded-full transition-all"
          style={{ width: `${labels.percent}%` }}
        />
      </div>
      <span className="text-fog truncate text-[10px]">{labels.concepts}</span>
    </div>
  );
}

/** Edge-to-edge progress line for headers too narrow for the labelled bar. */
export function ReviewHeaderProgressStrip({
  className,
  counts,
}: {
  className?: string;
  counts: ReviewHeaderProgressCounts;
}) {
  const labels = reviewProgressLabels(counts);
  return (
    <div
      className={cn(
        "pointer-events-none absolute inset-x-0 -bottom-px h-0.5 bg-surface-hover",
        className,
      )}
    >
      <div
        role="progressbar"
        aria-label="Review progress"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={labels.percent}
        aria-valuetext={labels.valueText}
        className="bg-lime h-full transition-all"
        style={{ width: `${labels.percent}%` }}
      />
    </div>
  );
}
