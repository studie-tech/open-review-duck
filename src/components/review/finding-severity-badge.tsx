import { Badge } from "~/components/ui/badge";
import { cn } from "~/lib/utils";

// `critical` and `high` both have to read as blocking without collapsing into
// one colour, so critical is filled and high is only tinted.
export const findingSeverityStyle: Record<string, string> = {
  critical:
    "border-red-500/45 bg-red-500/15 text-red-700 dark:border-red-300/35 dark:text-red-200",
  high: "border-amber-500/40 bg-amber-400/10 text-amber-800 dark:border-amber-300/30 dark:text-amber-200",
  medium: "border-cyan/30 bg-cyan/[.08] text-cyan",
  low: "border-line bg-surface-subtle text-mist",
};

/** Names a severity in a width that lines up down a list. */
export function FindingSeverityBadge({
  className,
  severity,
}: {
  className?: string;
  severity: string;
}) {
  return (
    <Badge
      className={cn(
        "w-14 shrink-0 justify-center px-0 py-0.5 text-[10px] capitalize",
        findingSeverityStyle[severity] ?? findingSeverityStyle.low,
        className,
      )}
    >
      {severity}
    </Badge>
  );
}
