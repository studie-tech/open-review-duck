"use client";

import { Fragment, useEffect } from "react";
import type { EvalCase } from "~/lib/evaluation-rules";
import { cn } from "~/lib/utils";
import { labelNames, splitPath } from "./evaluation-model";

export const field =
  "min-w-0 w-full rounded-xl border border-line bg-surface px-3 py-2.5 text-sm text-cloud outline-none focus:border-lime focus:ring-1 focus:ring-lime disabled:opacity-60";
export const panel =
  "min-w-0 rounded-2xl border border-line bg-surface p-4 sm:p-5";
export const warningText = "text-amber-700 dark:text-amber-200";
export const dangerBox =
  "rounded-xl border border-coral/25 bg-coral/[.055] text-coral";

const dateFormat = new Intl.DateTimeFormat("en-US", {
  dateStyle: "medium",
  timeStyle: "short",
});

/** Formats a run timestamp compactly and identically for every viewer. */
export function formatRunDate(date: Date) {
  return dateFormat.format(date);
}

/** Displays a truth label consistently across dataset and run views. */
export function Label({ value }: { value: EvalCase["label"] }) {
  return (
    <span
      className={cn(
        "inline-flex shrink-0 rounded-full border px-2.5 py-1 text-xs whitespace-nowrap",
        value === "bug"
          ? "border-cyan/30 bg-cyan/10 text-cyan"
          : value === "false_positive"
            ? "border-amber-400/30 bg-amber-400/10 text-amber-700 dark:text-amber-200"
            : "border-line text-mist",
      )}
    >
      {labelNames[value]}
    </span>
  );
}

/** Shows a full file path that wraps at folder boundaries, file name emphasized. */
export function PathLabel({
  path,
  className,
}: {
  path: string;
  className?: string;
}) {
  const { directory, name } = splitPath(path);
  const folders = directory ? directory.slice(0, -1).split("/") : [];
  return (
    <span
      className={cn(
        "text-fog block min-w-0 font-mono text-xs [overflow-wrap:anywhere]",
        className,
      )}
    >
      {folders.map((folder, index) => (
        <Fragment key={index}>
          {folder}/<wbr />
        </Fragment>
      ))}
      <span className="text-cloud">{name}</span>
    </span>
  );
}

/** Asks the browser to confirm leaving while edits would otherwise be lost. */
export function useUnsavedChangesWarning(active: boolean) {
  useEffect(() => {
    if (!active) return;
    /** Triggers the browser's own leave-page confirmation. */
    function warn(event: BeforeUnloadEvent) {
      event.preventDefault();
    }
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [active]);
}
