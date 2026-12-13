"use client";

import { BookOpen, FileCode2 } from "lucide-react";
import type { MarkdownReviewView } from "~/lib/review-files";
import { cn } from "~/lib/utils";

/** Makes rendered Markdown and raw source explicit for documentation files. */
export function ReviewMarkdownViewSwitch({
  view,
  onChange,
  documentLabel = "Markdown",
}: {
  documentLabel?: string;
  view: MarkdownReviewView;
  onChange: (view: MarkdownReviewView) => void;
}) {
  return (
    <fieldset className="flex h-8 shrink-0 items-center rounded-lg border border-line bg-surface/25 p-0.5">
      <legend className="sr-only">{documentLabel} view</legend>
      <button
        type="button"
        aria-pressed={view === "preview"}
        aria-label="Preview view"
        title={`Preview view: read the rendered ${documentLabel} document`}
        onClick={() => onChange("preview")}
        className={cn(
          "flex h-6 items-center gap-1.5 rounded-md px-2 text-[10px] transition",
          view === "preview"
            ? "bg-cyan/15 text-cyan shadow-sm"
            : "text-mist hover:bg-surface-hover hover:text-cloud",
        )}
      >
        <BookOpen className="size-3.5" aria-hidden="true" />
        <span className="hidden lg:inline">Preview</span>
      </button>
      <button
        type="button"
        aria-pressed={view === "raw"}
        aria-label="Raw view"
        title={`Raw view: read the ${documentLabel} source, comments, and diffs`}
        onClick={() => onChange("raw")}
        className={cn(
          "flex h-6 items-center gap-1.5 rounded-md px-2 text-[10px] transition",
          view === "raw"
            ? "bg-cyan/15 text-cyan shadow-sm"
            : "text-mist hover:bg-surface-hover hover:text-cloud",
        )}
      >
        <FileCode2 className="size-3.5" aria-hidden="true" />
        <span className="hidden lg:inline">Raw</span>
      </button>
    </fieldset>
  );
}
