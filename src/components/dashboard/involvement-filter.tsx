"use client";

import {
  type InboxInvolvement,
  inboxInvolvementChoices,
} from "~/lib/pull-request-involvement";
import { cn } from "~/lib/utils";

/**
 * Segmented choice for pull requests assigned to you, opened by you, or both.
 *
 * The control lays itself out against its own width: where four full labels
 * and the "Show" caption do not fit, every choice gets an equal share of the
 * row with a short label, so no choice ever scrolls out of view.
 */
export function InvolvementFilter({
  onChange,
  value,
}: {
  onChange: (value: InboxInvolvement) => void;
  value: InboxInvolvement;
}) {
  return (
    <div className="@container/involvement min-w-0">
      <fieldset className="flex min-w-0 items-center gap-2 border-0 p-0">
        <legend className="text-mist float-left w-auto px-0 text-xs leading-9 @max-md/involvement:sr-only">
          Show
        </legend>
        <div className="bg-ink/35 grid h-9 min-w-0 flex-1 grid-cols-4 items-center rounded-xl border border-line p-0.5 @md/involvement:flex @md/involvement:flex-none">
          {inboxInvolvementChoices.map((choice) => {
            const selected = value === choice.id;
            return (
              <label
                className={cn(
                  "flex h-full min-w-0 cursor-pointer items-center justify-center rounded-lg px-2 text-xs font-medium whitespace-nowrap transition has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-lime/55 @md/involvement:px-2.5",
                  selected
                    ? "bg-lime text-accent-foreground shadow-sm"
                    : "text-mist hover:text-cloud",
                )}
                key={choice.id}
                title={choice.description}
              >
                <input
                  checked={selected}
                  className="sr-only"
                  name="inbox-involvement"
                  onChange={() => onChange(choice.id)}
                  type="radio"
                  value={choice.id}
                />
                <span
                  aria-hidden="true"
                  className="truncate @md/involvement:hidden"
                >
                  {choice.shortLabel}
                </span>
                <span className="@max-md/involvement:sr-only">
                  {choice.label}
                </span>
              </label>
            );
          })}
        </div>
      </fieldset>
    </div>
  );
}
