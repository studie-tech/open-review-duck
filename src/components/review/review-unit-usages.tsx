"use client";

import {
  ArrowRight,
  ExternalLink,
  FlaskConical,
  LoaderCircle,
  Search,
  TriangleAlert,
} from "lucide-react";
import { useState } from "react";
import { Button } from "~/components/ui/button";
import { usageTarget } from "~/lib/usage-target";
import type { UnitUsages } from "~/server/review/unit-usages";
import { api } from "~/trpc/react";

/** Files listed before the rest folds away. */
const FILES_SHOWN = 5;

type UnitUsage = Extract<UnitUsages, { kind: "found" }>["usages"][number];

/** A changed unit that relies on the one being reviewed. */
export interface UnitDependent {
  id: string;
  kind: string;
  name: string;
  path: string;
}

const UNAVAILABLE_MESSAGE = {
  provider: "The code could not be searched.",
  rate_limited:
    "Your provider allows only a few code searches a minute. Try again shortly.",
  unsupported:
    "Your provider has no code search. Upload a SCIP index to see who else uses this.",
} as const;

/** Groups usages by file, in the order the files first appear. */
function usagesByFile(usages: readonly UnitUsage[]) {
  const files = new Map<string, UnitUsage[]>();
  for (const usage of usages) {
    const file = files.get(usage.path);
    if (file) file.push(usage);
    else files.set(usage.path, [usage]);
  }
  return [...files.entries()];
}

/** Says "1 place" or "4 places in 2 files". */
function placesLabel(usages: readonly UnitUsage[]) {
  const files = new Set(usages.map(({ path }) => path)).size;
  const places = `${usages.length} ${usages.length === 1 ? "place" : "places"}`;
  return files > 1 ? `${places} in ${files} files` : places;
}

/** One file outside the changes, with the lines that use the unit. */
function UsageFile({
  path,
  usages,
}: {
  path: string;
  usages: readonly UnitUsage[];
}) {
  const separator = path.lastIndexOf("/");
  return (
    <li className="overflow-hidden rounded-lg border border-line">
      <p
        title={path}
        className="flex min-w-0 items-center gap-2 bg-surface-subtle px-2.5 py-1.5 text-[11px]"
      >
        <span className="min-w-0 break-words">
          <span className="text-cloud font-medium">
            {path.slice(separator + 1)}
          </span>
          {separator > 0 && (
            <span className="text-fog ml-1.5 text-[10px] break-all">
              {path.slice(0, separator)}
            </span>
          )}
        </span>
        {usages.some(({ certain }) => !certain) && (
          <span
            title="This file uses the same name. It could not be shown that it means this code."
            className="text-fog ml-auto shrink-0 rounded border border-line px-1 text-[9px]"
          >
            same name
          </span>
        )}
      </p>
      <ul>
        {usages.map((usage) => (
          <li key={usage.line}>
            <a
              href={usage.url}
              target="_blank"
              rel="noreferrer"
              aria-label={`Open ${path} at line ${usage.line}`}
              className="group hover:bg-surface-hover flex min-w-0 items-baseline gap-2 px-2.5 py-1.5 transition"
            >
              <span className="text-fog w-7 shrink-0 text-right font-mono text-[10px]">
                {usage.line}
              </span>
              <span className="min-w-0 flex-1">
                <code className="text-mist line-clamp-2 font-mono text-[10px] leading-4 wrap-anywhere">
                  {usage.text}
                </code>
                {usage.caller && (
                  <span className="text-fog block text-[10px]">
                    in {usage.caller}
                  </span>
                )}
              </span>
              <ExternalLink className="text-fog size-3 shrink-0 self-center opacity-0 transition group-hover:opacity-100 group-focus-visible:opacity-100" />
            </a>
          </li>
        ))}
      </ul>
    </li>
  );
}

/** The files that use the unit, the first few in full. */
function UsageFiles({ usages }: { usages: readonly UnitUsage[] }) {
  const [expanded, setExpanded] = useState(false);
  const files = usagesByFile(usages);
  const shown = expanded ? files : files.slice(0, FILES_SHOWN);
  return (
    <>
      <ul className="mt-2 space-y-1.5">
        {shown.map(([path, lines]) => (
          <UsageFile key={path} path={path} usages={lines} />
        ))}
      </ul>
      {files.length > shown.length && (
        <Button
          type="button"
          size="sm"
          variant="ghost"
          onClick={() => setExpanded(true)}
          className="mt-1 h-7 px-2 text-[10px]"
        >
          Show {files.length - shown.length} more{" "}
          {files.length - shown.length === 1 ? "file" : "files"}
        </Button>
      )}
    </>
  );
}

/**
 * Shows what a change to the selected unit can reach: the changed units that
 * rely on it, and the code elsewhere in the repository that uses it.
 */
export function ReviewUnitUsages({
  dependents,
  onOpenUnit,
  pullRequestId,
  snapshotId,
  unit,
}: {
  dependents: readonly UnitDependent[];
  onOpenUnit: (unitId: string) => void;
  pullRequestId: string;
  snapshotId: string;
  unit: {
    changeType: string;
    id: string;
    kind: string;
    name: string;
    path: string;
  };
}) {
  const [searched, setSearched] = useState(false);
  const named = usageTarget(unit) !== undefined;
  const lookup = {
    refetchOnWindowFocus: false,
    retry: false,
    staleTime: Number.POSITIVE_INFINITY,
  };
  const source = api.review.usageSource.useQuery(
    { pullRequestId, snapshotId },
    { ...lookup, enabled: named },
  );
  // An index answers at once. A provider limits its searches to a few a
  // minute, so one runs only when the reviewer asks.
  const query = api.review.unitUsages.useQuery(
    { pullRequestId, snapshotId, unitId: unit.id },
    { ...lookup, enabled: named && (source.data === "index" || searched) },
  );
  if (!named || (source.data === "none" && dependents.length === 0)) {
    return null;
  }

  const found = query.data?.kind === "found" ? query.data : undefined;
  const code = found?.usages.filter(({ isTest }) => !isTest) ?? [];
  const tests = found?.usages.filter(({ isTest }) => isTest) ?? [];
  const testedHere = dependents.some(({ kind }) => kind.startsWith("test"));
  const isTestItself = unit.kind.startsWith("test");
  const removed = unit.changeType === "deleted";
  const certainUses = found?.usages.filter(({ certain }) => certain) ?? [];
  const failure = query.isError
    ? UNAVAILABLE_MESSAGE.provider
    : query.data?.kind === "unavailable"
      ? UNAVAILABLE_MESSAGE[query.data.reason]
      : undefined;

  return (
    <section
      aria-label="Where this unit is used"
      aria-busy={query.isFetching}
      className="mt-5 border-t border-line pt-4"
    >
      <p className="text-fog text-[9px] font-semibold tracking-[.14em] uppercase">
        Where it is used
      </p>
      {removed && certainUses.length > 0 && (
        <p className="mt-2 flex gap-2 rounded-lg border border-red-500/25 bg-red-500/[.07] px-2.5 py-2 text-[11px] leading-4 text-red-700 dark:text-red-200">
          <TriangleAlert className="mt-0.5 size-3 shrink-0" />
          This pull request removes it, but {placesLabel(certainUses)} still{" "}
          {certainUses.length === 1 ? "uses" : "use"} it.
        </p>
      )}
      {dependents.length > 0 && (
        <>
          <p className="text-mist mt-2 text-[11px]">
            {dependents.length} changed{" "}
            {dependents.length === 1 ? "unit relies" : "units rely"} on it
          </p>
          <ul className="mt-1 space-y-0.5">
            {dependents.slice(0, FILES_SHOWN).map((dependent) => (
              <li key={dependent.id}>
                <button
                  type="button"
                  onClick={() => onOpenUnit(dependent.id)}
                  className="text-cloud hover:bg-surface-hover flex w-full min-w-0 items-center gap-2 rounded-lg px-2 py-1.5 text-left text-[11px] transition"
                >
                  {dependent.kind.startsWith("test") ? (
                    <FlaskConical className="text-cyan size-3 shrink-0" />
                  ) : (
                    <ArrowRight className="text-lime size-3 shrink-0" />
                  )}
                  <span className="min-w-0 flex-1 break-words">
                    {dependent.name}
                    <span className="text-fog ml-1.5 text-[10px]">
                      {dependent.path.split("/").at(-1)}
                    </span>
                  </span>
                </button>
              </li>
            ))}
            {dependents.length > FILES_SHOWN && (
              <li className="text-fog px-2 text-[10px]">
                and {dependents.length - FILES_SHOWN} more
              </li>
            )}
          </ul>
        </>
      )}
      {query.isFetching && (
        <p className="text-mist mt-2 flex items-center gap-2 text-[11px]">
          <LoaderCircle className="size-3 animate-spin" />
          Searching the rest of the repository…
        </p>
      )}
      {source.data === "search" && !searched && !query.data && (
        <Button
          type="button"
          size="sm"
          variant="secondary"
          onClick={() => setSearched(true)}
          className="mt-2 h-8 w-full text-[11px]"
        >
          <Search className="size-3" />
          Find uses outside this pull request
        </Button>
      )}
      {failure && (
        <div className="text-mist mt-2 text-[11px] leading-4">
          <p>{failure}</p>
          {!(
            query.data?.kind === "unavailable" &&
            query.data.reason === "unsupported"
          ) && (
            <Button
              type="button"
              size="sm"
              variant="ghost"
              disabled={query.isFetching}
              onClick={() => void query.refetch()}
              className="mt-1 h-7 px-2 text-[10px]"
            >
              Try again
            </Button>
          )}
        </div>
      )}
      {found && (
        <>
          <p className="text-mist mt-3 text-[11px]">
            {code.length > 0
              ? `${placesLabel(code)} outside this pull request`
              : found.complete
                ? "No other code outside this pull request uses it"
                : "No use outside this pull request in the files checked"}
          </p>
          {code.length > 0 && <UsageFiles usages={code} />}
          {tests.length > 0 ? (
            <>
              <p className="text-mist mt-3 flex items-center gap-1.5 text-[11px]">
                <FlaskConical className="text-cyan size-3" />
                Tests: {placesLabel(tests)}
              </p>
              <UsageFiles usages={tests} />
            </>
          ) : (
            !testedHere &&
            !isTestItself &&
            !removed && (
              <p className="mt-3 flex items-center gap-1.5 text-[11px] text-amber-800 dark:text-amber-200">
                <FlaskConical className="size-3 shrink-0" />
                {found.complete
                  ? "No test names it"
                  : "No test in the files checked names it"}
              </p>
            )
          )}
          {!found.complete && (
            <p className="text-fog mt-2 text-[10px] leading-4">
              The search did not cover every file that could use it.
            </p>
          )}
        </>
      )}
    </section>
  );
}
