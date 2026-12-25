"use client";

import {
  Box,
  Braces,
  Check,
  Clock3,
  FlaskConical,
  GitBranch,
  type LucideIcon,
  SquareFunction,
  Variable,
} from "lucide-react";
import { type KeyboardEvent, memo, useState } from "react";
import { type MeasuredUnit, unitBranchLabel } from "~/lib/unit-complexity";
import { cn } from "~/lib/utils";

/** A review unit as its file's outline lists it. */
export interface OutlineUnit extends MeasuredUnit {
  id: string;
  name: string;
  changeType: string;
  startLine: number;
  status: string;
}

/** Longer outlines are cut here, so the files below stay within reach. */
const INITIAL_ROWS = 20;

const KIND_ICONS: Readonly<Record<string, LucideIcon>> = {
  class: Box,
  constant: Variable,
  function: SquareFunction,
  method: SquareFunction,
  test: FlaskConical,
  test_hook: FlaskConical,
  test_suite: FlaskConical,
  variable: Variable,
};

const CHANGE_MARKS: Readonly<
  Record<string, { className: string; label: string; mark: string }>
> = {
  added: { className: "text-success", label: "added", mark: "+" },
  deleted: { className: "text-coral", label: "deleted", mark: "−" },
};

/** Orders units by line and sets members in under the unit that holds them. */
export function outlineRows(units: readonly OutlineUnit[]) {
  let holder: string | undefined;
  return [...units]
    .sort((left, right) => left.startLine - right.startLine)
    .map((unit) => {
      const nested =
        unit.kind === "method"
          ? holder === "class"
          : ["test", "test_hook"].includes(unit.kind)
            ? holder === "test_suite"
            : false;
      if (!nested) holder = unit.kind;
      return { nested, unit };
    });
}

/** Moves between outline rows, and back to the file from the first one. */
function handleOutlineKeyDown(event: KeyboardEvent<HTMLUListElement>) {
  if (event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return;
  const list = event.currentTarget;
  const rows = [...list.querySelectorAll("button")];
  const index = rows.findIndex((row) => row.matches(":focus"));
  const file = list.parentElement?.querySelector<HTMLButtonElement>(
    '[id^="review-file-tree-"]',
  );
  const target =
    event.key === "ArrowLeft"
      ? file
      : event.key === "ArrowUp"
        ? (rows[index - 1] ?? file)
        : event.key === "ArrowDown"
          ? rows[index + 1]
          : undefined;
  if (index < 0 || !target) return;
  event.preventDefault();
  event.stopPropagation();
  event.nativeEvent.stopImmediatePropagation();
  target.focus();
}

/**
 * Lists the units a file is reviewed in, under its row in the file tree.
 *
 * Each row names one changed symbol, how it changed, the branches there are to
 * follow in it, and whether it has been reviewed.
 */
export const ReviewUnitOutline = memo(function ReviewUnitOutline({
  activeUnitId,
  indent,
  path,
  units,
  onSelect,
}: {
  activeUnitId?: string;
  /** Left padding of the file row, in pixels. */
  indent: number;
  path: string;
  units: readonly OutlineUnit[];
  onSelect: (unitId: string) => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const rows = outlineRows(units);
  // A mark on every row of a new file would only repeat what the file says.
  const mixed = new Set(units.map(({ changeType }) => changeType)).size > 1;
  const activeIndex = rows.findIndex(({ unit }) => unit.id === activeUnitId);
  const shown =
    expanded || activeIndex >= INITIAL_ROWS || rows.length <= INITIAL_ROWS + 1
      ? rows
      : rows.slice(0, INITIAL_ROWS);
  return (
    <ul
      aria-label={`Changed units in ${path}`}
      onKeyDown={handleOutlineKeyDown}
      className="m-0 mt-0.5 list-none p-0"
      style={{ paddingLeft: `${indent + 9}px` }}
    >
      {shown.map(({ nested, unit }) => {
        const Icon = KIND_ICONS[unit.kind] ?? Braces;
        const change = mixed ? CHANGE_MARKS[unit.changeType] : undefined;
        const branches = unitBranchLabel(unit);
        const active = unit.id === activeUnitId;
        const reviewed = unit.status === "signed_off";
        const details = [
          change?.label,
          branches,
          reviewed
            ? "reviewed"
            : unit.status === "waiting"
              ? "waiting"
              : undefined,
        ].filter(Boolean);
        return (
          <li key={unit.id} className="border-l border-line">
            <button
              type="button"
              tabIndex={-1}
              aria-current={active ? "true" : undefined}
              aria-label={[unit.name, ...details].join(", ")}
              title={[unit.name, ...details].join(" · ")}
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => onSelect(unit.id)}
              className={cn(
                "flex h-6 w-full min-w-0 items-center gap-1.5 rounded-r-md pr-2 text-left transition focus-visible:outline-2 focus-visible:outline-cyan",
                nested ? "pl-5" : "pl-2",
                active
                  ? "bg-cyan/10 text-cloud"
                  : "text-mist hover:bg-surface-subtle hover:text-cloud",
              )}
            >
              <Icon
                className={cn(
                  "size-3 shrink-0",
                  active ? "text-cyan" : "text-fog",
                )}
                aria-hidden="true"
              />
              <span
                className={cn(
                  "min-w-0 truncate text-[10px]",
                  reviewed && !active && "text-fog",
                )}
              >
                {/* A row is too narrow for the owners in front of a name. */}
                {unit.name.split(" › ").at(-1)}
              </span>
              {change && (
                <span
                  aria-hidden="true"
                  className={cn("shrink-0 text-[10px]", change.className)}
                >
                  {change.mark}
                </span>
              )}
              <span
                aria-hidden="true"
                className="text-fog ml-auto flex shrink-0 items-center gap-1.5 text-[9px] tabular-nums"
              >
                {branches && (
                  <span className="flex items-center gap-0.5">
                    <GitBranch className="size-2.5" />
                    {Number.parseInt(branches, 10)}
                  </span>
                )}
                {reviewed ? (
                  <Check className="text-lime size-3" />
                ) : unit.status === "waiting" ? (
                  <Clock3 className="text-cyan size-3" />
                ) : null}
              </span>
            </button>
          </li>
        );
      })}
      {shown.length < rows.length && (
        <li className="border-l border-line">
          <button
            type="button"
            tabIndex={-1}
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => setExpanded(true)}
            className="text-cyan hover:bg-surface-subtle flex h-6 w-full items-center rounded-r-md pl-2 text-left text-[10px] transition focus-visible:outline-2 focus-visible:outline-cyan"
          >
            Show {rows.length - shown.length} more
          </button>
        </li>
      )}
    </ul>
  );
});
