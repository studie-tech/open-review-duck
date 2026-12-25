"use client";

import {
  Check,
  ChevronRight,
  Clock3,
  Copy,
  FileX2,
  LoaderCircle,
  Undo2,
} from "lucide-react";
import { type ReactNode, useEffect, useState } from "react";
import { toast } from "sonner";
import { Badge } from "~/components/ui/badge";
import {
  formatShortcut,
  type KeyboardShortcut,
} from "~/lib/keyboard-shortcuts";
import { countLabel } from "~/lib/plural";
import { formatReviewSourceBytes } from "~/lib/review-source-display";
import {
  sourceByteOffsetLine,
  sourceEndLine,
  sourceStartLine,
} from "~/lib/side-by-side-diff";
import { unitBranchLabel } from "~/lib/unit-complexity";
import { cn } from "~/lib/utils";
import type { RouterOutputs } from "~/trpc/react";

type WorkspaceUnit = RouterOutputs["review"]["workspace"]["units"][number];

/**
 * The unit fields a file card reads. The pull-request workspace and the
 * repository reader, which loads units one file at a time, both supply them.
 */
type ReviewUnit = Pick<
  WorkspaceUnit,
  | "id"
  | "path"
  | "kind"
  | "name"
  | "status"
  | "revisionState"
  | "signOffOrigin"
  | "changeType"
  | "complexity"
  | "language"
  | "changedLineCount"
  | "startLine"
  | "endLine"
  | "source"
  | "previousSource"
  | "previousStartByte"
  | "relatedRanges"
>;

type ReviewCardMemberState = {
  revisionState?: string;
  status: string;
};

/** Whether a card reads a diff or a whole file from a branch snapshot. */
export type ReviewSourceMode = "changes" | "snapshot";

/**
 * Counts the source lines a card's units cover. Units nest (a section and
 * its subsections, a class and its methods), so overlapping ranges count once.
 */
export function coveredLineCount(
  members: readonly { startLine: number; endLine: number }[],
) {
  const ranges = [...members].sort(
    (left, right) => left.startLine - right.startLine,
  );
  let total = 0;
  let coveredUntil = 0;
  for (const { startLine, endLine } of ranges) {
    const from = Math.max(startLine, coveredUntil + 1);
    if (endLine >= from) total += endLine - from + 1;
    coveredUntil = Math.max(coveredUntil, endLine);
  }
  return total;
}

/** Signed-off units start compact; a reviewer can still reopen any of them. */
export function reviewUnitStartsCollapsed(member: ReviewCardMemberState) {
  return member.status === "signed_off";
}

/**
 * Reports whether a file-card unit should hide its source lines.
 *
 * An explicit fold from the unit chevron wins. Simple units follow while the
 * reviewer keeps them folded. Visible conversations and
 * a file the reviewer just chose to inspect stay open. Otherwise signed-off
 * units start collapsed. Preserved sign-offs stay folded when their file is
 * selected; their own chevron or a visible conversation can reopen them.
 */
export function reviewUnitIsCollapsed(input: {
  hasVisibleConversation: boolean;
  inspected: boolean;
  override?: boolean;
  /** The reviewer keeps simple units folded, and this is one. */
  simpleFolded?: boolean;
  startsCollapsed: boolean;
  signOffOrigin?: string;
}) {
  if (input.override !== undefined) return input.override;
  if (input.simpleFolded && !input.hasVisibleConversation) return true;
  if (
    input.hasVisibleConversation ||
    (input.inspected && input.signOffOrigin !== "preserved")
  )
    return false;
  return input.startsCollapsed;
}

/**
 * Reports whether a file-card member still needs the reviewer's attention.
 *
 * Standing sign-off is done. Waiting is paused, not owed. A unit that
 * appeared or changed after a revision arrives as pending or changed, so it
 * stays outstanding until it has its own sign-off.
 */
function outstandingReviewCardMember(member: ReviewCardMemberState) {
  return member.status !== "signed_off" && member.status !== "waiting";
}

/** Reports whether every atomic unit in a file card has been signed off. */
export function reviewedFileCard(members: readonly ReviewCardMemberState[]) {
  return members.length > 0 && !members.some(outstandingReviewCardMember);
}

/**
 * Explains that the source below is the last revision, not surviving code.
 *
 * A deleted file still has to be reviewed, but painting it like a live module
 * hides the only fact that matters: nothing on this card lands in the merge.
 */
export function ReviewDeletedFileNotice() {
  return (
    <div
      role="status"
      className="flex items-start gap-2 border-t border-coral/20 bg-coral/[.07] px-3 py-2 font-sans"
    >
      <FileX2 className="text-coral mt-0.5 size-3.5 shrink-0" aria-hidden />
      <div className="min-w-0">
        <p className="text-coral text-[10px] font-semibold tracking-wide uppercase">
          This file is deleted
        </p>
        <p className="text-mist mt-0.5 text-[10px] leading-4">
          You are reviewing the last version on the base branch. It will not be
          in the merge.
        </p>
      </div>
    </div>
  );
}

/** Chooses the member a file card should open for the next review action. */
export function actionableReviewCardMember<
  Member extends ReviewCardMemberState,
>(members: readonly Member[]) {
  return members.find(outstandingReviewCardMember) ?? members[0];
}

/** Extracts the stored disjoint ranges for one side of a review concept. */
export function relatedReviewRanges(
  unit: Pick<ReviewUnit, "relatedRanges"> | undefined,
  side: "current" | "previous",
) {
  if (!unit?.relatedRanges?.length) return undefined;
  return unit.relatedRanges.flatMap((range) => {
    const startLine =
      side === "current" ? range.startLine : range.previousStartLine;
    const endLine = side === "current" ? range.endLine : range.previousEndLine;
    return startLine !== undefined && endLine !== undefined
      ? [{ startLine, endLine }]
      : [];
  });
}

/** Merges the disjoint source ranges reviewed by every unit in one file card. */
export function reviewCardRanges(
  members: readonly ReviewUnit[],
  side: "current" | "previous" = "current",
  previousFileSource?: string | null,
) {
  const ranges = members
    .flatMap((member) => {
      const related = relatedReviewRanges(member, side);
      if (related) return related;
      if (side === "previous") {
        if (!member.previousSource && member.changeType === "added") return [];
        const startLine =
          member.changeType === "deleted"
            ? member.startLine
            : member.previousSource && previousFileSource
              ? sourceByteOffsetLine(
                  previousFileSource,
                  member.previousStartByte,
                  sourceStartLine(
                    previousFileSource,
                    member.previousSource,
                    member.startLine,
                  ),
                )
              : member.startLine;
        return [
          {
            startLine,
            endLine: member.previousSource
              ? sourceEndLine(member.previousSource, startLine)
              : member.changeType === "deleted"
                ? member.endLine
                : startLine,
          },
        ];
      }
      return member.changeType === "deleted"
        ? []
        : [{ startLine: member.startLine, endLine: member.endLine }];
    })
    .sort(
      (left, right) =>
        left.startLine - right.startLine || left.endLine - right.endLine,
    );
  const merged: Array<{ startLine: number; endLine: number }> = [];
  for (const range of ranges) {
    const previous = merged.at(-1);
    if (previous && range.startLine <= previous.endLine + 1) {
      previous.endLine = Math.max(previous.endLine, range.endLine);
    } else {
      merged.push({ ...range });
    }
  }
  return merged;
}

/**
 * Copies a card-title file path without leaving the review.
 *
 * The path is truncated in the title, so a check replaces the icon once the
 * clipboard has it and a toast is not needed to confirm the click.
 */
export function CopyReviewPathButton({ path }: { path: string }) {
  return <CopyReviewTextButton text={path} kind="path" />;
}

/** Copies complete file text independently of source folding and selection. */
export function CopyReviewFileButton({ source }: { source?: string | null }) {
  return <CopyReviewTextButton text={source} kind="contents" />;
}

/** Shares clipboard feedback for the distinct path and file-content actions. */
function CopyReviewTextButton({
  text,
  kind,
}: {
  text?: string | null;
  kind: "path" | "contents";
}) {
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(false), 1_500);
    return () => window.clearTimeout(timer);
  }, [copied]);

  /** Puts the exact source text on the clipboard without affecting the card. */
  async function copy() {
    if (text == null) return;
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
    } catch {
      toast.error(`Could not copy the file ${kind}`);
    }
  }

  return (
    <button
      type="button"
      aria-label={copied ? `File ${kind} copied` : `Copy file ${kind}`}
      title={
        text == null
          ? "Full file contents are not available"
          : copied
            ? "Copied"
            : `Copy file ${kind}`
      }
      disabled={text == null}
      onClick={(event) => {
        event.stopPropagation();
        void copy();
      }}
      className={cn(
        "pointer-events-auto text-fog hover:text-mist grid shrink-0 place-items-center rounded transition hover:bg-surface-subtle focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-lime disabled:cursor-not-allowed disabled:opacity-40",
        kind === "path" ? "size-5" : "size-8",
      )}
    >
      {copied ? (
        <Check
          className={kind === "path" ? "size-3" : "size-3.5 text-lime"}
          aria-hidden="true"
        />
      ) : (
        <Copy
          className={kind === "path" ? "size-3" : "size-3.5"}
          aria-hidden="true"
        />
      )}
    </button>
  );
}

/**
 * Hides a detail of the selected card while its header is pinned above the
 * code of a narrow review pane, where every row it keeps is a row of code the
 * reader cannot see. The details return when the card scrolls back into place.
 */
export const PINNED_DETAIL = "@max-2xl/review-pane:in-data-stuck:hidden";

/** Path, copy control, and meta for a card title that must stay selectable. */
export function ReviewCardPathTitle({
  deleted = false,
  meta,
  onSelect,
  path,
  selectLabel,
  selected,
  subtitle,
}: {
  deleted?: boolean;
  meta: ReactNode;
  onSelect?: () => void;
  path: string;
  selectLabel: string;
  selected: boolean;
  subtitle: ReactNode;
}) {
  return (
    <div className="relative flex min-w-0 flex-1 flex-wrap items-center justify-between gap-x-3 gap-y-1.5 px-3 py-2 text-left">
      {!selected && (
        <button
          type="button"
          aria-label={selectLabel}
          onClick={onSelect}
          className="hover:bg-surface-subtle absolute inset-0 transition"
        />
      )}
      <span
        className={cn(
          // A 16rem basis keeps the path readable: the meta wraps onto its
          // own line before the path is squeezed to a few characters.
          "relative z-10 min-w-0 flex-[1_1_16rem]",
          !selected && "pointer-events-none",
        )}
      >
        <span className="flex min-w-0 items-center gap-1">
          <span
            className={cn(
              "min-w-0 truncate font-mono text-[10px]",
              deleted
                ? "text-coral/90 line-through decoration-coral/50"
                : "text-cloud",
            )}
          >
            {path}
          </span>
          <span className="pointer-events-auto">
            <CopyReviewPathButton path={path} />
          </span>
        </span>
        <span
          className={`text-fog mt-0.5 block truncate text-[9px] ${PINNED_DETAIL}`}
        >
          {subtitle}
        </span>
      </span>
      <span
        className={cn(
          "relative z-10 ml-auto flex max-w-full flex-wrap items-center justify-end gap-2 text-[9px]",
          !selected && "pointer-events-none",
        )}
      >
        {meta}
      </span>
    </div>
  );
}

/** Renders one file-card identity while preserving the atomic ledger beneath it. */
export function ReviewFileCardHeader({
  members,
  deleted = false,
  index,
  count,
  selected,
  actions,
  onSelect,
  itemLabel = "Card",
  expanded,
  onToggleExpanded,
  toggleExpandedShortcut,
  sourceBytes,
  fileSizeBytes,
  fileContents,
  onResumeWaiting,
  sourceMode = "changes",
}: {
  members: readonly ReviewUnit[];
  /** Whole-file status from the file manifest, independent of member deletions. */
  deleted?: boolean;
  index: number;
  count: number;
  selected: boolean;
  actions?: ReactNode;
  onSelect?: () => void;
  itemLabel?: "Card" | "File";
  expanded?: boolean;
  onToggleExpanded?: () => void;
  toggleExpandedShortcut?: KeyboardShortcut;
  sourceBytes?: number;
  fileSizeBytes?: number | null;
  fileContents?: string | null;
  onResumeWaiting?: () => void;
  /**
   * `changes` sizes the card by its changed lines, as a diff review does.
   * `snapshot` sizes it by its source lines, for a whole-file read where
   * nothing has necessarily changed.
   */
  sourceMode?: ReviewSourceMode;
}) {
  const first = members[0];
  if (!first) return null;
  const outstanding = members.filter(outstandingReviewCardMember).length;
  const waitingCount = members.filter(
    (member) => member.status === "waiting",
  ).length;
  const fullyReviewed = reviewedFileCard(members) && waitingCount === 0;
  const changedLines = members.reduce(
    (total, member) => total + member.changedLineCount,
    0,
  );
  const lineSummary =
    sourceMode === "snapshot"
      ? countLabel(coveredLineCount(members), "line")
      : countLabel(changedLines, "changed line");
  const itemName = itemLabel.toLowerCase();
  const fileName = first.path.split("/").at(-1) ?? first.path;
  const estimatedBytes = first.kind === "binary" ? undefined : sourceBytes;
  return (
    <div>
      <div
        className={cn(
          "flex items-stretch border-b",
          deleted
            ? selected
              ? "border-coral/25 bg-coral/[.08]"
              : "border-coral/20 bg-coral/[.04]"
            : selected
              ? "bg-lime/[.06] border-lime/25"
              : fullyReviewed
                ? "border-addition/25"
                : "border-line",
        )}
      >
        {onToggleExpanded && (
          <button
            type="button"
            aria-expanded={expanded}
            aria-label={`${expanded ? "Collapse" : "Expand"} ${fileName}`}
            title={
              toggleExpandedShortcut
                ? `${expanded ? "Collapse" : "Expand"} file (${formatShortcut(toggleExpandedShortcut).join(" then ")})`
                : undefined
            }
            onClick={onToggleExpanded}
            className="hover:bg-surface-subtle text-fog flex shrink-0 items-center px-2 transition"
          >
            <ChevronRight
              className={cn(
                "size-3.5 transition-transform",
                expanded && "rotate-90",
              )}
              aria-hidden
            />
          </button>
        )}
        <ReviewCardPathTitle
          deleted={deleted}
          path={first.path}
          selected={selected}
          onSelect={onSelect}
          selectLabel={`Select review ${itemName} for ${first.path}`}
          subtitle={
            deleted ? (
              <>
                Last version before removal ·{" "}
                {countLabel(members.length, "unit")} · {lineSummary}
                {itemLabel !== "File" && sourceBytes
                  ? ` · ${formatReviewSourceBytes(sourceBytes)}`
                  : null}
              </>
            ) : (
              <>
                Reviewing {members.length} individual{" "}
                {members.length === 1 ? "unit" : "units"} in this {itemName} ·{" "}
                {lineSummary}
                {itemLabel !== "File" && sourceBytes
                  ? ` · ${formatReviewSourceBytes(sourceBytes)}`
                  : null}
              </>
            )
          }
          meta={
            <>
              {actions && (
                <span className={`contents ${PINNED_DETAIL}`}>{actions}</span>
              )}
              {itemLabel === "File" && (
                <span
                  className={`text-fog pointer-events-auto whitespace-nowrap tabular-nums @max-md/review-pane:hidden ${PINNED_DETAIL}`}
                  title={
                    fileSizeBytes != null
                      ? `${deleted ? "Last version before removal" : "File size"}: ${fileSizeBytes.toLocaleString("en-US")} bytes`
                      : estimatedBytes !== undefined
                        ? "Estimated file size from review source"
                        : "File size is unavailable from the provider"
                  }
                >
                  {fileSizeBytes != null
                    ? formatReviewSourceBytes(fileSizeBytes)
                    : estimatedBytes !== undefined
                      ? `~${formatReviewSourceBytes(estimatedBytes)}`
                      : "Size unknown"}
                </span>
              )}
              <span className="text-fog">
                {itemLabel} {index + 1}/{count}
              </span>
              {deleted && (
                <span className="border-coral/30 bg-coral/10 text-coral flex items-center gap-1 rounded-full border px-2 py-0.5">
                  <FileX2 className="size-2.5" aria-hidden />
                  Deleted
                </span>
              )}
              {fullyReviewed && (
                <span className="border-addition/30 bg-addition/10 text-addition flex items-center gap-1 rounded-full border px-2 py-0.5">
                  <Check className="size-2.5" aria-hidden />
                  Reviewed
                </span>
              )}
              {selected &&
                (outstanding > 0 ? (
                  <span className="border-lime/25 bg-lime/10 text-lime rounded-full border px-2 py-0.5">
                    {outstanding} remaining
                  </span>
                ) : fullyReviewed ? (
                  <span className="border-lime/25 bg-lime/10 text-lime rounded-full border px-2 py-0.5">
                    Selected
                  </span>
                ) : onResumeWaiting ? (
                  <button
                    type="button"
                    aria-label="Resume waiting on this file"
                    title="Take back the wait and return this file to the review path"
                    onClick={onResumeWaiting}
                    className="border-lime/25 bg-lime/10 text-lime hover:bg-lime/15 flex items-center gap-1 rounded-full border px-2 py-0.5 transition"
                  >
                    <Clock3 className="size-2.5" aria-hidden />
                    Waiting
                  </button>
                ) : (
                  <span className="border-lime/25 bg-lime/10 text-lime flex items-center gap-1 rounded-full border px-2 py-0.5">
                    <Clock3 className="size-2.5" aria-hidden />
                    Waiting
                  </span>
                ))}
              <span className={`contents ${PINNED_DETAIL}`}>
                <CopyReviewFileButton
                  source={first.kind === "binary" ? undefined : fileContents}
                />
              </span>
            </>
          }
        />
      </div>
      {deleted ? <ReviewDeletedFileNotice /> : null}
    </div>
  );
}

/**
 * Labels one file-mode unit as a section in the source, not a separate card.
 *
 * A rule carrying the unit name and its line span makes each banner an
 * opener for the code that follows rather than a closer for the code above.
 */
export function ReviewFileUnitMarker({
  collapsed = false,
  current = false,
  member,
  relatedRange,
  onToggleReview,
  onStopWaiting,
  onToggleCollapsed,
  reviewActionDisabled = false,
  reviewActionPending = false,
  sourceMode = "changes",
}: {
  collapsed?: boolean;
  /** Marks the unit the next keyboard sign-off records. */
  current?: boolean;
  member: ReviewUnit;
  relatedRange?: { startLine: number; endLine: number };
  onToggleReview?: () => void;
  onStopWaiting?: () => void;
  onToggleCollapsed?: () => void;
  reviewActionDisabled?: boolean;
  reviewActionPending?: boolean;
  /** In a whole-file read only code updated since the last snapshot changed. */
  sourceMode?: ReviewSourceMode;
}) {
  const range = relatedRange ?? member;
  const showChangedLines =
    member.changedLineCount > 0 &&
    (sourceMode === "changes" || member.revisionState === "updated");
  const lineLabel =
    range.endLine > range.startLine
      ? `L${range.startLine}–${range.endLine}`
      : `L${range.startLine}`;
  const branches = unitBranchLabel(member);
  const details = (
    <span className="order-last flex basis-full items-center gap-2 pl-7 @lg:order-none @lg:basis-auto @lg:pl-0">
      <span className="text-fog shrink-0 font-mono text-[9px]">
        {lineLabel}
      </span>
      {relatedRange && (
        <span
          className="text-cyan shrink-0 text-[9px]"
          title={`Related code reviewed with ${member.name}`}
        >
          {sourceMode === "snapshot" ? "Related code" : "Related changes"}
        </span>
      )}
      {showChangedLines && (
        <span
          className="text-fog shrink-0 text-[9px]"
          title="Changes owned by this unit, including changes further down in its body"
        >
          {countLabel(member.changedLineCount, "changed line")}
        </span>
      )}
      {branches && (
        <span
          className="text-fog shrink-0 text-[9px]"
          title="Conditions, loops, cases and error handlers to follow in this unit"
        >
          {branches}
        </span>
      )}
    </span>
  );
  return (
    // The marker measures its own width, so narrow panes move the line range
    // and change counts under the name instead of squeezing the name away.
    <div
      data-review-unit-start={member.id}
      aria-current={current ? "true" : undefined}
      className="@container my-2 px-4"
    >
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1 font-sans">
        <span className="bg-cyan/45 h-px w-5 shrink-0" />
        {onToggleCollapsed ? (
          <button
            type="button"
            aria-expanded={!collapsed}
            aria-label={`${collapsed ? "Expand" : "Collapse"} ${member.name}`}
            title={`${collapsed ? "Expand" : "Collapse"} this review unit`}
            onClick={onToggleCollapsed}
            className="text-cloud hover:text-cyan flex min-w-0 items-center gap-1.5 overflow-hidden rounded-md px-1 py-0.5 transition hover:bg-cyan/[.06]"
          >
            <ChevronRight
              aria-hidden
              className={cn(
                "size-3 shrink-0 transition-transform",
                !collapsed && "rotate-90",
              )}
            />
            <span className="min-w-0 truncate text-[10px] font-medium">
              {member.name}
            </span>
          </button>
        ) : (
          <span className="text-cloud min-w-0 truncate text-[10px] font-medium">
            {member.name}
          </span>
        )}
        {details}
        <span className="h-px min-w-3 flex-1 bg-line" />
        {member.revisionState === "new" && (
          <Badge className="border-cyan/25 bg-cyan/10 text-cyan">New</Badge>
        )}
        {member.revisionState === "updated" && (
          <Badge className="border-amber-600/25 bg-amber-400/10 text-amber-800 dark:border-amber-300/20 dark:text-amber-200">
            Updated
          </Badge>
        )}
        {onToggleReview && (
          <button
            type="button"
            aria-label={
              reviewActionPending
                ? `Saving review for ${member.name}`
                : member.status === "signed_off"
                  ? `Mark ${member.name} as not reviewed`
                  : `Sign off ${member.name}`
            }
            title={
              member.status === "signed_off"
                ? "Mark this unit as not reviewed"
                : member.status === "waiting"
                  ? "Resume this unit before signing it off"
                  : "Sign off this unit"
            }
            disabled={reviewActionDisabled || reviewActionPending}
            onClick={onToggleReview}
            className={cn(
              "grid size-6 shrink-0 place-items-center rounded-md border border-line text-fog transition disabled:cursor-not-allowed disabled:opacity-45",
              member.status === "signed_off"
                ? "hover:border-coral/30 hover:bg-coral/[.07] hover:text-coral"
                : "hover:border-lime/30 hover:bg-lime/[.07] hover:text-lime",
              current && "border-lime/40 bg-lime/[.07] text-lime",
            )}
          >
            {reviewActionPending ? (
              <LoaderCircle className="size-3 animate-spin" aria-hidden />
            ) : member.status === "signed_off" ? (
              <Undo2 className="size-3" aria-hidden />
            ) : (
              <Check className="size-3" aria-hidden />
            )}
          </button>
        )}
        {member.status === "signed_off" ? (
          <Badge className="border-lime/25 bg-lime/10 text-lime whitespace-nowrap">
            <Check className="size-3" />
            {member.signOffOrigin === "preserved"
              ? "Reviewed earlier"
              : "Reviewed"}
          </Badge>
        ) : member.status === "waiting" ? (
          onStopWaiting ? (
            <button
              type="button"
              aria-label={`Resume waiting on ${member.name}`}
              title="Take back the wait and return this unit to the review path"
              onClick={onStopWaiting}
              className="border-cyan/25 bg-cyan/10 text-cyan hover:bg-cyan/15 inline-flex items-center gap-1 rounded-lg border px-2.5 py-1 text-[11px] font-medium transition"
            >
              <Clock3 className="size-3" />
              Waiting
            </button>
          ) : (
            <Badge className="border-cyan/25 bg-cyan/10 text-cyan">
              <Clock3 className="size-3" />
              Waiting
            </Badge>
          )
        ) : (
          <Badge className="whitespace-nowrap">Not reviewed</Badge>
        )}
      </div>
    </div>
  );
}
