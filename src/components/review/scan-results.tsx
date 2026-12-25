"use client";

import { ExternalLink, Info, OctagonX, TriangleAlert } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import type { ScanLevel } from "~/lib/scan-result";
import { cn } from "~/lib/utils";
import { api, type RouterOutputs } from "~/trpc/react";
import { INLINE_CODE_CARD_INSET } from "./review-workspace-constants";

type Scan = RouterOutputs["scan"]["results"];
type UnitScanResult = Scan["results"][number];

/** Rows listed before the rest is asked for. */
const LISTED_AT_FIRST = 5;
/** Frames waited for a line to appear after its unit was opened. */
const REVEAL_FRAMES = 600;

const levels = {
  error: {
    label: "Error",
    icon: OctagonX,
    tone: "text-coral",
    card: "border-coral/25 bg-coral/[.06]",
  },
  warning: {
    label: "Warning",
    icon: TriangleAlert,
    tone: "text-amber-700 dark:text-amber-300",
    card: "border-amber-500/25 bg-amber-400/[.06]",
  },
  note: {
    label: "Note",
    icon: Info,
    tone: "text-cyan",
    card: "border-line bg-surface",
  },
} satisfies Record<ScanLevel, object>;

/** Names the element that shows a result beside its line. */
function noteId(result: UnitScanResult) {
  return `scan-result-${result.id}`;
}

/** Shows how serious a result is. */
function LevelIcon({ level }: { level: ScanLevel }) {
  const { icon: Icon, label, tone } = levels[level];
  return (
    <Icon
      role="img"
      aria-label={label}
      className={cn("mt-0.5 size-3 shrink-0", tone)}
    />
  );
}

/** Says which tool reported a result, and for which rule. */
function source({ rule, tool }: UnitScanResult) {
  return rule ? `${tool} · ${rule}` : tool;
}

/** Joins names as a sentence does. */
const names = new Intl.ListFormat("en", { type: "disjunction" });

/**
 * Reads what a team's linters and scanners say about a pull request, by line
 * of the open file, and brings one into view beside its line.
 */
export function useScanResults({
  activePath,
  activeUnitId,
  openUnit,
  pullRequestId,
}: {
  activePath?: string;
  activeUnitId?: string;
  openUnit: (unitId: string) => void;
  pullRequestId: string;
}) {
  const { data } = api.scan.results.useQuery(
    { pullRequestId },
    { staleTime: 60_000 },
  );
  const [revealing, setRevealing] = useState<UnitScanResult>();
  const byLine = useMemo(() => {
    const lines = new Map<number, UnitScanResult[]>();
    for (const result of data?.results ?? []) {
      if (result.path !== activePath) continue;
      lines.set(result.line, [...(lines.get(result.line) ?? []), result]);
    }
    return lines;
  }, [activePath, data]);

  useEffect(() => {
    if (!revealing || revealing.unitId !== activeUnitId) return;
    const id = noteId(revealing);
    let frames = 0;
    let handle = 0;
    /** Moves to the result once its line has rendered. */
    function reveal() {
      const note = document.getElementById(id);
      if (note) {
        note.scrollIntoView({ block: "center" });
        note.focus({ preventScroll: true });
      }
      frames += 1;
      if (note || frames >= REVEAL_FRAMES) setRevealing(undefined);
      else handle = window.requestAnimationFrame(reveal);
    }
    handle = window.requestAnimationFrame(reveal);
    return () => window.cancelAnimationFrame(handle);
  }, [activeUnitId, revealing]);

  return {
    byLine,
    /** Opens the unit a result is about and moves to its line. */
    open: (result: UnitScanResult) => {
      openUnit(result.unitId);
      setRevealing(result);
    },
    scan: data,
  };
}

/** Shows the results of one line below it. */
export function ScanResultNotes({
  results,
}: {
  results: readonly UnitScanResult[] | undefined;
}) {
  return results?.map((result) => (
    <div
      key={result.id}
      id={noteId(result)}
      tabIndex={-1}
      className={cn(
        INLINE_CODE_CARD_INSET,
        "my-1 flex gap-2 rounded-lg border px-2.5 py-1.5 font-sans outline-none focus-visible:ring-2 focus-visible:ring-lime/40",
        levels[result.level].card,
      )}
    >
      <LevelIcon level={result.level} />
      <div className="min-w-0 flex-1">
        <p className="text-cloud text-[11px] leading-4 break-words whitespace-pre-line">
          {result.message}
        </p>
        <p className="text-fog mt-0.5 flex flex-wrap items-center gap-x-2 text-[10px] leading-4">
          <span className="min-w-0 break-words">{source(result)}</span>
          {result.helpUrl && (
            <a
              href={result.helpUrl}
              target="_blank"
              rel="noreferrer"
              className="hover:text-cloud inline-flex items-center gap-1 underline underline-offset-2"
            >
              Details
              <ExternalLink className="size-2.5" />
            </a>
          )}
        </p>
      </div>
    </div>
  ));
}

/** Lists what a team's linters and scanners say about the changed code. */
export function ScanResultList({
  onOpen,
  scan,
}: {
  onOpen: (result: UnitScanResult) => void;
  scan: Scan | undefined;
}) {
  const [showAll, setShowAll] = useState(false);
  if (!scan || (scan.results.length === 0 && scan.tools.length === 0)) {
    return null;
  }
  const { results, tools, total } = scan;
  const listed = showAll ? results : results.slice(0, LISTED_AT_FIRST);
  return (
    <section
      aria-label="Results from your CI"
      className="mt-5 border-t border-line pt-4"
    >
      <div className="flex items-center justify-between gap-3">
        <p className="text-fog text-[9px] font-semibold tracking-[.14em] uppercase">
          From your CI
        </p>
        {total > 0 && (
          <span className="text-fog text-[10px] tabular-nums">{total}</span>
        )}
      </div>
      {total === 0 ? (
        <p className="text-mist mt-2 text-[11px] leading-5">
          Nothing from {names.format(tools)} in the changed code.
        </p>
      ) : (
        <ul className="mt-2 grid grid-cols-1 gap-0.5">
          {listed.map((result) => (
            <li key={result.id}>
              <button
                type="button"
                onClick={() => onOpen(result)}
                className="hover:bg-surface-subtle flex w-full min-w-0 gap-1.5 rounded-lg px-1.5 py-1.5 text-left transition"
              >
                <LevelIcon level={result.level} />
                <span className="min-w-0 flex-1">
                  <span className="text-cloud line-clamp-3 text-[11px] leading-4 break-words">
                    {result.message}
                  </span>
                  <span className="text-fog block text-[10px] leading-4 break-words">
                    {source(result)} · {result.path.split("/").at(-1)}:
                    {result.line}
                  </span>
                </span>
              </button>
            </li>
          ))}
        </ul>
      )}
      {listed.length < results.length && (
        <button
          type="button"
          onClick={() => setShowAll(true)}
          className="text-mist hover:text-cloud mt-1 px-1.5 text-[10px] underline underline-offset-2"
        >
          Show {results.length - listed.length} more
        </button>
      )}
      {showAll && total > results.length && (
        <p className="text-fog mt-1 px-1.5 text-[10px] leading-4">
          and {total - results.length} more
        </p>
      )}
    </section>
  );
}
