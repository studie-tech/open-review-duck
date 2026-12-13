"use client";

import { Files, Route } from "lucide-react";
import { useId } from "react";
import type { ReviewMode } from "~/lib/review-files";
import { cn } from "~/lib/utils";

const options = [
  { icon: Files, label: "Files", value: "files" },
  { icon: Route, label: "Guided", value: "path" },
] as const;

/**
 * Compact, reusable navigation switch for the two projections of a review.
 *
 * Choosing a view is a single choice between two options, so the switch is a
 * radio group: one Tab stop, with the arrow keys moving the selection.
 */
export function ReviewModeSwitch({
  mode,
  onChange,
}: {
  mode: ReviewMode;
  onChange: (mode: ReviewMode) => void;
}) {
  const name = useId();
  return (
    <fieldset className="bg-ink/55 m-0 flex w-full min-w-0 rounded-lg border border-line p-0.5 shadow-inner">
      <legend className="sr-only">Review view</legend>
      {options.map((option) => {
        const Icon = option.icon;
        const selected = mode === option.value;
        return (
          <label
            key={option.value}
            // A pointer choice leaves focus where it was, so the review's
            // single-key shortcuts keep working; only the keyboard focuses
            // the radio.
            onMouseDown={(event) => event.preventDefault()}
            className={cn(
              "flex h-7 flex-1 cursor-pointer items-center justify-center gap-1.5 rounded-md px-2.5 text-[10px] font-medium transition has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-cyan",
              selected
                ? "bg-surface text-cloud shadow-sm ring-1 ring-line-strong"
                : "text-fog hover:bg-surface/60 hover:text-mist",
            )}
          >
            <input
              type="radio"
              className="sr-only"
              name={name}
              value={option.value}
              checked={selected}
              onChange={() => onChange(option.value)}
            />
            <Icon
              className={cn("size-3", selected && "text-cyan")}
              aria-hidden="true"
            />
            {option.label}
          </label>
        );
      })}
    </fieldset>
  );
}
