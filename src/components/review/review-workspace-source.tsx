"use client";

import {
  ArrowUpFromLine,
  ChevronDown,
  Columns2,
  FileCode2,
  FoldVertical,
} from "lucide-react";
import {
  Fragment,
  memo,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { toast } from "sonner";
import { ShortcutHint } from "~/components/command-center";
import { Button } from "~/components/ui/button";
import type { KeyboardShortcut } from "~/lib/keyboard-shortcuts";
import { countLabel } from "~/lib/plural";
import type { MarkdownReviewView } from "~/lib/review-files";
import {
  formatReviewSourceBytes,
  isHeavyReviewSource,
  isReviewPreviewFile,
  reviewFileCardStartsExpanded,
  reviewSourceByteLength,
  reviewSourceKindLabel,
} from "~/lib/review-source-display";
import { currentChangedLineIndexes } from "~/lib/side-by-side-diff";
import { useHighlightedSource } from "~/lib/syntax-highlighting";
import { SIMPLE_UNIT_MAX_LINES } from "~/lib/unit-complexity";
import { cn } from "~/lib/utils";
import type { RouterOutputs } from "~/trpc/react";
import { HighlightedTokens } from "./highlighted-tokens";
import {
  ReviewFileCardHeader,
  ReviewFileUnitMarker,
  reviewCardRanges,
  reviewedFileCard,
} from "./review-file-card";
import { ReviewBinaryPreview } from "./review-image-preview";
import {
  type ReviewLineCommentMarker,
  ReviewLineCommentMarkers,
  reviewLineCommentMarkersBySide,
} from "./review-line-comment-markers";
import { ReviewDiffWithLineHistory } from "./review-line-history";
import {
  SideBySideUnitDiff,
  type SideBySideUnitDiffProps,
} from "./review-workspace-diff";
import { ReviewDocumentPreview } from "./review-workspace-markdown";
import {
  SourceLineWindow,
  WORKSPACE_SOURCE_ROW_HEIGHT_PX,
} from "./source-line-window";

type WorkspaceData = RouterOutputs["review"]["workspace"];
type ReviewUnit = WorkspaceData["units"][number];

/**
 * Orders a concept's members by what the reviewer still owes.
 *
 * Members are read in dependency order, which the signed-off ones no longer
 * take part in: they hold that order among themselves but sit below the work
 * that remains, so a part-reviewed concept opens on what is left.
 */
export function conceptMembersInReadingOrder<Member extends { status: string }>(
  members: readonly Member[],
) {
  return [...members].sort(
    (left, right) =>
      Number(left.status === "signed_off") -
      Number(right.status === "signed_off"),
  );
}

/** Groups one concept's atomic members into file-sized reading cards. */
export function conceptFileCardsInReadingOrder<Member extends { path: string }>(
  members: readonly Member[],
) {
  const cards: Array<{ path: string; members: Member[] }> = [];
  const cardByPath = new Map<string, (typeof cards)[number]>();
  for (const member of members) {
    const existing = cardByPath.get(member.path);
    if (existing) {
      existing.members.push(member);
      continue;
    }
    const card = { path: member.path, members: [member] };
    cards.push(card);
    cardByPath.set(member.path, card);
  }
  return cards;
}

/** Finds the atomic unit that owns a line shown inside a file card. */
export function reviewCardMemberForLine(
  members: readonly ReviewUnit[],
  line: number,
  side: "current" | "previous" = "current",
) {
  let owner: ReviewUnit | undefined;
  let ownerSize = Number.POSITIVE_INFINITY;
  for (const member of members) {
    for (const { startLine, endLine } of reviewCardRanges([member], side)) {
      if (line < startLine || line > endLine) continue;
      const size = endLine - startLine;
      if (
        size < ownerSize ||
        (size === ownerSize && member.stableKey < (owner?.stableKey ?? ""))
      ) {
        owner = member;
        ownerSize = size;
      }
    }
  }
  return owner;
}

/** Anchors enclosing unit labels to their own changes, past nested units. */
export function reviewCardUnitMarkerLines(
  members: readonly ReviewUnit[],
  changedLines: ReadonlySet<number>,
) {
  const markers = new Map(
    members.map((member) => [member.id, member.startLine]),
  );
  const enclosing = new Set(
    members
      .filter((parent) =>
        members.some(
          (child) =>
            child.id !== parent.id &&
            child.startLine >= parent.startLine &&
            child.endLine <= parent.endLine &&
            (child.startLine > parent.startLine ||
              child.endLine < parent.endLine),
        ),
      )
      .map(({ id }) => id),
  );
  if (enclosing.size === 0) return markers;
  const anchored = new Set<string>();
  for (const line of [...changedLines].sort((left, right) => left - right)) {
    const owner = reviewCardMemberForLine(members, line);
    if (!owner || !enclosing.has(owner.id) || anchored.has(owner.id)) continue;
    markers.set(owner.id, line);
    anchored.add(owner.id);
  }
  return markers;
}

/** Labels every owned related range as well as the declaration's main change. */
export function reviewCardUnitMarkers(
  members: readonly ReviewUnit[],
  changedLines: ReadonlySet<number>,
) {
  const primaryLines = reviewCardUnitMarkerLines(members, changedLines);
  const markers = new Map<
    number,
    Array<{
      member: ReviewUnit;
      relatedRange?: { startLine: number; endLine: number };
    }>
  >();
  for (const member of members) {
    const primaryLine = primaryLines.get(member.id) ?? member.startLine;
    const primary = markers.get(primaryLine) ?? [];
    primary.push({ member });
    markers.set(primaryLine, primary);
    for (const range of reviewCardRanges(
      [member],
      member.changeType === "deleted" ? "previous" : "current",
    )) {
      if (
        range.startLine <= member.startLine &&
        range.endLine >= member.startLine
      )
        continue;
      if (range.startLine === primaryLine) continue;
      // Shared imports have one displayed owner, matching comment and fold ownership.
      if (
        reviewCardMemberForLine(
          members,
          range.startLine,
          member.changeType === "deleted" ? "previous" : "current",
        )?.id !== member.id
      )
        continue;
      const related = markers.get(range.startLine) ?? [];
      related.push({ member, relatedRange: range });
      markers.set(range.startLine, related);
    }
  }
  return markers;
}

/**
 * Replaces mounted source on a folded file card.
 *
 * The highlighter is a hook, so a collapsed card must not render the body
 * that calls it. This placeholder is what the reviewer uses to open it again.
 */
export function ReviewFileCardSourcePlaceholder({
  deleted = false,
  framed = false,
  itemLabel = "file",
  language,
  lineCount,
  onShow,
  path,
  reviewed,
  sourceBytes,
  shortcut,
}: {
  deleted?: boolean;
  framed?: boolean;
  itemLabel?: "card" | "file";
  language?: string;
  lineCount: number;
  onShow: () => void;
  path?: string;
  reviewed: boolean;
  sourceBytes?: number;
  shortcut?: KeyboardShortcut;
}) {
  const kind = reviewSourceKindLabel({ language, path });
  return (
    <div
      className={cn(
        "flex items-center justify-between gap-3 px-4 py-3 font-sans",
        framed && "rounded-b-xl border-x border-b bg-code",
        framed && (deleted ? "border-coral/25" : "border-line"),
      )}
    >
      <div className="min-w-0">
        <p className="text-cloud text-[11px] font-medium">
          {lineCount.toLocaleString("en-US")}{" "}
          {lineCount === 1 ? "line" : "lines"} of {kind} hidden
        </p>
        <p className="text-fog mt-0.5 text-[10px]">
          {deleted
            ? "This file is deleted. Open the last version if you need another look."
            : reviewed
              ? "Folded after review. Open it again if you need another look."
              : "Hidden so the review stays responsive."}
          {sourceBytes ? ` · ${formatReviewSourceBytes(sourceBytes)}` : null}
        </p>
      </div>
      <button
        type="button"
        onClick={onShow}
        className="text-cyan hover:border-cyan/25 hover:bg-cyan/[.05] flex shrink-0 items-center gap-1.5 rounded-full border border-line px-3 py-1.5 text-[9px] transition"
      >
        Show {itemLabel}
        {shortcut && <ShortcutHint shortcut={shortcut} />}
      </button>
    </div>
  );
}

/** Preserves atomic line numbers when a full file is not available yet. */
function ReviewConceptFileCardFallbackMember({
  deleted = false,
  member,
  onCommentLine,
}: {
  deleted?: boolean;
  member: ReviewUnit;
  onCommentLine?: (unitId: string, line: number) => void;
}) {
  const lines = useHighlightedSource(member.source, member.language);
  return (
    <div className="border-b border-line/60 last:border-b-0">
      <ReviewFileUnitMarker member={member} />
      <SourceLineWindow
        items={lines}
        rowHeight={WORKSPACE_SOURCE_ROW_HEIGHT_PX}
        startLine={member.startLine}
        renderLine={(line, lineNumber) => {
          const owner = reviewCardMemberForLine([member], lineNumber);
          return (
            <div
              key={`${member.id}-${lineNumber}`}
              className={cn(
                "group grid grid-cols-[55px_1fr] px-3 hover:bg-surface-subtle",
                !owner && "bg-surface-subtle/15 opacity-45 hover:opacity-75",
                owner &&
                  (deleted
                    ? "border-l-2 border-l-coral/40 bg-coral/[.08] hover:bg-coral/[.12]"
                    : "border-l-2 border-l-cyan/30 bg-cyan/[.012]"),
              )}
            >
              {owner && onCommentLine ? (
                <button
                  type="button"
                  aria-label={`Open actions for line ${lineNumber} of ${member.name}`}
                  onClick={() => onCommentLine(member.id, lineNumber)}
                  className="hover:text-cyan text-fog flex items-start justify-end pr-3 text-right transition select-none"
                >
                  <span>{lineNumber}</span>
                </button>
              ) : (
                <span className="text-fog flex items-start justify-end pr-3 text-right select-none">
                  {lineNumber}
                </span>
              )}
              <pre
                className={cn(
                  "syntax-code overflow-visible text-cloud",
                  deleted &&
                    owner &&
                    "text-cloud/80 line-through decoration-coral/35",
                )}
              >
                <HighlightedTokens tokens={line.tokens} />
              </pre>
            </div>
          );
        }}
      />
    </div>
  );
}

/**
 * Renders highlighted source for one neighboring file card.
 *
 * Kept in its own component so a collapsed preview never calls the
 * highlighter hook — the same reason concept member bodies are split out.
 */
function ReviewConceptFileCardSource({
  deleted,
  fileSource,
  members,
  onCommentLine,
  onOpenLineComment,
  rightLineCommentMarkers,
}: {
  deleted: boolean;
  fileSource: string;
  members: readonly ReviewUnit[];
  onCommentLine?: (unitId: string, line: number) => void;
  onOpenLineComment?: (threadExternalId: string) => void;
  rightLineCommentMarkers?: ReadonlyMap<
    number,
    readonly ReviewLineCommentMarker[]
  >;
}) {
  const ranges = useMemo(() => reviewCardRanges(members), [members]);
  const startLine = ranges.at(0)?.startLine ?? 1;
  const endLine = ranges.at(-1)?.endLine ?? startLine;
  const source = useMemo(
    () =>
      fileSource
        .split("\n")
        .slice(startLine - 1, endLine)
        .join("\n"),
    [endLine, fileSource, startLine],
  );
  const unitMarkers = useMemo(
    () => reviewCardUnitMarkers(members, new Set()),
    [members],
  );
  const first = members[0];
  const lines = useHighlightedSource(source, first?.language ?? "text");
  // Use the same smallest-range ownership as the active card, indexed once.
  const ownerByLine = useMemo(() => {
    const owners = new Map<number, ReviewUnit>();
    const ownedRanges = members
      .flatMap((member) =>
        reviewCardRanges([member]).map((range) => ({ member, ...range })),
      )
      .sort(
        (left, right) =>
          left.endLine - left.startLine - (right.endLine - right.startLine) ||
          left.member.stableKey.localeCompare(right.member.stableKey),
      );
    for (const { member, startLine, endLine } of ownedRanges) {
      for (let line = startLine; line <= endLine; line += 1) {
        if (!owners.has(line)) owners.set(line, member);
      }
    }
    return owners;
  }, [members]);
  if (first?.kind === "binary") {
    return <ReviewBinaryPreview path={first.path} unitId={first.id} />;
  }
  return (
    <div className="overflow-x-auto py-2">
      {fileSource ? (
        <SourceLineWindow
          items={lines}
          rowHeight={WORKSPACE_SOURCE_ROW_HEIGHT_PX}
          startLine={startLine}
          renderLine={(line, lineNumber) => {
            const owner = ownerByLine.get(lineNumber);
            const markers = rightLineCommentMarkers?.get(lineNumber);
            return (
              <Fragment key={`${members[0]?.id}-${lineNumber}`}>
                {(unitMarkers.get(lineNumber) ?? []).map(
                  ({ member, relatedRange }) => (
                    <ReviewFileUnitMarker
                      key={member.id}
                      member={member}
                      relatedRange={relatedRange}
                    />
                  ),
                )}
                <div
                  key={`${members[0]?.id}-${lineNumber}`}
                  className={cn(
                    "group relative grid grid-cols-[55px_1fr] px-3 hover:bg-surface-subtle",
                    !owner &&
                      "bg-surface-subtle/15 opacity-45 hover:opacity-75",
                    owner &&
                      (deleted
                        ? "border-l-2 border-l-coral/40 bg-coral/[.08] hover:bg-coral/[.12]"
                        : "border-l-2 border-l-cyan/30 bg-cyan/[.012]"),
                  )}
                >
                  {markers && onOpenLineComment ? (
                    <div className="absolute top-1/2 left-1 z-10 -translate-y-1/2">
                      <ReviewLineCommentMarkers
                        markers={markers}
                        onOpen={onOpenLineComment}
                      />
                    </div>
                  ) : null}
                  {owner && onCommentLine ? (
                    <button
                      type="button"
                      aria-label={`Open actions for line ${lineNumber} of ${owner.name}`}
                      onClick={() => onCommentLine(owner.id, lineNumber)}
                      className="hover:text-cyan text-fog flex items-start justify-end pr-3 text-right transition select-none"
                    >
                      <span>{lineNumber}</span>
                    </button>
                  ) : (
                    <span className="text-fog flex items-start justify-end pr-3 text-right select-none">
                      {lineNumber}
                    </span>
                  )}
                  <pre
                    className={cn(
                      "syntax-code overflow-visible text-cloud",
                      deleted &&
                        owner &&
                        "text-cloud/80 line-through decoration-coral/35",
                    )}
                  >
                    <HighlightedTokens tokens={line.tokens} />
                  </pre>
                </div>
              </Fragment>
            );
          }}
        />
      ) : (
        members.map((member) => (
          <ReviewConceptFileCardFallbackMember
            key={member.id}
            deleted={deleted}
            member={member}
            onCommentLine={onCommentLine}
          />
        ))
      )}
    </div>
  );
}

/**
 * Uses commit history on a neighbor card only when the card knows its pull request.
 *
 * Tests and callers without that id keep the plain diff, so they do not ask
 * the provider for commits.
 */
function ReviewConceptFileDiff({
  path,
  pullRequestId,
  ...diff
}: SideBySideUnitDiffProps & { path: string; pullRequestId?: string }) {
  if (!pullRequestId) return <SideBySideUnitDiff {...diff} />;
  return (
    <ReviewDiffWithLineHistory
      path={path}
      pullRequestId={pullRequestId}
      {...diff}
    />
  );
}

/**
 * Neighbor file card that uses the same source body as the selected card.
 *
 * Dozens stay mounted around the open file, so a card renders again only when
 * its own members, source or presentation change.
 */
export const ReviewConceptFileCardPreview = memo(function FileCardPreview({
  members,
  deleted = false,
  index,
  count,
  fileSource,
  sourceAvailable = true,
  previousFileSource = "",
  diffVisible = true,
  ignoreWhitespace = false,
  movedLines,
  onSelect,
  onCommentLine,
  onOpenLineComment,
  commentThreads,
  itemLabel = "Card",
  sourceBytes,
  fileSizeBytes,
  markdownView = "preview",
  onSourceNeeded,
  onSourceVisible,
  pullRequestId,
}: {
  members: readonly ReviewUnit[];
  /** Whole-file status from the file manifest, independent of member deletions. */
  deleted?: boolean;
  index: number;
  count: number;
  fileSource: string;
  sourceAvailable?: boolean;
  previousFileSource?: string;
  diffVisible?: boolean;
  ignoreWhitespace?: boolean;
  movedLines?: SideBySideUnitDiffProps["movedLines"];
  onSelect: (members: readonly ReviewUnit[]) => void;
  onCommentLine?: (unitId: string, line: number) => void;
  onOpenLineComment?: (threadExternalId: string) => void;
  commentThreads?: Parameters<typeof reviewLineCommentMarkersBySide>[0];
  itemLabel?: "Card" | "File";
  sourceBytes?: number;
  fileSizeBytes?: number | null;
  markdownView?: MarkdownReviewView;
  onSourceNeeded?: (path: string, priority: "preview") => Promise<unknown>;
  onSourceVisible?: (path: string) => (() => void) | undefined;
  pullRequestId?: string;
}) {
  const first = members[0];
  const articleRef = useRef<HTMLElement>(null);
  const previousCommentMembers = useMemo(
    () => members.filter((member) => member.changeType === "deleted"),
    [members],
  );
  const bodyRef = useRef<HTMLDivElement>(null);
  const placeholderHeight = useRef<number | undefined>(undefined);
  const [nearViewport, setNearViewport] = useState(!onSourceNeeded);
  useEffect(() => {
    const element = articleRef.current;
    if (!element) return;
    if (typeof IntersectionObserver === "undefined") {
      setNearViewport(true);
      return;
    }
    const observer = new IntersectionObserver(
      ([entry]) => {
        if (!entry?.isIntersecting && bodyRef.current) {
          placeholderHeight.current =
            bodyRef.current.getBoundingClientRect().height;
        }
        setNearViewport(Boolean(entry?.isIntersecting));
      },
      { root: element.closest("[data-code-scroll-pane]"), rootMargin: "600px" },
    );
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  const changedLines = useMemo(
    () =>
      new Set(
        [...currentChangedLineIndexes(previousFileSource, fileSource)].map(
          (index) => index + 1,
        ),
      ),
    [previousFileSource, fileSource],
  );
  const unitMarkers = useMemo(
    () => reviewCardUnitMarkers(members, changedLines),
    [members, changedLines],
  );
  const markerLines = useMemo(() => new Set(unitMarkers.keys()), [unitMarkers]);
  const lineCommentMarkers = useMemo(
    () => reviewLineCommentMarkersBySide(commentThreads ?? []),
    [commentThreads],
  );
  const currentRanges = useMemo(
    () => reviewCardRanges(members, "current"),
    [members],
  );
  const previousRanges = useMemo(
    () => reviewCardRanges(members, "previous", previousFileSource),
    [members, previousFileSource],
  );
  const startLine = currentRanges.at(0)?.startLine ?? 1;
  const endLine = currentRanges.at(-1)?.endLine ?? startLine;
  const lineCount = endLine - startLine + 1;
  const changedLineCount = members.reduce(
    (total, member) => total + member.changedLineCount,
    0,
  );
  const reviewed = reviewedFileCard(members);
  const heavy = isHeavyReviewSource({
    changedLineCount,
    language: first?.language,
    path: first?.path,
    source: fileSource,
    sourceBytes: fileSizeBytes ?? sourceBytes,
  });
  const defaultExpanded = reviewFileCardStartsExpanded({ reviewed, heavy });
  const [initiallyExpanded] = useState(defaultExpanded);
  const [expandedOverride, setExpandedOverride] = useState<boolean>();
  // Late size metadata may fold the automatic preview. Explicit choices and
  // background review updates must not close a file the reviewer opened.
  const expanded = expandedOverride ?? (initiallyExpanded && !heavy);
  useEffect(() => {
    if (!nearViewport || !expanded || !first?.path) return;
    const release = onSourceVisible?.(first.path);
    void onSourceNeeded?.(first.path, "preview").catch(() => undefined);
    return release;
  }, [expanded, first?.path, nearViewport, onSourceNeeded, onSourceVisible]);
  const fileBytes =
    sourceBytes ?? reviewSourceByteLength({ source: fileSource });
  const previewableFile =
    first !== undefined &&
    first.kind !== "binary" &&
    isReviewPreviewFile({ language: first.language, path: first.path });
  const showDocumentPreview = previewableFile && markdownView === "preview";
  const canShowDiff =
    !showDocumentPreview &&
    diffVisible &&
    first?.kind !== "binary" &&
    Boolean(fileSource || previousFileSource);
  const allAdded = members.every((member) => member.changeType === "added");
  const allDeleted = members.every((member) => member.changeType === "deleted");
  return (
    <article
      ref={articleRef}
      data-review-viewer-file={first?.path}
      className={cn(
        "mx-4 overflow-hidden rounded-xl border",
        deleted
          ? "border-coral/30 bg-coral/[.04]"
          : reviewed
            ? "border-addition/30 bg-addition/10"
            : "border-line bg-surface/30",
      )}
    >
      <ReviewFileCardHeader
        members={members}
        deleted={deleted}
        index={index}
        count={count}
        selected={false}
        onSelect={() => onSelect(members)}
        itemLabel={itemLabel}
        expanded={expanded}
        onToggleExpanded={() => setExpandedOverride(!expanded)}
        sourceBytes={fileBytes}
        fileSizeBytes={fileSizeBytes}
        fileContents={
          sourceAvailable
            ? deleted
              ? previousFileSource || fileSource
              : fileSource
            : undefined
        }
      />
      <div ref={bodyRef}>
        {expanded && !nearViewport ? (
          <div
            aria-hidden="true"
            style={{
              height:
                placeholderHeight.current ??
                Math.min(600, Math.max(84, lineCount * 21)),
            }}
          />
        ) : expanded &&
          onSourceNeeded &&
          first?.kind !== "binary" &&
          !fileSource &&
          !previousFileSource ? (
          <div
            className="px-4 py-5 text-fog"
            style={{ minHeight: Math.min(600, Math.max(84, lineCount * 21)) }}
            role="status"
          >
            Loading source…
          </div>
        ) : expanded && showDocumentPreview && first ? (
          <ReviewDocumentPreview
            path={first.path}
            lineActions={
              fileSource || previousFileSource
                ? {
                    canCommentLine: (line, side) =>
                      Boolean(
                        onCommentLine &&
                          reviewCardMemberForLine(
                            members.filter((member) =>
                              side === "previous"
                                ? member.changeType === "deleted"
                                : member.changeType !== "deleted",
                            ),
                            line,
                            side,
                          ),
                      ),
                    onCommentLine: (line, side) => {
                      const owner = reviewCardMemberForLine(
                        members.filter((member) =>
                          side === "previous"
                            ? member.changeType === "deleted"
                            : member.changeType !== "deleted",
                        ),
                        line,
                        side,
                      );
                      if (owner) onCommentLine?.(owner.id, line);
                    },
                  }
                : undefined
            }
            currentSource={
              deleted
                ? ""
                : fileSource ||
                  members
                    .filter((member) => member.changeType !== "deleted")
                    .map((member) => member.source)
                    .join("\n\n")
            }
            previousSource={
              previousFileSource ||
              members
                .flatMap((member) =>
                  member.previousSource ? [member.previousSource] : [],
                )
                .join("\n\n")
            }
          />
        ) : expanded ? (
          canShowDiff && first ? (
            <ReviewConceptFileDiff
              ignoreWhitespace={ignoreWhitespace}
              movedLines={movedLines}
              pullRequestId={pullRequestId}
              path={first.path}
              previousSource={previousFileSource}
              currentSource={deleted ? "" : fileSource}
              language={first.language ?? "text"}
              previousStartLine={1}
              currentStartLine={1}
              previousFocusRanges={previousRanges}
              currentFocusRanges={currentRanges}
              previousFocusStartLine={
                allAdded ? null : previousRanges.at(0)?.startLine
              }
              previousFocusEndLine={
                allAdded ? null : previousRanges.at(-1)?.endLine
              }
              currentFocusStartLine={
                allDeleted ? null : currentRanges.at(0)?.startLine
              }
              currentFocusEndLine={
                allDeleted ? null : currentRanges.at(-1)?.endLine
              }
              onSelectReviewLine={(line, side) => {
                const owner = reviewCardMemberForLine(
                  side === "previous" ? previousCommentMembers : members,
                  line,
                  side,
                );
                if (
                  owner &&
                  (side !== "previous" || owner.changeType === "deleted")
                ) {
                  onCommentLine?.(owner.id, line);
                }
              }}
              canSelectPreviousLine={(line) =>
                reviewCardMemberForLine(
                  previousCommentMembers,
                  line,
                  "previous",
                ) !== undefined
              }
              leftLineCommentMarkers={lineCommentMarkers.left}
              rightLineCommentMarkers={lineCommentMarkers.right}
              onOpenLineComment={onOpenLineComment}
              unitMarkerLines={markerLines}
              renderBeforeLine={(line) =>
                (unitMarkers.get(line) ?? []).map(
                  ({ member, relatedRange }) => (
                    <ReviewFileUnitMarker
                      key={member.id}
                      member={member}
                      relatedRange={relatedRange}
                    />
                  ),
                )
              }
              emitReviewLineAnchors={false}
              className="rounded-none border-0"
            />
          ) : (
            <ReviewConceptFileCardSource
              deleted={deleted}
              fileSource={fileSource}
              members={members}
              onCommentLine={onCommentLine}
              onOpenLineComment={onOpenLineComment}
              rightLineCommentMarkers={lineCommentMarkers.right}
            />
          )
        ) : (
          <ReviewFileCardSourcePlaceholder
            deleted={deleted}
            itemLabel={itemLabel === "File" ? "file" : "card"}
            language={first?.language}
            lineCount={lineCount}
            onShow={() => setExpandedOverride(true)}
            path={first?.path}
            reviewed={reviewed}
            sourceBytes={fileBytes}
          />
        )}
      </div>
    </article>
  );
});

/** Keeps optional file context scoped to the review unit it explains. */
export function ReviewUnitViewOptions({
  importsVisible,
  fullFileVisible,
  importsDisabled = false,
  fullFileDisabled = false,
  simpleUnitCount = 0,
  simpleUnitsFolded = false,
  onToggleImports,
  onToggleFullFile,
  onToggleSimpleUnits,
}: {
  importsVisible: boolean;
  fullFileVisible: boolean;
  importsDisabled?: boolean;
  fullFileDisabled?: boolean;
  /** How many units of the file are short and run straight through. */
  simpleUnitCount?: number;
  simpleUnitsFolded?: boolean;
  onToggleImports: () => void;
  onToggleFullFile: () => void;
  onToggleSimpleUnits?: () => void;
}) {
  return (
    <span className="flex items-center gap-1 font-sans">
      {onToggleSimpleUnits && simpleUnitCount > 0 && (
        <button
          type="button"
          aria-pressed={simpleUnitsFolded}
          aria-label={`Fold ${countLabel(simpleUnitCount, "simple unit")}`}
          title={`Fold units with at most ${SIMPLE_UNIT_MAX_LINES} changed lines and no branches, in every file`}
          onClick={onToggleSimpleUnits}
          className={cn(
            "flex h-6 items-center gap-1 rounded-md border px-1.5 text-[9px] transition",
            simpleUnitsFolded
              ? "border-cyan/35 bg-cyan/10 text-cyan"
              : "border-line text-fog hover:border-cyan/25 hover:text-cyan",
          )}
        >
          <FoldVertical className="size-3" aria-hidden="true" />
          <span className="hidden xl:inline">Fold simple</span>
          <span className="tabular-nums">{simpleUnitCount}</span>
        </button>
      )}
      <button
        type="button"
        aria-pressed={importsVisible}
        aria-label="Show imports for this unit"
        title="Show imports declared elsewhere in this file"
        disabled={importsDisabled}
        onClick={onToggleImports}
        className={cn(
          "flex h-6 items-center gap-1 rounded-md border px-1.5 text-[9px] transition disabled:cursor-not-allowed disabled:opacity-35",
          importsVisible
            ? "border-cyan/35 bg-cyan/10 text-cyan"
            : "border-line text-fog hover:border-cyan/25 hover:text-cyan",
        )}
      >
        <ArrowUpFromLine className="size-3" aria-hidden="true" />
        <span className="hidden xl:inline">Imports</span>
      </button>
      <button
        type="button"
        aria-pressed={fullFileVisible}
        aria-label="Show the full file for this unit"
        title="Show the complete file instead of the focused unit"
        disabled={fullFileDisabled}
        onClick={onToggleFullFile}
        className={cn(
          "flex h-6 items-center gap-1 rounded-md border px-1.5 text-[9px] transition disabled:cursor-not-allowed disabled:opacity-35",
          fullFileVisible
            ? "border-cyan/35 bg-cyan/10 text-cyan"
            : "border-line text-fog hover:border-cyan/25 hover:text-cyan",
        )}
      >
        <FileCode2 className="size-3" aria-hidden="true" />
        <span className="hidden xl:inline">Full file</span>
      </button>
    </span>
  );
}

/** Tests a line against disjoint ranges or a unit's contiguous bounds. */
export function lineWithinReviewRanges(
  line: number,
  ranges: Array<{ startLine: number; endLine: number }> | undefined,
  fallbackStart: number,
  fallbackEnd: number,
) {
  return ranges
    ? ranges.some(
        ({ startLine, endLine }) => line >= startLine && line <= endLine,
      )
    : line >= fallbackStart && line <= fallbackEnd;
}

/**
 * Steps a line picker to the next line a provider comment can anchor to.
 *
 * A disjoint unit prints the lines between its ranges but owns none of them,
 * so moving by one would park the picker on a line that answers a selection
 * with nothing. The current line is held when the scope has nothing further
 * in that direction.
 */
export function nextAnchorableLine(
  current: number,
  direction: -1 | 1,
  ranges: Array<{ startLine: number; endLine: number }> | undefined,
  scopeStart: number,
  scopeEnd: number,
) {
  for (
    let line = current + direction;
    line >= scopeStart && line <= scopeEnd;
    line += direction
  ) {
    if (lineWithinReviewRanges(line, ranges, scopeStart, scopeEnd)) return line;
  }
  return current;
}

export interface SplitAction {
  disabled?: boolean;
  description?: string;
  label: string;
  onSelect: () => void;
  shortcut: KeyboardShortcut;
}

/** Makes the two source representations explicit instead of hiding them in one icon. */
export function ReviewCodeViewSwitch({
  diffVisible,
  disabled = false,
  onChange,
}: {
  diffVisible: boolean;
  disabled?: boolean;
  onChange: (diffVisible: boolean) => void;
}) {
  return (
    <fieldset
      disabled={disabled}
      className="flex h-8 shrink-0 items-center rounded-lg border border-line bg-surface/25 p-0.5 disabled:opacity-50"
    >
      <legend className="sr-only">Code view</legend>
      <button
        type="button"
        aria-pressed={!diffVisible}
        aria-label="Focus view"
        title="Focus view: read the pull-request source with supporting imports and surrounding lines"
        onClick={() => onChange(false)}
        className={cn(
          "flex h-6 items-center gap-1.5 rounded-md px-2 text-[10px] transition",
          !diffVisible
            ? "bg-cyan/15 text-cyan shadow-sm"
            : "text-mist hover:bg-surface-hover hover:text-cloud",
        )}
      >
        <FileCode2 className="size-3.5" aria-hidden="true" />
        <span className="hidden lg:inline">Focus</span>
      </button>
      <button
        type="button"
        aria-pressed={diffVisible}
        aria-label="Diff view"
        title="Diff view: compare the base and pull-request versions line by line"
        onClick={() => onChange(true)}
        className={cn(
          "flex h-6 items-center gap-1.5 rounded-md px-2 text-[10px] transition",
          diffVisible
            ? "bg-cyan/15 text-cyan shadow-sm"
            : "text-mist hover:bg-surface-hover hover:text-cloud",
        )}
      >
        <Columns2 className="size-3.5" aria-hidden="true" />
        <span className="hidden lg:inline">Diff</span>
      </button>
    </fieldset>
  );
}

export const REVISION_NOTICE_DISMISS_MS = 10_000;

/** Announces loaded revisions without resizing or moving the code viewport. */
export function ReviewRevisionLoadedNotice({
  children,
  onAcknowledge,
}: {
  children: ReactNode;
  onAcknowledge: () => void;
}) {
  const description = useRef(children);
  const acknowledge = useRef(onAcknowledge);
  acknowledge.current = onAcknowledge;
  useEffect(() => {
    let acknowledged = false;
    /** Records a revision once whether the toast expires or is dismissed. */
    const finish = () => {
      if (acknowledged) return;
      acknowledged = true;
      acknowledge.current();
    };
    const id = toast.info("Pull request updated", {
      description: description.current,
      duration: REVISION_NOTICE_DISMISS_MS,
      closeButton: true,
      onDismiss: finish,
      onAutoClose: finish,
    });
    return () => {
      // Unmounting is not the reviewer reading the notice. A newer revision
      // and React's development remount both unmount it, and Sonner reports
      // the programmatic dismissal through `onDismiss`, which would otherwise
      // mark a revision as seen before anyone saw it.
      acknowledged = true;
      toast.dismiss(id);
    };
  }, []);
  return null;
}

/**
 * Renders one action beside the wider one it belongs to.
 *
 * A review reads one unit at a time and lands on the concept only at the end,
 * so the wide action is wrong to press for most of a concept and right at the
 * end of it. Putting both under one control lets the button advertise the one
 * that fits where the reviewer is standing, while the other stays one click
 * away rather than behind a key nobody has met yet.
 */
export function SplitActionButton({
  primary,
  options,
  className,
  icon,
  label,
  mobileLabel,
  menuLabel,
  pending = false,
  variant = "primary",
}: {
  primary: SplitAction;
  options: SplitAction[];
  className?: string;
  icon: ReactNode;
  label: string;
  mobileLabel: string;
  menuLabel: string;
  pending?: boolean;
  variant?: "primary" | "secondary";
}) {
  const [open, setOpen] = useState(false);
  const container = useRef<HTMLDivElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const toggle = useRef<HTMLButtonElement>(null);

  /** Lists the items a keyboard can actually land on. */
  const reachableItems = useCallback(
    () => [
      ...(menu.current?.querySelectorAll<HTMLButtonElement>(
        '[role="menuitem"]:not(:disabled)',
      ) ?? []),
    ],
    [],
  );

  // The menu is drawn above the buttons that open it, so it also precedes them
  // in the DOM. Without moving focus into it, opening the menu would leave the
  // reviewer tabbing backwards to reach what they just asked for.
  useEffect(() => {
    if (!open) return;
    reachableItems()[0]?.focus();
  }, [open, reachableItems]);

  /** Closes the menu and hands focus back to the control that opened it. */
  const close = useCallback(() => {
    setOpen(false);
    toggle.current?.focus();
  }, []);

  useEffect(() => {
    if (!open) return;

    /** Closes the menu for a pointer that lands outside it. */
    function closeOnOutsidePointer(event: PointerEvent) {
      if (!container.current?.contains(event.target as Node)) setOpen(false);
    }

    /** Closes the menu without letting Escape reach the workspace. */
    function closeOnEscape(event: KeyboardEvent) {
      if (event.key !== "Escape") return;
      event.stopPropagation();
      close();
    }

    document.addEventListener("pointerdown", closeOnOutsidePointer);
    document.addEventListener("keydown", closeOnEscape, true);
    return () => {
      document.removeEventListener("pointerdown", closeOnOutsidePointer);
      document.removeEventListener("keydown", closeOnEscape, true);
    };
  }, [close, open]);

  /** Walks the arrow keys around the items, as a menu is expected to. */
  function moveThroughItems(event: ReactKeyboardEvent<HTMLDivElement>) {
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    event.preventDefault();
    const items = reachableItems();
    if (items.length === 0) return;
    const current = items.indexOf(document.activeElement as HTMLButtonElement);
    const step = event.key === "ArrowDown" ? 1 : -1;
    const next =
      current < 0 ? 0 : (current + step + items.length) % items.length;
    items[next]?.focus();
  }

  return (
    <div ref={container} className={cn("relative", className)}>
      {open && (
        <div
          ref={menu}
          role="menu"
          aria-label={menuLabel}
          onKeyDown={moveThroughItems}
          className="border-line bg-panel absolute right-0 bottom-full z-30 mb-2 w-72 overflow-hidden rounded-xl border p-1 shadow-xl"
        >
          {options.map((option) => (
            <button
              key={option.label}
              type="button"
              role="menuitem"
              disabled={option.disabled}
              onClick={() => {
                close();
                option.onSelect();
              }}
              className="hover:bg-surface-hover flex w-full items-center justify-between gap-3 rounded-lg px-3 py-2 text-left transition disabled:cursor-not-allowed disabled:opacity-45"
            >
              <span className="min-w-0">
                <span className="text-cloud block text-xs font-medium">
                  {option.label}
                </span>
                {option.description && (
                  <span className="text-fog mt-0.5 block text-[10px] leading-4">
                    {option.description}
                  </span>
                )}
              </span>
              <ShortcutHint shortcut={option.shortcut} className="shrink-0" />
            </button>
          ))}
        </div>
      )}
      <div className="flex items-stretch">
        <Button
          variant={variant}
          className="h-10 gap-2 rounded-r-none whitespace-nowrap px-3 sm:h-11 sm:px-4"
          onClick={primary.onSelect}
          disabled={primary.disabled || pending}
        >
          {icon}
          <span className="hidden sm:inline">{label}</span>
          <span className="sm:hidden">{mobileLabel}</span>
          {!pending && (
            <ShortcutHint
              shortcut={primary.shortcut}
              className="hidden sm:inline-flex"
            />
          )}
        </Button>
        <Button
          ref={toggle}
          variant={variant}
          aria-label={menuLabel}
          aria-haspopup="menu"
          aria-expanded={open}
          className="h-10 rounded-l-none border-l border-l-black/15 px-2 sm:h-11 dark:border-l-white/20"
          onClick={() => setOpen((current) => !current)}
          disabled={pending}
        >
          <ChevronDown
            className={cn(
              "size-3.5 transition-transform",
              open && "rotate-180",
            )}
            aria-hidden="true"
          />
        </Button>
      </div>
    </div>
  );
}
