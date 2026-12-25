"use client";

import {
  Check,
  ChevronDown,
  ChevronRight,
  CircleDot,
  Clock3,
  CornerDownRight,
  FileCode2,
  FileDiff,
  FileImage,
  FileX2,
  Folder,
  FolderOpen,
  FoldVertical,
  GitCompareArrows,
  List,
  UnfoldVertical,
} from "lucide-react";
import {
  type ComponentProps,
  type KeyboardEvent,
  memo,
  type MouseEvent as ReactMouseEvent,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  buildReviewFileTree,
  filterReviewFiles,
  flattenReviewFileTree,
  initialReviewFileTreeDirectoryPaths,
  outstandingReviewFileUnits,
  type ReviewFileEntry,
  type ReviewFileFilter,
  type ReviewFileTreeDirectory,
  type ReviewFileTreeMoves,
  type ReviewFileTreeNode,
  reviewFileTreeDirectoryPaths,
  reviewFolderAction,
  visibleReviewFileTreeItems,
} from "~/lib/review-files";
import { isPreviewableReviewImage } from "~/lib/review-images";
import { cn } from "~/lib/utils";
import { ReviewUnitOutline } from "./review-unit-outline";

/** The units of the open file, listed under its row. */
export type ReviewFileOutline = Pick<
  ComponentProps<typeof ReviewUnitOutline>,
  "activeUnitId" | "onSelect" | "units"
>;

/** Stable id for the focusable control of one tree row. */
function reviewFileTreeControlId(path: string) {
  return `review-file-tree-${encodeURIComponent(path)}`;
}

/** Folder paths that must be open for a file row to exist in the tree. */
function reviewFileAncestorPaths(path: string) {
  const segments = path.split("/");
  segments.pop();
  return segments.map((_, index) => segments.slice(0, index + 1).join("/"));
}

/**
 * Keeps a pointer click on a tree row from parking focus in the tree.
 *
 * The arrow keys walk the tree while it has keyboard focus. A reviewer who
 * clicks a file expects them to keep scrolling the code instead.
 */
function keepPointerFocusOnCode(event: ReactMouseEvent<HTMLElement>) {
  event.preventDefault();
  // A row may still hold focus from earlier keyboard use; release it too.
  const focused = document.activeElement;
  if (
    focused instanceof HTMLElement &&
    focused.closest("[data-review-file-path]")
  ) {
    focused.blur();
  }
}

/** Finds the folder node for a path among the rendered tree nodes. */
function findReviewDirectory(
  nodes: readonly ReviewFileTreeNode[],
  path: string,
): ReviewFileTreeDirectory | undefined {
  for (const node of nodes) {
    if (node.kind !== "directory") continue;
    if (node.path === path) return node;
    if (path.startsWith(`${node.path}/`)) {
      return findReviewDirectory(node.children, path);
    }
  }
  return undefined;
}

/**
 * The ways the changed-file list narrows.
 *
 * "Changed" only means something once a later revision exists, so it is
 * offered only while some file holds a unit that revision added or changed.
 */
const filters = [
  {
    id: "all" as const,
    icon: List,
    label: "All",
    title: "Every changed file in this pull request",
  },
  {
    id: "needs_review" as const,
    icon: CircleDot,
    label: "To review",
    title: "Files with units you have not signed off",
  },
  {
    id: "attention" as const,
    icon: GitCompareArrows,
    label: "Changed",
    title: "Files the latest revision added to or changed",
  },
];

/** Renders a folder decision separately from its expand/collapse button. */
function FolderReviewCheckbox({
  path,
  files,
  pendingFileIds,
  onToggle,
}: {
  path: string;
  files: ReviewFileEntry[];
  pendingFileIds?: ReadonlySet<string>;
  onToggle: (path: string, files: ReviewFileEntry[]) => void;
}) {
  const { reviewed, unitIds } = reviewFolderAction(files);
  const waiting = files.reduce((total, file) => total + file.waitingUnits, 0);
  const mixed =
    !reviewed &&
    files.some((file) => file.reviewedUnits + file.waitingUnits > 0);
  const pending = files.some((file) => pendingFileIds?.has(file.id));
  const count = unitIds.length;
  const action = reviewed ? "Return" : "Sign off";
  const label = `${action} ${count} review ${count === 1 ? "unit" : "units"} in folder ${path}`;
  const scope = "Includes nested folders and files matching this view.";
  const waitLabel =
    waiting > 0
      ? ` ${waiting} ${waiting === 1 ? "unit stays" : "units stay"} waiting for a response.`
      : "";
  const checkboxRef = useRef<HTMLInputElement>(null);
  // Native activation clears indeterminate even when waiting units keep the
  // folder mixed. Restore it on every render before assistive UI can observe it.
  useLayoutEffect(() => {
    if (checkboxRef.current) checkboxRef.current.indeterminate = mixed;
  });
  return (
    <label
      title={
        pending
          ? `Saving folder progress. ${scope}`
          : count === 0
            ? `No outstanding review units in this folder.${waitLabel}`
            : `${label}. ${scope}${waitLabel}`
      }
      className={cn(
        "relative grid size-5 shrink-0 place-items-center overflow-hidden rounded-md border transition has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-cyan has-[:focus-visible]:ring-offset-2 has-[:focus-visible]:ring-offset-panel",
        reviewed
          ? "border-lime bg-lime text-accent-foreground"
          : mixed
            ? "border-cyan/45 bg-cyan/10 text-cyan"
            : "border-line-strong bg-panel hover:border-cyan/45",
        (pending || count === 0) && "cursor-not-allowed opacity-55",
      )}
    >
      <input
        ref={checkboxRef}
        type="checkbox"
        checked={reviewed}
        aria-label={`${label}.${waitLabel}`}
        disabled={pending || count === 0}
        tabIndex={-1}
        onMouseDown={(event) => event.preventDefault()}
        onChange={() => onToggle(path, files)}
        className="sr-only"
      />
      {reviewed ? (
        <Check className="size-3" strokeWidth={3} />
      ) : mixed ? (
        <span className="h-0.5 w-2 rounded-full bg-current" />
      ) : null}
    </label>
  );
}

/** Renders the semantic checkbox for one changed file. */
function FileReviewCheckbox({
  file,
  pending,
  onToggle,
  onResumeWaiting,
}: {
  file: ReviewFileEntry;
  pending: boolean;
  onToggle: (file: ReviewFileEntry) => void;
  onResumeWaiting?: (file: ReviewFileEntry) => void;
}) {
  const checked = file.state === "reviewed";
  const waitingOnly = file.state === "waiting";
  const outstanding = outstandingReviewFileUnits(file).length;
  const mixed = file.state === "partial" || waitingOnly;
  const canResume = waitingOnly && Boolean(onResumeWaiting);
  const canSignOff = !checked && outstanding > 0;
  const disabled =
    file.totalUnits === 0 || (!checked && !canSignOff && !canResume);
  const action = checked ? "Return" : canResume ? "Resume" : "Sign off";
  const checkboxRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (checkboxRef.current) checkboxRef.current.indeterminate = mixed;
  }, [mixed]);
  const waitReason = file.waitingUnits
    ? ` ${file.waitingUnits} ${file.waitingUnits === 1 ? "unit is" : "units are"} waiting for a response.`
    : "";
  return (
    <label
      title={
        canResume
          ? `Resume ${file.waitingUnits} waiting ${file.waitingUnits === 1 ? "unit" : "units"}`
          : canSignOff && file.waitingUnits > 0
            ? `Sign off ${outstanding} outstanding ${outstanding === 1 ? "unit" : "units"}. ${file.waitingUnits} stay waiting.`
            : `${action} this file`
      }
      className={cn(
        // The control is visually hidden with `sr-only` (`position: absolute`).
        // Without a positioned clip on this label, that input is laid out
        // against the fixed workspace shell. Focusing it then scrolls that
        // `overflow: hidden` shell and shoves the whole review into the top
        // of the window.
        "relative grid size-5 shrink-0 place-items-center overflow-hidden rounded-md border transition",
        checked
          ? "border-lime bg-lime text-accent-foreground"
          : mixed
            ? "border-cyan/45 bg-cyan/10 text-cyan"
            : "border-line-strong bg-panel hover:border-cyan/45",
        disabled && "cursor-not-allowed opacity-55",
      )}
    >
      <input
        ref={checkboxRef}
        type="checkbox"
        checked={checked}
        aria-label={`${action} ${file.totalUnits} review ${file.totalUnits === 1 ? "unit" : "units"} in ${file.path}.${waitReason}`}
        disabled={disabled || pending}
        tabIndex={-1}
        onMouseDown={(event) => event.preventDefault()}
        onChange={() => {
          if (canResume) onResumeWaiting?.(file);
          else onToggle(file);
        }}
        className="sr-only"
      />
      {checked ? (
        <Check className="size-3" strokeWidth={3} />
      ) : waitingOnly ? (
        <Clock3 className="size-3" strokeWidth={2.5} />
      ) : mixed ? (
        <span className="h-0.5 w-2 rounded-full bg-current" />
      ) : null}
    </label>
  );
}

/**
 * Renders one file and its non-lossy review/revision state.
 *
 * A repository tree can hold thousands of rows, and opening or signing off a
 * file changes two of them, so a row renders again only when its own props do.
 */
const ReviewFileRow = memo(function ReviewFileRow({
  file,
  selected,
  pending,
  level,
  tabStop,
  outline,
  onSelect,
  onToggle,
  onResumeWaiting,
}: {
  file: ReviewFileEntry;
  selected: boolean;
  pending: boolean;
  level: number;
  tabStop: boolean;
  outline?: ReviewFileOutline;
  onSelect: (file: ReviewFileEntry) => void;
  onToggle: (file: ReviewFileEntry) => void;
  onResumeWaiting?: (file: ReviewFileEntry) => void;
}) {
  const name = file.path.split("/").at(-1) ?? file.path;
  const waitLabel = `${file.waitingUnits} waiting ${file.waitingUnits === 1 ? "unit" : "units"}`;
  const deleted = file.changeType === "deleted";
  const indent = 8 + Math.min(level, 7) * 12;
  return (
    <li
      data-review-file-path={file.path}
      aria-current={selected ? "page" : undefined}
      aria-label={`${file.path}${deleted ? ", deleted" : ""}, ${file.reviewedUnits} of ${file.totalUnits} review units reviewed`}
    >
      <div
        className={cn(
          "group flex min-w-0 items-center gap-2 rounded-lg py-1.5 pr-2 transition",
          selected
            ? deleted
              ? "bg-coral/[.08]"
              : "bg-cyan/[.075]"
            : "hover:bg-surface-subtle",
        )}
        style={{ paddingLeft: `${indent}px` }}
      >
        <FileReviewCheckbox
          file={file}
          pending={pending}
          onToggle={onToggle}
          onResumeWaiting={onResumeWaiting}
        />
        <button
          type="button"
          id={reviewFileTreeControlId(file.path)}
          tabIndex={tabStop ? 0 : -1}
          onMouseDown={keepPointerFocusOnCode}
          onClick={() => onSelect(file)}
          className="flex min-w-0 flex-1 items-center gap-1.5 rounded text-left focus-visible:outline-2 focus-visible:outline-cyan"
          title={deleted ? `${file.path} (deleted)` : file.path}
        >
          {deleted ? (
            <FileX2 className="text-coral size-3 shrink-0" />
          ) : isPreviewableReviewImage(file.path) ? (
            <FileImage className="text-fog size-3 shrink-0" />
          ) : file.isBinary ? (
            <FileCode2 className="text-fog size-3 shrink-0" />
          ) : (
            <FileDiff className="text-fog size-3 shrink-0" />
          )}
          <span
            className={cn(
              "min-w-0 flex-1 truncate font-mono text-[10px]",
              deleted
                ? "text-coral/90 line-through decoration-coral/40"
                : "text-cloud",
            )}
          >
            {name}
          </span>
          {deleted && (
            <span className="border-coral/25 bg-coral/10 text-coral shrink-0 rounded border px-1 py-px text-[8px] font-medium tracking-wide uppercase">
              Deleted
            </span>
          )}
          {file.waitingUnits > 0 && !onResumeWaiting && (
            <span className="text-cyan flex shrink-0 items-center gap-0.5 text-[8px]">
              <Clock3 className="size-2.5" />
              {file.waitingUnits}
            </span>
          )}
          {file.newUnits + file.updatedUnits > 0 && (
            <span className="text-cyan shrink-0 text-[8px]">
              {file.newUnits + file.updatedUnits}
            </span>
          )}
          {file.totalUnits > 0 && (
            <span className="text-fog shrink-0 text-[8px]">
              {file.reviewedUnits}/{file.totalUnits}
            </span>
          )}
        </button>
        {file.waitingUnits > 0 && onResumeWaiting && (
          <button
            type="button"
            aria-label={`Resume ${waitLabel} in ${file.path}`}
            title={`Resume ${waitLabel}`}
            disabled={pending}
            onClick={() => onResumeWaiting(file)}
            className="text-cyan hover:bg-cyan/10 flex shrink-0 items-center gap-0.5 rounded px-0.5 text-[8px] transition disabled:opacity-55"
          >
            <Clock3 className="size-2.5" />
            {file.waitingUnits}
          </button>
        )}
      </div>
      {outline && (
        <ReviewUnitOutline {...outline} indent={indent} path={file.path} />
      )}
    </li>
  );
});

/** The path of a moved file relative to the folder its row folds into. */
function pathWithinDirectory(path: string, directory: string | null) {
  return directory && path.startsWith(`${directory}/`)
    ? path.slice(directory.length + 1)
    : path;
}

/**
 * Renders the files a folder received by a move that changed nothing.
 *
 * The row says how many files only relocated and where they came from, so
 * the reviewer can trust the fold without opening it; opening it lists each
 * file beside its previous path as the ledger of what the fold covers.
 */
function ReviewMovesRow({
  node,
  open,
  level,
  tabStop,
  onExpandedChange,
}: {
  node: ReviewFileTreeMoves;
  open: boolean;
  level: number;
  tabStop: boolean;
  onExpandedChange: (path: string) => void;
}) {
  const count = node.files.length;
  const summary = `${count} ${count === 1 ? "file" : "files"} moved unchanged`;
  const origin =
    node.origin === null
      ? `${count === 1 ? "its" : "their"} previous ${count === 1 ? "path" : "paths"}`
      : `${node.origin}/`;
  return (
    <li data-review-file-path={node.path}>
      <button
        type="button"
        id={reviewFileTreeControlId(node.path)}
        tabIndex={tabStop ? 0 : -1}
        onMouseDown={keepPointerFocusOnCode}
        aria-expanded={open}
        aria-label={`${open ? "Collapse" : "Expand"} ${summary} from ${origin}`}
        title={`Moved from ${origin} with no line changed. Nothing here needs a sign-off.`}
        onClick={() => onExpandedChange(node.path)}
        className="text-fog hover:bg-surface-subtle flex w-full min-w-0 items-center gap-2 rounded-lg py-1.5 pr-2 text-left transition"
        style={{ paddingLeft: `${8 + Math.min(level, 7) * 12}px` }}
      >
        {open ? (
          <ChevronDown className="size-3 shrink-0" />
        ) : (
          <ChevronRight className="size-3 shrink-0" />
        )}
        <CornerDownRight className="size-3.5 shrink-0" />
        <span className="flex min-w-0 flex-1 flex-col font-mono">
          <span className="text-mist truncate text-[10px]">{summary}</span>
          {node.origin !== null && (
            <span className="truncate text-[9px] leading-3">
              from {node.origin}/
            </span>
          )}
        </span>
      </button>
      {open && (
        <ul
          aria-label={`Files moved unchanged into ${node.directory || "the repository root"}`}
          className="m-0 list-none p-0"
        >
          {node.files.map((file) => {
            const name = pathWithinDirectory(file.path, node.directory);
            const from = pathWithinDirectory(
              file.previousPath ?? "",
              node.origin,
            );
            return (
              <li
                key={file.path}
                title={`${file.previousPath} → ${file.path}`}
                className="text-fog flex min-w-0 items-center gap-1.5 py-1 pr-2 font-mono text-[10px]"
                style={{
                  paddingLeft: `${8 + Math.min(level + 1, 7) * 12}px`,
                }}
              >
                <FileDiff className="size-3 shrink-0 opacity-70" />
                <span className="text-mist min-w-0 shrink truncate">
                  {name}
                </span>
                {/* The same name under the shared origin says nothing the
                    row above has not; only a path that changed shape is
                    worth the reviewer's eye. */}
                {from !== name && (
                  <>
                    <span aria-hidden="true" className="shrink-0">
                      ←
                    </span>
                    <span className="min-w-0 flex-1 truncate">{from}</span>
                  </>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </li>
  );
}

/** Renders nested changed-file folders with aggregate progress. */
function ReviewFileTreeRows({
  nodes,
  level,
  selectedPath,
  tabStopPath,
  pendingFileIds,
  expanded,
  outline,
  onExpandedChange,
  onSelect,
  onToggle,
  onToggleFolder,
  onResumeWaiting,
}: {
  nodes: ReviewFileTreeNode[];
  level: number;
  selectedPath?: string;
  tabStopPath?: string;
  pendingFileIds?: ReadonlySet<string>;
  expanded: Set<string>;
  outline?: ReviewFileOutline;
  onExpandedChange: (path: string) => void;
  onSelect: (file: ReviewFileEntry) => void;
  onToggle: (file: ReviewFileEntry) => void;
  onToggleFolder?: (path: string, files: ReviewFileEntry[]) => void;
  onResumeWaiting?: (file: ReviewFileEntry) => void;
}) {
  return nodes.map((node) => {
    if (node.kind === "file") {
      return (
        <ReviewFileRow
          key={node.path}
          file={node.file}
          level={level}
          selected={node.path === selectedPath}
          tabStop={node.path === tabStopPath}
          pending={Boolean(pendingFileIds?.has(node.file.id))}
          outline={node.path === selectedPath ? outline : undefined}
          onSelect={onSelect}
          onToggle={onToggle}
          onResumeWaiting={onResumeWaiting}
        />
      );
    }
    if (node.kind === "moves") {
      return (
        <ReviewMovesRow
          key={node.path}
          node={node}
          level={level}
          open={expanded.has(node.path)}
          tabStop={node.path === tabStopPath}
          onExpandedChange={onExpandedChange}
        />
      );
    }
    const open = expanded.has(node.path);
    return (
      <li key={node.path} data-review-file-path={node.path}>
        <div
          className="group flex min-w-0 items-center gap-2 rounded-lg py-1.5 pr-2 transition hover:bg-surface-subtle"
          style={{ paddingLeft: `${8 + Math.min(level, 7) * 12}px` }}
        >
          {onToggleFolder && (
            <FolderReviewCheckbox
              path={node.path}
              files={flattenReviewFileTree(node.children)}
              pendingFileIds={pendingFileIds}
              onToggle={onToggleFolder}
            />
          )}
          <button
            type="button"
            id={reviewFileTreeControlId(node.path)}
            tabIndex={node.path === tabStopPath ? 0 : -1}
            onMouseDown={keepPointerFocusOnCode}
            aria-expanded={open}
            aria-label={`${open ? "Collapse" : "Expand"} ${node.name}`}
            onClick={() => onExpandedChange(node.path)}
            className="text-mist flex min-w-0 flex-1 items-center gap-1.5 rounded text-left focus-visible:outline-2 focus-visible:outline-cyan"
          >
            {open ? (
              <ChevronDown className="size-3 shrink-0" />
            ) : (
              <ChevronRight className="size-3 shrink-0" />
            )}
            {open ? (
              <FolderOpen className="text-cyan size-3.5 shrink-0" />
            ) : (
              <Folder className="text-fog size-3.5 shrink-0" />
            )}
            <span className="min-w-0 flex-1 truncate font-mono text-[10px]">
              {node.name}
            </span>
            {node.attentionUnits > 0 && (
              <span className="text-cyan text-[8px]">
                {node.attentionUnits}
              </span>
            )}
            {node.totalUnits > 0 && (
              <span className="text-fog text-[8px]">
                {node.reviewedUnits}/{node.totalUnits}
              </span>
            )}
          </button>
        </div>
        {open && (
          <ul className="m-0 list-none p-0">
            <ReviewFileTreeRows
              nodes={node.children}
              level={level + 1}
              selectedPath={selectedPath}
              tabStopPath={tabStopPath}
              pendingFileIds={pendingFileIds}
              expanded={expanded}
              outline={outline}
              onExpandedChange={onExpandedChange}
              onSelect={onSelect}
              onToggle={onToggle}
              onToggleFolder={onToggleFolder}
              onResumeWaiting={onResumeWaiting}
            />
          </ul>
        )}
      </li>
    );
  });
}

/**
 * Presents changed files as a searchable, revision-aware folder tree.
 *
 * The workspace around it re-renders on composer keystrokes, AI stream
 * chunks and scroll state, none of which touch the tree, so the panel is
 * memoized and rebuilds its rows only when the files, the search or the
 * selection actually move.
 */
export const ReviewFilesPanel = memo(function ReviewFilesPanel({
  files,
  search,
  selectedPath,
  pendingFileIds,
  treeLabel = "Changed files",
  emptyLabel = "No changed files match this view.",
  outline,
  onSelect,
  onToggle,
  onToggleFolder,
  onResumeWaiting,
}: {
  files: ReviewFileEntry[];
  search: string;
  selectedPath?: string;
  pendingFileIds?: ReadonlySet<string>;
  treeLabel?: string;
  emptyLabel?: string;
  outline?: ReviewFileOutline;
  onSelect: (file: ReviewFileEntry) => void;
  onToggle: (file: ReviewFileEntry) => void;
  onToggleFolder?: (path: string, files: ReviewFileEntry[]) => void;
  onResumeWaiting?: (file: ReviewFileEntry) => void;
}) {
  const pendingSelectionReveal = useRef(selectedPath);
  const [chosenFilter, setFilter] = useState<ReviewFileFilter>("all");
  const changedFileCount = useMemo(
    () =>
      files.filter((file) => file.newUnits > 0 || file.updatedUnits > 0).length,
    [files],
  );
  const filter =
    chosenFilter === "attention" && changedFileCount === 0
      ? "all"
      : chosenFilter;
  const offeredFilters = filters.filter(
    ({ id }) => id !== "attention" || changedFileCount > 0,
  );
  // Only apply review progress to the initial outline; later sign-offs must
  // not collapse folders the reviewer is currently using.
  const [expanded, setExpanded] = useState(
    () =>
      new Set(initialReviewFileTreeDirectoryPaths(buildReviewFileTree(files))),
  );
  // A folder the reviewer closes while the query forces it open. The override
  // has to be tracked apart from `expanded` because the forced-open set would
  // otherwise reinstate the folder on the next render.
  const [collapsed, setCollapsed] = useState(() => new Set<string>());
  const filtered = useMemo(
    () => filterReviewFiles(files, filter, search),
    [files, filter, search],
  );
  const tree = useMemo(() => buildReviewFileTree(filtered), [filtered]);
  // A query or a filter has to show what it matched, so the render opens the
  // ancestors of every surviving file. Keeping that out of `expanded` leaves
  // the reviewer's own folders untouched once the query clears.
  const searching = search.trim().length > 0 || filter !== "all";
  const openPaths = useMemo(() => {
    if (!searching) return expanded;
    const next = new Set([
      ...expanded,
      ...filtered.flatMap((file) => reviewFileAncestorPaths(file.path)),
    ]);
    for (const path of collapsed) next.delete(path);
    return next;
  }, [collapsed, expanded, filtered, searching]);
  const visibleItems = useMemo(
    () => visibleReviewFileTreeItems(tree, openPaths),
    [openPaths, tree],
  );
  // The tree is one Tab stop: the row the keyboard last stood on, else the
  // open file, else the first row. The arrow keys move between rows.
  const [focusedPath, setFocusedPath] = useState<string>();
  const tabStopPath =
    [focusedPath, selectedPath].find(
      (path) => path && visibleItems.some((item) => item.path === path),
    ) ?? visibleItems[0]?.path;
  const describedById = useId();

  // The override only makes sense against a forced-open folder, so it ends
  // with the query or filter that forced the folder open.
  useEffect(() => {
    if (searching) return;
    setCollapsed((current) => (current.size > 0 ? new Set() : current));
  }, [searching]);

  // Sign-off and next/previous file change `selectedPath` from outside the
  // tree. Expand any collapsed ancestors so the row exists, then scroll it
  // into the sidebar with `nearest` so an already-visible file does not jump.
  useLayoutEffect(() => {
    pendingSelectionReveal.current = selectedPath;
    if (!selectedPath) return;
    const ancestors = reviewFileAncestorPaths(selectedPath);
    setExpanded((current) => {
      if (ancestors.every((path) => current.has(path))) return current;
      const next = new Set(current);
      for (const path of ancestors) next.add(path);
      return next;
    });
    setCollapsed((current) => {
      if (!ancestors.some((path) => current.has(path))) return current;
      const next = new Set(current);
      for (const path of ancestors) next.delete(path);
      return next;
    });
  }, [selectedPath]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: re-scroll after ancestor folders expand so the selected row exists
  useLayoutEffect(() => {
    if (!selectedPath || pendingSelectionReveal.current !== selectedPath)
      return;
    const row = document
      .getElementById(reviewFileTreeControlId(selectedPath))
      ?.closest("[data-review-file-path]");
    if (!(row instanceof HTMLElement)) return;
    row.scrollIntoView?.({ block: "nearest" });
    pendingSelectionReveal.current = undefined;
  }, [expanded, selectedPath]);

  /** Expands or collapses one folder without rebuilding the rest of the tree. */
  function onExpandedChange(path: string) {
    const open = openPaths.has(path);
    setExpanded((current) => {
      const next = new Set(current);
      if (open) next.delete(path);
      else next.add(path);
      return next;
    });
    if (!searching) return;
    setCollapsed((current) => {
      if (open) return new Set(current).add(path);
      if (!current.has(path)) return current;
      const next = new Set(current);
      next.delete(path);
      return next;
    });
  }

  const directoryPaths = useMemo(
    () => reviewFileTreeDirectoryPaths(tree),
    [tree],
  );
  const allFoldersOpen =
    directoryPaths.length > 0 &&
    directoryPaths.every((path) => openPaths.has(path));

  /** Opens or closes every folder in the current tree. */
  function toggleAllFolders() {
    if (allFoldersOpen) {
      setExpanded(new Set());
      if (searching) setCollapsed(new Set(directoryPaths));
      return;
    }
    setExpanded(new Set(directoryPaths));
    if (searching) setCollapsed(new Set());
  }

  /** Signs off, returns or resumes the row with keyboard focus. */
  function toggleRow(item: (typeof visibleItems)[number]) {
    if (item.kind === "file") {
      const file = item.file;
      const checked = file.state === "reviewed";
      if (pendingFileIds?.has(file.id) || file.totalUnits === 0) return;
      if (file.state === "waiting" && onResumeWaiting) onResumeWaiting(file);
      else if (checked || outstandingReviewFileUnits(file).length > 0)
        onToggle(file);
      return;
    }
    if (item.kind !== "directory" || !onToggleFolder) return;
    const directory = findReviewDirectory(tree, item.path);
    if (!directory) return;
    const folderFiles = flattenReviewFileTree(directory.children);
    if (folderFiles.some((file) => pendingFileIds?.has(file.id))) return;
    if (reviewFolderAction(folderFiles).unitIds.length === 0) return;
    onToggleFolder(item.path, folderFiles);
  }

  /** Walks the tree with the arrow keys and signs off rows with Space. */
  function handleFileListKeyDown(event: KeyboardEvent<HTMLUListElement>) {
    const keys = [
      "ArrowDown",
      "ArrowUp",
      "ArrowLeft",
      "ArrowRight",
      "Home",
      "End",
      " ",
    ];
    if (!keys.includes(event.key)) return;
    if (event.metaKey || event.ctrlKey || event.altKey || event.shiftKey)
      return;
    const target = event.target;
    if (!(target instanceof HTMLElement)) return;
    const currentPath =
      target
        .closest("[data-review-file-path]")
        ?.getAttribute("data-review-file-path") ??
      (target.id.startsWith("review-file-tree-")
        ? decodeURIComponent(target.id.slice("review-file-tree-".length))
        : undefined);
    const currentIndex = visibleItems.findIndex(
      (item) => item.path === currentPath,
    );
    const current =
      currentIndex >= 0 ? visibleItems[currentIndex] : visibleItems[0];
    if (!current) return;

    /** Focuses the control for one visible tree row. */
    const focusPath = (path: string) => {
      document.getElementById(reviewFileTreeControlId(path))?.focus();
    };
    const parentPath =
      current.kind === "moves"
        ? current.path.slice(0, current.path.indexOf("//")) || undefined
        : current.path.includes("/")
          ? current.path.slice(0, current.path.lastIndexOf("/"))
          : undefined;

    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      // The workspace scrolls the code on these keys from its own document
      // listener; the tree has claimed them while it holds focus.
      event.nativeEvent.stopImmediatePropagation();
      const next =
        visibleItems[currentIndex + (event.key === "ArrowDown" ? 1 : -1)];
      if (currentIndex >= 0 && next) focusPath(next.path);
      return;
    }
    if (event.key === " ") {
      // Checkboxes, the Resume button and a moved-files fold handle their own
      // Space; only a file or folder row control signs off its row.
      if (!target.id.startsWith("review-file-tree-")) return;
      if (current.kind === "moves") return;
      event.preventDefault();
      toggleRow(current);
      return;
    }
    if (event.key === "Home") {
      event.preventDefault();
      const first = visibleItems[0];
      if (first) focusPath(first.path);
      return;
    }
    if (event.key === "End") {
      event.preventDefault();
      const last = visibleItems.at(-1);
      if (last) focusPath(last.path);
      return;
    }
    const expandable = current.kind !== "file";
    if (event.key === "ArrowRight") {
      const unit = target
        .closest("[data-review-file-path]")
        ?.querySelector<HTMLButtonElement>(":scope ul button");
      if (current.kind === "file" && unit) {
        event.preventDefault();
        unit.focus();
        return;
      }
      if (expandable && !openPaths.has(current.path)) {
        event.preventDefault();
        onExpandedChange(current.path);
      }
      return;
    }
    if (event.key === "ArrowLeft") {
      if (expandable && openPaths.has(current.path)) {
        event.preventDefault();
        onExpandedChange(current.path);
        return;
      }
      if (parentPath) {
        event.preventDefault();
        focusPath(parentPath);
      }
      return;
    }
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="shrink-0 border-b border-line px-4 py-2.5">
        <div className="flex items-center gap-1.5">
          <fieldset
            aria-label="Filter files"
            className="bg-ink/55 @container m-0 flex min-w-0 flex-1 rounded-lg border border-line p-0.5 shadow-inner"
          >
            {offeredFilters.map((option) => {
              const Icon = option.icon;
              const selected = filter === option.id;
              const count =
                option.id === "attention" ? changedFileCount : undefined;
              return (
                <button
                  key={option.id}
                  type="button"
                  aria-pressed={selected}
                  aria-label={
                    count === undefined
                      ? undefined
                      : `${option.label}: ${count} ${count === 1 ? "file" : "files"}`
                  }
                  title={option.title}
                  onClick={() => setFilter(option.id)}
                  className={cn(
                    "flex h-7 min-w-fit flex-1 items-center justify-center gap-1.5 rounded-md px-1.5 text-[10px] font-medium whitespace-nowrap transition",
                    selected
                      ? "bg-surface text-cloud shadow-sm ring-1 ring-line-strong"
                      : "text-fog hover:bg-surface/60 hover:text-mist",
                  )}
                >
                  {/* Three labels fill a narrow sidebar, so icons wait for room. */}
                  <Icon
                    className={cn(
                      "size-3 shrink-0",
                      offeredFilters.length > 2 && "hidden @[22rem]:block",
                      selected && "text-cyan",
                    )}
                    aria-hidden="true"
                  />
                  {option.label}
                  {count !== undefined && (
                    <span className="bg-cyan/12 text-cyan rounded px-1 text-[9px] leading-4 tabular-nums">
                      {count}
                    </span>
                  )}
                </button>
              );
            })}
          </fieldset>
          {directoryPaths.length > 0 && (
            <button
              type="button"
              aria-label={
                allFoldersOpen ? "Collapse all folders" : "Expand all folders"
              }
              title={
                allFoldersOpen ? "Collapse all folders" : "Expand all folders"
              }
              onClick={toggleAllFolders}
              className="text-fog hover:bg-surface/60 hover:text-mist grid size-7 shrink-0 place-items-center rounded-md border border-line transition"
            >
              {allFoldersOpen ? (
                <FoldVertical className="size-3.5" aria-hidden="true" />
              ) : (
                <UnfoldVertical className="size-3.5" aria-hidden="true" />
              )}
            </button>
          )}
        </div>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto p-2">
        {tree.length > 0 ? (
          <ul
            aria-label={treeLabel}
            aria-describedby={describedById}
            className="m-0 list-none space-y-0.5 p-0"
            onKeyDown={handleFileListKeyDown}
            onFocus={(event) => {
              const path = event.target
                .closest("[data-review-file-path]")
                ?.getAttribute("data-review-file-path");
              if (path) setFocusedPath(path);
            }}
          >
            <ReviewFileTreeRows
              nodes={tree}
              level={0}
              selectedPath={selectedPath}
              tabStopPath={tabStopPath}
              pendingFileIds={pendingFileIds}
              expanded={openPaths}
              outline={outline}
              onExpandedChange={onExpandedChange}
              onSelect={onSelect}
              onToggle={onToggle}
              onToggleFolder={onToggleFolder}
              onResumeWaiting={onResumeWaiting}
            />
          </ul>
        ) : (
          <p className="text-mist rounded-xl border border-dashed border-line px-3 py-5 text-center text-[10px] leading-4">
            {emptyLabel}
          </p>
        )}
        <p id={describedById} className="sr-only">
          Use the up and down arrow keys to move between files and folders, left
          and right to close or open a folder or step into the units of the open
          file, and Space to sign off the focused row.
        </p>
      </div>
    </div>
  );
});
