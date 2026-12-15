"use client";

import {
  ArrowLeft,
  BookOpenCheck,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  FileCode2,
  GitBranch,
  History,
  LoaderCircle,
  PanelLeftClose,
  PanelLeftOpen,
  RotateCcw,
  Search,
  ShieldCheck,
  TriangleAlert,
  Undo2,
  X,
} from "lucide-react";
import Link from "next/link";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  type CommandCenterItem,
  ShortcutHint,
} from "~/components/command-center";
import { useRegisterPageCommands } from "~/components/page-command-center";
import { ContextRevealControl } from "~/components/review/context-reveal-control";
import { HighlightedSourceLines } from "~/components/review/highlighted-source-lines";
import {
  actionableReviewCardMember,
  ReviewFileCardHeader,
  ReviewFileUnitMarker,
  reviewCardRanges,
} from "~/components/review/review-file-card";
import { ReviewFilesPanel } from "~/components/review/review-files-panel";
import { CONTEXT_PAGE_LINES } from "~/components/review/review-workspace-constants";
import { Button } from "~/components/ui/button";
import { LinkPendingSpinner } from "~/components/ui/link-status";
import { lockDocumentScroll } from "~/lib/document-scroll-lock";
import { isolateOverlay } from "~/lib/overlay-isolation";
import {
  hydratePrivateReviewSources,
  VerifiedPrivateSourceCache,
} from "~/lib/private-source-client";
import {
  decodeReaderUnitState,
  decodeReaderUnitStates,
  type ReaderFileUnit,
  readerFileEntry,
  restoreReaderUnitState,
  signOffReaderUnitState,
  signOffReaderUnitStates,
  unreviewReaderUnitState,
  unreviewReaderUnitStates,
  withReaderUnitStates,
} from "~/lib/reader-index";
import { nextUnreadFile } from "~/lib/reading-path";
import {
  outstandingReviewFileUnits,
  type ReviewFileEntry,
  sortByReviewFileTreeOrder,
} from "~/lib/review-files";
import { shortRevision } from "~/lib/review-revision";
import { readerShortcuts } from "~/lib/review-shortcuts";
import { reviewSourceByteLength } from "~/lib/review-source-display";
import { knownLanguage, useHighlightedSource } from "~/lib/syntax-highlighting";
import { useMediaQuery } from "~/lib/use-media-query";
import { cn } from "~/lib/utils";
import { api, type RouterOutputs } from "~/trpc/react";
import { ReaderToaster, readerToast } from "./reader-toast";
import { RepositoryReaderSkeleton } from "./repository-reader-skeleton";

type ReaderIndex = RouterOutputs["review"]["readerIndex"];
type ReaderFileDetails = RouterOutputs["review"]["readerFile"];
type ReaderUnit = ReaderFileDetails["units"][number];
type ReaderFileContext = NonNullable<ReaderFileDetails["context"]>;
type ReaderEntry = ReviewFileEntry<ReaderFileUnit>;
type Monitor = RouterOutputs["repoReviews"]["get"];

/** Where the review path fits beside the code instead of covering it. */
const READER_COLUMN_QUERY = "(min-width: 768px)";
type RuleSeverity = "critical" | "high" | "medium" | "low";

/**
 * A snapshot's files and units never change, so a file opened once is kept
 * for as long as the reader shows that snapshot.
 */
const SNAPSHOT_QUERY_OPTIONS = {
  staleTime: Number.POSITIVE_INFINITY,
  refetchOnWindowFocus: false,
  refetchOnReconnect: false,
} as const;

/**
 * The index holds the reviewer's progress and names the newest snapshot,
 * and both change outside the reader: on the pull-request page, in another
 * tab, or when the branch syncs. Opening the reader shows the cached index
 * at once and reads it again; while the reader is open, its own sign-offs
 * are written into the cached index.
 */
const INDEX_QUERY_OPTIONS = {
  refetchOnMount: "always",
  refetchOnWindowFocus: false,
  refetchOnReconnect: false,
} as const;

type ReviewFileManifest = Omit<ReaderIndex["files"][number], "unitStates">;

/** A file's manifest row without the review states that change under it. */
function fileManifest({
  unitStates: _unitStates,
  ...file
}: ReaderIndex["files"][number]): ReviewFileManifest {
  return file;
}

/** Starts a file-scoped compliance rule beside the code that inspired it. */
function newRuleForm(path: string) {
  return {
    title: "",
    instruction: "",
    pathGlob: path,
    scope: "file" as "file" | "repository",
    severity: "medium" as RuleSeverity,
  };
}

/** The first file with something left to read, else the first with units. */
function firstUnreadFile(files: readonly ReaderEntry[]) {
  return (
    files.find((file) => outstandingReviewFileUnits(file).length > 0) ??
    files.find((file) => file.totalUnits > 0)
  );
}

/**
 * Focused repository reader: path, source, and one clear completion action.
 *
 * The page hands over only the branch. The reader loads a compact index of
 * every file's review state, shows its frame while that arrives, and then
 * reads one file's units and source at a time as the reviewer opens it.
 */
export function RepositoryReader({ monitor }: { monitor: Monitor }) {
  const index = api.review.readerIndex.useQuery(
    { pullRequestId: monitor.pullRequestId },
    INDEX_QUERY_OPTIONS,
  );
  if (!index.data) {
    return (
      <RepositoryReaderSkeleton
        repository={{
          owner: monitor.repositoryOwner,
          name: monitor.repositoryName,
          branch: monitor.branch,
        }}
        error={index.error ? index.error.message : undefined}
        onRetry={() => void index.refetch()}
      />
    );
  }
  return (
    <LoadedRepositoryReader
      key={index.data.snapshot?.id ?? "empty"}
      index={index.data}
      indexRefreshing={index.isFetching}
      monitor={monitor}
    />
  );
}

/**
 * The reader over one snapshot's loaded index.
 *
 * Review progress is read from the cached index itself, so a refresh that
 * brings sign-offs made elsewhere shows up in place, and the reader's own
 * sign-offs are written there before they are saved.
 */
function LoadedRepositoryReader({
  index,
  indexRefreshing,
  monitor,
}: {
  index: ReaderIndex;
  indexRefreshing: boolean;
  monitor: Monitor;
}) {
  const snapshotId = index.snapshot?.id;
  // The files and their tree order are fixed for a snapshot, so they are
  // worked out once and review progress is laid over them.
  const [orderedFiles] = useState(() =>
    sortByReviewFileTreeOrder(index.files.map(fileManifest)),
  );
  const unitStates = useMemo(
    () => new Map(index.files.map((file) => [file.id, file.unitStates])),
    [index.files],
  );
  const unitStatesRef = useRef(unitStates);
  unitStatesRef.current = unitStates;
  const entryCache = useRef(
    new Map<string, { unitStates: string; entry: ReaderEntry }>(),
  );
  const reviewFiles = useMemo(
    () =>
      orderedFiles.map((file) => {
        const states = unitStates.get(file.id) ?? "";
        const cached = entryCache.current.get(file.id);
        if (cached?.unitStates === states) return cached.entry;
        const entry = readerFileEntry(file, states);
        entryCache.current.set(file.id, { unitStates: states, entry });
        return entry;
      }),
    [orderedFiles, unitStates],
  );
  const fileIndexById = useMemo(
    () => new Map(orderedFiles.map((file, position) => [file.id, position])),
    [orderedFiles],
  );
  const progress = useMemo(() => {
    let total = 0;
    let signed = 0;
    let changedPending = false;
    for (const file of reviewFiles) {
      total += file.totalUnits;
      signed += file.reviewedUnits;
      changedPending ||= file.units.some(
        (unit) => unit.status !== "signed_off" && unit.changedSinceSignOff,
      );
    }
    return { total, signed, changedPending };
  }, [reviewFiles]);
  const { total: totalUnits, signed } = progress;
  const percent = totalUnits ? Math.round((signed / totalUnits) * 100) : 0;

  const [activeFileId, setActiveFileId] = useState(
    () => firstUnreadFile(reviewFiles)?.id,
  );
  const activeFileIndex =
    activeFileId === undefined ? -1 : (fileIndexById.get(activeFileId) ?? -1);
  const activeFile =
    activeFileIndex >= 0 ? reviewFiles[activeFileIndex] : undefined;
  // The tree's rows only render again when their own file changes, so the
  // handlers it is given read the latest files through refs and keep their
  // identity across sign-offs.
  const reviewFilesRef = useRef(reviewFiles);
  reviewFilesRef.current = reviewFiles;

  const [search, setSearch] = useState("");
  // "auto" shows the path as a column beside the code where there is room and
  // keeps the phone drawer closed, decided by CSS so the first paint is right.
  const [pathPanel, setPathPanel] = useState<"auto" | "open" | "closed">(
    "auto",
  );
  const wideReader = useMediaQuery(READER_COLUMN_QUERY, true);
  const wideReaderRef = useRef(wideReader);
  wideReaderRef.current = wideReader;
  const sidebarOpen =
    pathPanel === "open" || (pathPanel === "auto" && wideReader);
  const readerRef = useRef<HTMLElement>(null);
  /** Shows or hides the review path for the layout currently on screen. */
  const togglePathPanel = useCallback(
    () => setPathPanel(sidebarOpen ? "closed" : "open"),
    [sidebarOpen],
  );
  const [showPrevious, setShowPrevious] = useState(false);
  const [contextBefore, setContextBefore] = useState(0);
  const [contextAfter, setContextAfter] = useState(0);
  const [ruleSelection, setRuleSelection] = useState<{
    startLine: number;
    endLine: number;
  }>();
  const [ruleForm, setRuleForm] = useState(() =>
    newRuleForm(activeFile?.path ?? "**/*"),
  );
  const [pendingFiles, setPendingFiles] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  // Units being saved on their own, with the file each belongs to. A file
  // with a unit in flight is busy for file-wide actions, and the reverse.
  const [pendingUnits, setPendingUnits] = useState<ReadonlyMap<string, string>>(
    () => new Map(),
  );
  const busyFiles = useMemo<ReadonlySet<string>>(
    () =>
      pendingUnits.size === 0
        ? pendingFiles
        : new Set([...pendingFiles, ...pendingUnits.values()]),
    [pendingFiles, pendingUnits],
  );
  const pendingFilesRef = useRef(busyFiles);
  pendingFilesRef.current = busyFiles;
  const fileSavesRef = useRef(pendingFiles);
  fileSavesRef.current = pendingFiles;
  const pendingUnitsRef = useRef(pendingUnits);
  pendingUnitsRef.current = pendingUnits;
  const unitToggleRollbacks = useRef(
    new Map<
      string,
      { fileId: string; position: number; state: string; unit: ReaderUnit }
    >(),
  );
  // Units signed off one at a time, most recent last, so the undo stroke can
  // take back the latest one wherever the reader has moved since.
  const unitSignOffs = useRef<
    { fileId: string; position: number; unit: ReaderUnit }[]
  >([]);
  const indexRefreshingRef = useRef(indexRefreshing);
  indexRefreshingRef.current = indexRefreshing;
  // A save cancels an index refresh that would otherwise land over its
  // optimistic state, and the refresh runs again once every save is in.
  const savesInFlight = useRef(0);
  const refreshCancelled = useRef(false);
  const fileToggleRollbacks = useRef(new Map<string, string>());
  const searchInputRef = useRef<HTMLInputElement>(null);
  const codeScrollRef = useRef<HTMLDivElement>(null);
  const ruleInstructionRef = useRef<HTMLTextAreaElement>(null);
  // The reader takes over the viewport like the pull-request workspace, so
  // the shell behind it must stop scrolling out of view, and stop taking
  // focus or being read out from behind it.
  useLayoutEffect(() => lockDocumentScroll(document), []);
  useLayoutEffect(
    () => (readerRef.current ? isolateOverlay(readerRef.current) : undefined),
    [],
  );

  const utils = api.useUtils();
  const utilsRef = useRef(utils);
  utilsRef.current = utils;
  const details = api.review.readerFile.useQuery(
    {
      pullRequestId: monitor.pullRequestId,
      snapshotId: snapshotId ?? "",
      path: activeFile?.path ?? "",
    },
    {
      ...SNAPSHOT_QUERY_OPTIONS,
      enabled: Boolean(snapshotId && activeFile && activeFile.totalUnits > 0),
    },
  );
  // Verified bytes survive moving between files, so a file read ahead is
  // already in memory when the reviewer reaches it.
  const sourceCache = useRef<VerifiedPrivateSourceCache>(null);
  sourceCache.current ??= new VerifiedPrivateSourceCache();
  const [hydrated, setHydrated] = useState<{
    path: string;
    units: ReaderUnit[];
    context?: ReaderFileContext;
  }>();
  // The file read ahead and the downloads it started. Opening that file
  // joins those downloads rather than starting them again.
  const readAhead = useRef<{
    path: string;
    downloads: Map<string, Promise<Uint8Array>>;
    controller: AbortController;
  }>(undefined);
  useEffect(() => () => readAhead.current?.controller.abort(), []);

  // Only the open file's units and its whole-file context are downloaded,
  // and they share one source object, so opening a file costs one verified
  // download however many units it holds.
  useEffect(() => {
    const data = details.data;
    if (!snapshotId || !data) return;
    const path = data.units[0]?.path ?? data.context?.path;
    if (!path) return;
    let live = true;
    let settled = false;
    const controller = new AbortController();
    const shared =
      readAhead.current?.path === path ? readAhead.current : undefined;
    const downloads =
      shared?.downloads ?? new Map<string, Promise<Uint8Array>>();
    void Promise.all([
      hydratePrivateReviewSources(
        data.units,
        snapshotId,
        downloads,
        4,
        controller.signal,
        undefined,
        undefined,
        sourceCache.current ?? undefined,
      ),
      data.context
        ? hydratePrivateReviewSources(
            [data.context],
            snapshotId,
            downloads,
            1,
            controller.signal,
            undefined,
            undefined,
            sourceCache.current ?? undefined,
          )
        : undefined,
    ])
      .then(([units, context]) => {
        settled = true;
        if (!live) return;
        setHydrated({
          path,
          units: units.units,
          context:
            context?.successfulIndexes.includes(0) && context.units[0]
              ? context.units[0]
              : undefined,
        });
        if (units.failures.length > 0) {
          readerToast.error(
            `${units.failures.length} source ${units.failures.length === 1 ? "unit" : "units"} could not be loaded`,
          );
        } else if (context && context.failures.length > 0) {
          readerToast.error("Surrounding file context could not be loaded");
        }
      })
      .catch((cause: unknown) => {
        settled = true;
        if (!live || controller.signal.aborted) return;
        setHydrated({ path, units: data.units });
        readerToast.error("Repository source files could not be loaded", {
          description:
            cause instanceof Error ? cause.message : "Please try again.",
        });
      });
    return () => {
      live = false;
      controller.abort();
      // Downloads this load started end with it, so a later visit to the
      // file must not join them.
      if (!settled && shared && readAhead.current === shared) {
        shared.controller.abort();
        readAhead.current = undefined;
      }
    };
  }, [details.data, snapshotId]);

  const activeHydrated =
    activeFile && hydrated?.path === activeFile.path ? hydrated : undefined;
  const awaitingSource = Boolean(
    activeFile && activeFile.totalUnits > 0 && !activeHydrated,
  );
  const sourceError =
    awaitingSource && details.isError ? details.error.message : undefined;
  const sourceLoading = awaitingSource && !sourceError;
  const detailsRefetching = details.isFetching;
  const refetchDetails = details.refetch;
  /** Loads the open file again unless a load is already under way. */
  const retryDetails = useCallback(() => {
    if (!detailsRefetching) void refetchDetails();
  }, [detailsRefetching, refetchDetails]);
  const activeFileStates = activeFile
    ? unitStates.get(activeFile.id)
    : undefined;
  const activeFileUnits = useMemo(
    () =>
      activeHydrated
        ? withReaderUnitStates(activeHydrated.units, activeFileStates)
        : [],
    [activeFileStates, activeHydrated],
  );
  const active = actionableReviewCardMember(activeFileUnits);
  // Unit saves write one position of the file's states, so they wait until
  // the open file's units and its states line up.
  const unitActionsReady = Boolean(
    activeHydrated && activeFileStates?.length === activeHydrated.units.length,
  );
  const unitPositions = useMemo(
    () => new Map(activeFileUnits.map((unit, position) => [unit.id, position])),
    [activeFileUnits],
  );
  // The reader shows a file top to bottom, so the unit being read is the
  // first outstanding one by line, whatever order the review path gives.
  const unitsByLine = useMemo(
    () =>
      [...activeFileUnits].sort(
        (left, right) =>
          left.startLine - right.startLine ||
          (unitPositions.get(left.id) ?? 0) -
            (unitPositions.get(right.id) ?? 0),
      ),
    [activeFileUnits, unitPositions],
  );
  const outstandingByLine = outstandingReviewFileUnits({
    units: unitsByLine,
  }).filter((unit) => !pendingUnits.has(unit.id));
  const currentUnit = outstandingByLine[0];

  const nextFile =
    activeFileIndex >= 0 ? reviewFiles[activeFileIndex + 1] : undefined;
  const activePath = activeFile?.path;
  // Reads the next file ahead once the open one is on screen, so stepping
  // forward finds its units and source already loaded. A read-ahead is only
  // dropped for another file, never because the reviewer reached it.
  useEffect(() => {
    if (!snapshotId || !activeHydrated || !nextFile) return;
    if (nextFile.totalUnits === 0) return;
    if (readAhead.current?.path === nextFile.path) return;
    if (readAhead.current && readAhead.current.path !== activePath) {
      readAhead.current.controller.abort();
    }
    const entry = {
      path: nextFile.path,
      downloads: new Map<string, Promise<Uint8Array>>(),
      controller: new AbortController(),
    };
    readAhead.current = entry;
    void utilsRef.current.review.readerFile
      .fetch(
        {
          pullRequestId: monitor.pullRequestId,
          snapshotId,
          path: nextFile.path,
        },
        SNAPSHOT_QUERY_OPTIONS,
      )
      .then((data) => {
        if (entry.controller.signal.aborted) return;
        const sources = data.context ? [data.context] : data.units.slice(0, 1);
        return hydratePrivateReviewSources(
          sources,
          snapshotId,
          entry.downloads,
          1,
          entry.controller.signal,
          undefined,
          undefined,
          sourceCache.current ?? undefined,
        );
      })
      .catch(() => undefined);
  }, [activeHydrated, activePath, monitor.pullRequestId, nextFile, snapshotId]);

  /** Opens one file at its top with every per-file view reset. */
  const openFile = useCallback((file: ReaderEntry) => {
    setActiveFileId(file.id);
    setShowPrevious(false);
    setContextBefore(0);
    setContextAfter(0);
    setRuleSelection(undefined);
    setRuleForm(newRuleForm(file.path));
    codeScrollRef.current?.scrollTo?.({ top: 0 });
  }, []);

  /** Opens one file, closing the phone drawer that chose it. */
  const selectFile = useCallback(
    (file: ReviewFileEntry | undefined) => {
      if (!file) return;
      if (file.totalUnits === 0) {
        readerToast.info("This file has no semantic review units");
        return;
      }
      const position = fileIndexById.get(file.id);
      const entry =
        position === undefined ? undefined : reviewFilesRef.current[position];
      if (!entry) return;
      openFile(entry);
      if (!wideReaderRef.current) setPathPanel("closed");
    },
    [fileIndexById, openFile],
  );

  const indexInput = useMemo(
    () => ({ pullRequestId: monitor.pullRequestId }),
    [monitor.pullRequestId],
  );
  /** Replaces one file's encoded unit states in the cached index. */
  const setFileStates = useCallback(
    (fileId: string, update: (states: string) => string) => {
      utilsRef.current.review.readerIndex.setData(indexInput, (current) => {
        if (!current?.snapshot || current.snapshot.id !== snapshotId) {
          return current;
        }
        return {
          ...current,
          files: current.files.map((file) =>
            file.id === fileId
              ? { ...file, unitStates: update(file.unitStates) }
              : file,
          ),
        };
      });
    },
    [indexInput, snapshotId],
  );

  /**
   * Starts one save. Cancelling when nothing is loading costs nothing, and a
   * refresh that did not report itself yet could otherwise land over it.
   */
  const beginSave = useCallback(() => {
    if (indexRefreshingRef.current) refreshCancelled.current = true;
    void utilsRef.current.review.readerIndex.cancel(indexInput);
    savesInFlight.current += 1;
  }, [indexInput]);

  /** Ends one save, refreshing the index once a cancelled refresh is due. */
  const finishSave = useCallback(() => {
    savesInFlight.current = Math.max(0, savesInFlight.current - 1);
    if (savesInFlight.current === 0 && refreshCancelled.current) {
      refreshCancelled.current = false;
      // The refresh starts before the next render reports it, and a save
      // made in between has to know there is one to cancel.
      indexRefreshingRef.current = true;
      void utilsRef.current.review.readerIndex.invalidate(indexInput);
    }
  }, [indexInput]);

  /** Releases one saved file without disturbing the others still in flight. */
  const resolvePendingFile = useCallback(
    (snapshotFileId: string) => {
      fileToggleRollbacks.current.delete(snapshotFileId);
      setPendingFiles((current) => {
        const next = new Set(current);
        next.delete(snapshotFileId);
        return next;
      });
      finishSave();
    },
    [finishSave],
  );

  /** Releases one saved unit, putting its state back if the save failed. */
  const resolvePendingUnit = useCallback(
    (unitId: string, failed: boolean) => {
      const rollback = unitToggleRollbacks.current.get(unitId);
      unitToggleRollbacks.current.delete(unitId);
      if (failed && rollback) {
        setFileStates(rollback.fileId, (states) =>
          restoreReaderUnitState(states, rollback.position, rollback.state),
        );
        // A return to review that failed leaves the unit signed, so the undo
        // stroke can still take it back; a failed sign-off leaves nothing.
        unitSignOffs.current = unitSignOffs.current.filter(
          (entry) => entry.unit.id !== unitId,
        );
        if (decodeReaderUnitState(rollback.state).status === "signed_off") {
          unitSignOffs.current.push({
            fileId: rollback.fileId,
            position: rollback.position,
            unit: rollback.unit,
          });
        }
      }
      const next = new Map(pendingUnitsRef.current);
      next.delete(unitId);
      pendingUnitsRef.current = next;
      setPendingUnits((current) => {
        const remaining = new Map(current);
        remaining.delete(unitId);
        return remaining;
      });
      finishSave();
    },
    [finishSave, setFileStates],
  );

  /** Puts a file's states back as they were before a save that failed. */
  const rollBackFile = useCallback(
    (snapshotFileId: string) => {
      const rollback = fileToggleRollbacks.current.get(snapshotFileId);
      if (rollback !== undefined) setFileStates(snapshotFileId, () => rollback);
      resolvePendingFile(snapshotFileId);
    },
    [resolvePendingFile, setFileStates],
  );

  const addRule = api.repoReviews.addRule.useMutation({
    onSuccess: () => {
      setRuleSelection(undefined);
      setRuleForm(newRuleForm(activeFile?.path ?? "**/*"));
      readerToast.success("Compliance rule added");
      void utils.repoReviews.rules.invalidate({ monitorId: monitor.id });
    },
    onError: (error) =>
      readerToast.error("Could not save compliance rule", {
        description: error.message,
      }),
  });

  const signOffFile = api.review.signOffFile.useMutation({
    onSuccess: ({ snapshotFileId, signedUnitIds }) => {
      resolvePendingFile(snapshotFileId);
      readerToast.success("File reviewed", {
        description: `${signedUnitIds.length} ${signedUnitIds.length === 1 ? "unit" : "units"} signed off together.`,
      });
    },
    onError: (error, { snapshotFileId }) => {
      rollBackFile(snapshotFileId);
      readerToast.error("Could not save file progress", {
        description: error.message,
      });
    },
  });
  const unreviewFile = api.review.unreviewFile.useMutation({
    onSuccess: ({ snapshotFileId }) => {
      resolvePendingFile(snapshotFileId);
      readerToast.success("File returned to review");
    },
    onError: (error, { snapshotFileId }) => {
      rollBackFile(snapshotFileId);
      readerToast.error("Could not return file to review", {
        description: error.message,
      });
    },
  });
  const signOffFileStart = signOffFile.mutate;
  const unreviewFileStart = unreviewFile.mutate;
  const signOffUnit = api.review.signOff.useMutation({
    onSuccess: (_result, { unitId }) => resolvePendingUnit(unitId, false),
    onError: (error, { unitId }) => {
      resolvePendingUnit(unitId, true);
      readerToast.error("Could not sign off this unit", {
        description: error.message,
      });
    },
  });
  const unreviewUnit = api.review.unreview.useMutation({
    onSuccess: (_result, { unitId }) => resolvePendingUnit(unitId, false),
    onError: (error, { unitId }) => {
      resolvePendingUnit(unitId, true);
      readerToast.error("Could not return this unit to review", {
        description: error.message,
      });
    },
  });
  const signOffUnitStart = signOffUnit.mutate;
  const unreviewUnitStart = unreviewUnit.mutate;

  /**
   * Applies or reverses the file-sized decision shown in both sidebar and footer.
   *
   * Each save targets its own snapshot file, so in-flight files are tracked
   * individually and a reviewer can keep ticking files while earlier saves
   * are still landing.
   */
  const toggleReviewFile = useCallback(
    (file: ReviewFileEntry) => {
      if (pendingFilesRef.current.has(file.id) || file.totalUnits === 0) {
        return;
      }
      beginSave();
      fileToggleRollbacks.current.set(
        file.id,
        unitStatesRef.current.get(file.id) ?? "",
      );
      pendingFilesRef.current = new Set(pendingFilesRef.current).add(file.id);
      fileSavesRef.current = new Set(fileSavesRef.current).add(file.id);
      setPendingFiles((current) => new Set(current).add(file.id));
      if (file.state === "reviewed") {
        setFileStates(file.id, unreviewReaderUnitStates);
        unreviewFileStart({ snapshotFileId: file.id });
        return;
      }
      setFileStates(file.id, signOffReaderUnitStates);
      signOffFileStart({
        snapshotFileId: file.id,
        durationSeconds: 0,
      });
    },
    [beginSave, setFileStates, signOffFileStart, unreviewFileStart],
  );

  /**
   * Signs off one unit of the open file, or returns a signed one to review,
   * so a reviewer can record part of a file. Units of the same file save
   * side by side; only a file-wide save in flight holds them back.
   */
  const toggleReviewUnit = useCallback(
    (fileId: string, position: number, unit: ReaderUnit) => {
      if (pendingUnitsRef.current.has(unit.id)) return;
      if (fileSavesRef.current.has(fileId) || unit.status === "waiting") {
        return;
      }
      const states = unitStatesRef.current.get(fileId) ?? "";
      const state = states.charAt(position);
      if (!state) return;
      beginSave();
      unitToggleRollbacks.current.set(unit.id, {
        fileId,
        position,
        state,
        unit,
      });
      const next = new Map(pendingUnitsRef.current).set(unit.id, fileId);
      pendingUnitsRef.current = next;
      pendingFilesRef.current = new Set(pendingFilesRef.current).add(fileId);
      setPendingUnits((current) => new Map(current).set(unit.id, fileId));
      if (unit.status === "signed_off") {
        unitSignOffs.current = unitSignOffs.current.filter(
          (entry) => entry.unit.id !== unit.id,
        );
        setFileStates(fileId, (current) =>
          unreviewReaderUnitState(current, position),
        );
        unreviewUnitStart({ unitId: unit.id });
        return;
      }
      setFileStates(fileId, (current) =>
        signOffReaderUnitState(current, position),
      );
      unitSignOffs.current.push({ fileId, position, unit });
      signOffUnitStart({ unitId: unit.id, durationSeconds: 0 });
    },
    [beginSave, setFileStates, signOffUnitStart, unreviewUnitStart],
  );

  /** Opens the next file with unread units, wrapping once past the end. */
  const resumeQueue = useCallback(() => {
    if (signed >= totalUnits) {
      readerToast.info("Everything in this snapshot is already read");
      return;
    }
    const next =
      (activeFile ? nextUnreadFile(reviewFiles, activeFile.id) : undefined) ??
      (activeFile && outstandingReviewFileUnits(activeFile).length > 0
        ? activeFile
        : firstUnreadFile(reviewFiles));
    if (next) openFile(next);
  }, [activeFile, openFile, reviewFiles, signed, totalUnits]);

  /** Steps to the neighbouring file that has readable units. */
  const stepFile = useCallback(
    (direction: -1 | 1) => {
      if (activeFileIndex < 0) return;
      selectFile(reviewFiles[activeFileIndex + direction]);
    },
    [activeFileIndex, reviewFiles, selectFile],
  );

  /** Scrolls the source pane by most of a viewport without leaving it. */
  const scrollCode = useCallback((direction: -1 | 1) => {
    const pane = codeScrollRef.current;
    if (!pane) return;
    pane.scrollBy?.({ top: direction * pane.clientHeight * 0.8 });
  }, []);

  /** Reveals the search field, opening the review path panel if needed. */
  const focusSearch = useCallback(() => {
    setPathPanel("open");
    requestAnimationFrame(() => searchInputRef.current?.focus());
  }, []);

  const hasPreviousSource = activeFileUnits.some(
    ({ previousSource }) => previousSource !== null,
  );
  const togglePreviousSource = useCallback(() => {
    if (!hasPreviousSource) return;
    setShowPrevious((current) => !current);
    setContextBefore(0);
    setContextAfter(0);
    setRuleSelection(undefined);
  }, [hasPreviousSource]);

  const activeFileContext = activeHydrated?.context;
  const fullFileSource = showPrevious
    ? activeFileContext?.previousSource
    : activeFileContext?.source;
  const fileFocusRanges = useMemo(
    () =>
      reviewCardRanges(
        activeFileUnits,
        showPrevious ? "previous" : "current",
        activeFileContext?.previousSource,
      ),
    [activeFileContext?.previousSource, activeFileUnits, showPrevious],
  );
  // Every rendered source line asks which units start on it, so the answer is
  // indexed once per unit rather than recomputed per line.
  const unitMarkersByLine = useMemo(() => {
    const markers = new Map<number, ReaderUnit[]>();
    if (activeFileUnits.length < 2) return markers;
    for (const member of activeFileUnits) {
      for (const { startLine } of reviewCardRanges(
        [member],
        showPrevious ? "previous" : "current",
        activeFileContext?.previousSource,
      )) {
        const started = markers.get(startLine);
        if (started) started.push(member);
        else markers.set(startLine, [member]);
      }
    }
    return markers;
  }, [activeFileContext?.previousSource, activeFileUnits, showPrevious]);
  const unitStartLine = fileFocusRanges[0]?.startLine ?? active?.startLine ?? 1;
  const unitEndLine =
    fileFocusRanges.at(-1)?.endLine ?? active?.endLine ?? unitStartLine;
  const fullFileLines = useMemo(
    () => fullFileSource?.split("\n") ?? [],
    [fullFileSource],
  );
  const fullFileAvailable = Boolean(
    active &&
      fullFileSource &&
      unitStartLine > 0 &&
      fullFileLines.length >= unitEndLine,
  );
  const availableBefore = fullFileAvailable ? unitStartLine - 1 : 0;
  const availableAfter = fullFileAvailable
    ? Math.max(0, fullFileLines.length - unitEndLine)
    : 0;
  const contextAvailable = availableBefore > 0 || availableAfter > 0;
  const contextVisible = contextBefore > 0 || contextAfter > 0;

  /** Keeps the focused unit stationary while inserting context before it. */
  const preserveFocusedLine = useCallback(
    (update: () => void) => {
      const pane = codeScrollRef.current;
      const selector = `[data-source-line="${unitStartLine}"]`;
      const previousTop = pane
        ?.querySelector<HTMLElement>(selector)
        ?.getBoundingClientRect().top;
      update();
      if (!pane || previousTop === undefined) return;
      window.requestAnimationFrame(() => {
        const nextTop = pane
          .querySelector<HTMLElement>(selector)
          ?.getBoundingClientRect().top;
        if (nextTop !== undefined) pane.scrollTop += nextTop - previousTop;
      });
    },
    [unitStartLine],
  );

  /** Reveals preceding source without moving the unit already in view. */
  const revealContextAbove = useCallback(() => {
    preserveFocusedLine(() =>
      setContextBefore((current) =>
        Math.min(current + CONTEXT_PAGE_LINES, availableBefore),
      ),
    );
  }, [availableBefore, preserveFocusedLine]);

  /** Reveals the next page of source following the reviewed unit. */
  const revealContextBelow = useCallback(() => {
    setContextAfter((current) =>
      Math.min(current + CONTEXT_PAGE_LINES, availableAfter),
    );
  }, [availableAfter]);

  /** Shows an initial page on both sides, or returns to the focused unit. */
  const toggleContext = useCallback(() => {
    if (!contextAvailable) return;
    if (contextVisible) {
      setContextBefore(0);
      setContextAfter(0);
      setRuleSelection(undefined);
      codeScrollRef.current?.scrollTo?.({ top: 0, behavior: "auto" });
      return;
    }
    preserveFocusedLine(() => {
      setContextBefore(Math.min(CONTEXT_PAGE_LINES, availableBefore));
      setContextAfter(Math.min(CONTEXT_PAGE_LINES, availableAfter));
    });
  }, [
    availableAfter,
    availableBefore,
    contextAvailable,
    contextVisible,
    preserveFocusedLine,
  ]);

  /** Opens a one-line rule anchor or extends the current anchor with Shift. */
  const selectRuleLine = useCallback(
    (line: number, extend: boolean) => {
      const opening = !extend || !ruleSelection;
      setRuleSelection((current) => {
        if (!extend || !current) return { startLine: line, endLine: line };
        return {
          startLine: Math.min(current.startLine, line),
          endLine: Math.max(current.endLine, line),
        };
      });
      if (activeFile && opening) {
        setRuleForm((current) =>
          current.pathGlob === activeFile.path
            ? current
            : newRuleForm(activeFile.path),
        );
      }
      window.requestAnimationFrame(() => ruleInstructionRef.current?.focus());
    },
    [activeFile, ruleSelection],
  );

  /** Saves the compliance rule being drafted beside the selected source. */
  const saveRule = useCallback(() => {
    if (
      !ruleForm.title.trim() ||
      !ruleForm.instruction.trim() ||
      !ruleForm.pathGlob.trim() ||
      addRule.isPending
    ) {
      return;
    }
    addRule.mutate({ monitorId: monitor.id, ...ruleForm });
  }, [addRule, monitor.id, ruleForm]);

  const outstandingInActiveFile =
    (activeFile?.totalUnits ?? 0) - (activeFile?.reviewedUnits ?? 0);
  const activeFilePending = Boolean(activeFile && busyFiles.has(activeFile.id));
  const canSignOff = Boolean(
    activeFile &&
      activeFile.state !== "reviewed" &&
      outstandingReviewFileUnits(activeFile).length > 0 &&
      !activeFilePending,
  );
  const canUnreview = Boolean(
    activeFile && activeFile.state === "reviewed" && !activeFilePending,
  );
  /** Signs off the open file and carries the reader to the next unread one. */
  const runSignOff = useCallback(() => {
    if (!activeFile || !canSignOff) return;
    const next = nextUnreadFile(reviewFiles, activeFile.id);
    toggleReviewFile(activeFile);
    if (next) selectFile(next);
  }, [activeFile, canSignOff, reviewFiles, selectFile, toggleReviewFile]);
  const runUnreview = useCallback(() => {
    if (!activeFile || !canUnreview) return;
    toggleReviewFile(activeFile);
  }, [activeFile, canUnreview, toggleReviewFile]);
  const activeFileSaving = Boolean(
    activeFile && pendingFiles.has(activeFile.id),
  );
  // Units save side by side, so only a file-wide save holds the next one.
  const canSignOffUnit = Boolean(
    activeFile && currentUnit && unitActionsReady && !activeFileSaving,
  );
  const scrollToCurrentUnit = useRef(false);
  /**
   * Signs off the first unit of the open file still to read and, once that
   * finishes the file, carries the reader to the next unread one.
   */
  const runSignOffUnit = useCallback(() => {
    if (!activeFile || !canSignOffUnit) return;
    // A stroke repeated before the screen catches up moves past the units
    // already on their way, rather than retrying the same one.
    const outstanding = outstandingByLine.filter(
      (unit) => !pendingUnitsRef.current.has(unit.id),
    );
    const [target] = outstanding;
    const position = target && unitPositions.get(target.id);
    if (!target || position === undefined) return;
    const next =
      outstanding.length === 1
        ? nextUnreadFile(reviewFiles, activeFile.id)
        : undefined;
    toggleReviewUnit(activeFile.id, position, target);
    if (next) selectFile(next);
    else scrollToCurrentUnit.current = true;
  }, [
    activeFile,
    canSignOffUnit,
    outstandingByLine,
    reviewFiles,
    selectFile,
    toggleReviewUnit,
    unitPositions,
  ]);
  // After a keyboard sign-off the next unit to read comes into view.
  const currentUnitId = currentUnit?.id;
  useEffect(() => {
    if (!scrollToCurrentUnit.current || !currentUnitId) return;
    scrollToCurrentUnit.current = false;
    document
      .querySelector(`[data-review-unit-start="${CSS.escape(currentUnitId)}"]`)
      ?.scrollIntoView?.({ block: "nearest", behavior: "smooth" });
  }, [currentUnitId]);
  /** Reports whether a recorded unit sign-off still stands in the index. */
  const standingSignOff = useCallback(
    (entry: { fileId: string; position: number; unit: ReaderUnit }) =>
      !pendingUnitsRef.current.has(entry.unit.id) &&
      decodeReaderUnitStates(unitStatesRef.current.get(entry.fileId) ?? "")[
        entry.position
      ]?.status === "signed_off",
    [],
  );
  const canUndoUnit = unitSignOffs.current.some(
    (entry) =>
      !pendingUnits.has(entry.unit.id) &&
      decodeReaderUnitStates(unitStates.get(entry.fileId) ?? "")[entry.position]
        ?.status === "signed_off",
  );
  /** Returns the unit signed off most recently in this reader to review. */
  const runUndoUnit = useCallback(() => {
    // Entries a failed save or a file-wide return left behind no longer
    // stand, so the stroke reaches past them to the latest one that does.
    let latest = unitSignOffs.current.at(-1);
    while (latest && !standingSignOff(latest)) {
      unitSignOffs.current.pop();
      latest = unitSignOffs.current.at(-1);
    }
    if (!latest) return;
    toggleReviewUnit(latest.fileId, latest.position, {
      ...latest.unit,
      status: "signed_off",
    });
  }, [standingSignOff, toggleReviewUnit]);
  const commands = useMemo<CommandCenterItem[]>(
    () => [
      {
        id: "reader-next-file",
        label: "Open next file",
        description: "Step to the next file in the reading path",
        group: "Reader navigation",
        icon: <ChevronDown className="size-4" />,
        shortcut: readerShortcuts.nextUnit,
        disabled: activeFileIndex >= reviewFiles.length - 1,
        onSelect: () => stepFile(1),
      },
      {
        id: "reader-previous-file",
        label: "Open previous file",
        description: "Step back to the previous file in the reading path",
        group: "Reader navigation",
        icon: <ChevronUp className="size-4" />,
        shortcut: readerShortcuts.previousUnit,
        disabled: activeFileIndex <= 0,
        onSelect: () => stepFile(-1),
      },
      {
        id: "reader-next-pending",
        label: "Resume the reading queue",
        description:
          signed < totalUnits
            ? `Open the next of ${totalUnits - signed} unread units`
            : "Every unit in this snapshot is read",
        group: "Reader navigation",
        icon: <BookOpenCheck className="size-4" />,
        shortcut: readerShortcuts.nextPending,
        disabled: signed >= totalUnits,
        onSelect: resumeQueue,
      },
      {
        id: "reader-scroll-down",
        label: "Scroll source down",
        description: "Move down through the code view",
        group: "Reader navigation",
        icon: <ChevronDown className="size-4" />,
        shortcut: readerShortcuts.scrollDown,
        onSelect: () => scrollCode(1),
      },
      {
        id: "reader-scroll-up",
        label: "Scroll source up",
        description: "Move up through the code view",
        group: "Reader navigation",
        icon: <ChevronUp className="size-4" />,
        shortcut: readerShortcuts.scrollUp,
        onSelect: () => scrollCode(-1),
      },
      {
        id: "reader-reveal-context-below",
        label: "Show more lines below",
        description: "Reveal the source that follows the reviewed unit",
        group: "Reader navigation",
        icon: <ChevronDown className="size-4" />,
        shortcut: readerShortcuts.revealContextBelow,
        disabled: !contextAvailable || contextAfter >= availableAfter,
        onSelect: revealContextBelow,
      },
      {
        id: "reader-reveal-context-above",
        label: "Show more lines above",
        description: "Reveal the source that precedes the reviewed unit",
        group: "Reader navigation",
        icon: <ChevronUp className="size-4" />,
        shortcut: readerShortcuts.revealContextAbove,
        disabled: !contextAvailable || contextBefore >= availableBefore,
        onSelect: revealContextAbove,
      },
      {
        id: "reader-toggle-context",
        label: contextVisible ? "Hide surrounding context" : "Show context",
        description: contextVisible
          ? "Return to the focused repository unit"
          : "Reveal nearby lines without expanding the review scope",
        group: "Reader navigation",
        icon: <FileCode2 className="size-4" />,
        shortcut: readerShortcuts.context,
        disabled: !contextAvailable,
        onSelect: toggleContext,
      },
      {
        id: "reader-toggle-previous-source",
        label: showPrevious
          ? "Show current revision"
          : "Show previous revision",
        description: "Compare what this symbol looked like before the update",
        group: "Reader navigation",
        icon: <History className="size-4" />,
        shortcut: readerShortcuts.togglePreviousSource,
        disabled: !hasPreviousSource,
        onSelect: togglePreviousSource,
      },
      {
        id: "reader-search-path",
        label: "Search the reading path",
        description: "Find a file or symbol in this snapshot",
        group: "Reader actions",
        icon: <Search className="size-4" />,
        shortcut: readerShortcuts.search,
        onSelect: focusSearch,
      },
      {
        id: "reader-toggle-path-panel",
        label: "Toggle review path",
        description: "Show or hide the left reading panel",
        group: "Reader actions",
        icon: <PanelLeftOpen className="size-4" />,
        shortcut: readerShortcuts.togglePathPanel,
        onSelect: togglePathPanel,
      },
      {
        id: "reader-sign-off",
        label: "Sign off file",
        description: activeFile
          ? `Record all ${activeFile.totalUnits - activeFile.reviewedUnits} outstanding units in ${activeFile.path}`
          : "Record every unit in this file as read",
        group: "Reader actions",
        icon: <Check className="size-4" />,
        shortcut: readerShortcuts.signOff,
        disabled: !canSignOff,
        onSelect: runSignOff,
      },
      {
        id: "reader-sign-off-unit",
        label: "Sign off unit",
        description: currentUnit
          ? `Record ${currentUnit.name} and read on`
          : "Record the next unit in this file as read",
        group: "Reader actions",
        icon: <Check className="size-4" />,
        shortcut: readerShortcuts.signOffHere,
        disabled: !canSignOffUnit,
        onSelect: runSignOffUnit,
      },
      {
        id: "reader-undo-unit",
        label: "Undo last unit sign-off",
        description: "Return the unit you signed off last to review",
        group: "Reader actions",
        icon: <Undo2 className="size-4" />,
        shortcut: readerShortcuts.undoUnitSignOff,
        disabled: !canUndoUnit,
        onSelect: runUndoUnit,
      },
      {
        id: "reader-mark-unread",
        label: "Return file to review",
        description: "Return every unit in this file to the reading queue",
        group: "Reader actions",
        icon: <Undo2 className="size-4" />,
        shortcut: readerShortcuts.undoSignOff,
        disabled: !canUnreview,
        onSelect: runUnreview,
      },
    ],
    [
      activeFile,
      activeFileIndex,
      availableAfter,
      availableBefore,
      canSignOff,
      canSignOffUnit,
      canUndoUnit,
      canUnreview,
      contextAfter,
      currentUnit,
      contextAvailable,
      contextBefore,
      contextVisible,
      focusSearch,
      hasPreviousSource,
      revealContextAbove,
      revealContextBelow,
      resumeQueue,
      runSignOff,
      runSignOffUnit,
      runUndoUnit,
      runUnreview,
      scrollCode,
      showPrevious,
      signed,
      stepFile,
      togglePathPanel,
      togglePreviousSource,
      toggleContext,
      totalUnits,
      reviewFiles.length,
    ],
  );
  useRegisterPageCommands(commands);

  const language = knownLanguage(active?.language ?? "text");
  const displayedStartLine = contextVisible
    ? unitStartLine - Math.min(contextBefore, availableBefore)
    : unitStartLine;
  const displayedEndLine = contextVisible
    ? unitEndLine + Math.min(contextAfter, availableAfter)
    : unitEndLine;
  const displayedSource = fullFileAvailable
    ? fullFileLines.slice(displayedStartLine - 1, displayedEndLine).join("\n")
    : showPrevious
      ? activeFileUnits.map(({ previousSource }) => previousSource).join("\n")
      : activeFileUnits.map(({ source }) => source).join("\n");
  const highlightedLines = useHighlightedSource(
    displayedSource ?? "",
    language ?? "text",
  );
  const pinnedSourceLines = useMemo(
    () =>
      ruleSelection
        ? [unitStartLine, ruleSelection.startLine, ruleSelection.endLine]
        : [unitStartLine],
    [ruleSelection, unitStartLine],
  );

  return (
    <main
      ref={readerRef}
      aria-label="Repository reader"
      className="bg-ink fixed inset-0 z-40 flex flex-col overflow-clip"
    >
      <ReaderToaster />
      <header className="bg-panel relative flex h-16 shrink-0 items-center gap-2 border-b border-line px-3 sm:gap-3 sm:px-5">
        <Button size="icon" variant="ghost" asChild>
          <Link href="/repo-reviews" aria-label="Back to repo reviews">
            <ArrowLeft className="size-4" />
            <LinkPendingSpinner />
          </Link>
        </Button>
        <Button
          size="icon"
          variant="ghost"
          className="w-auto px-2.5"
          aria-label={sidebarOpen ? "Hide review path" : "Show review path"}
          onClick={togglePathPanel}
        >
          {sidebarOpen ? (
            <PanelLeftClose className="size-4 shrink-0" />
          ) : (
            <PanelLeftOpen className="size-4 shrink-0" />
          )}
          <span className="text-xs md:hidden" aria-hidden="true">
            Files
          </span>
          <ShortcutHint
            shortcut={readerShortcuts.togglePathPanel}
            className="max-lg:hidden"
          />
        </Button>
        <div className="min-w-0 flex-1">
          <div className="text-cloud truncate text-sm font-semibold">
            {monitor.repositoryOwner}/{monitor.repositoryName}
          </div>
          <div className="text-mist mt-0.5 flex min-w-0 items-center gap-2 text-[11px]">
            <GitBranch className="size-3 shrink-0" />
            <span className="truncate">{monitor.branch}</span>
            <span>·</span>
            <span className="font-mono">
              {index.snapshot
                ? shortRevision(index.snapshot.headSha)
                : undefined}
            </span>
            <span className="shrink-0 whitespace-nowrap sm:hidden">
              · {signed}/{totalUnits} read
            </span>
          </div>
        </div>
        <button
          type="button"
          onClick={focusSearch}
          className="text-mist hover:text-cloud hover:bg-surface-hover hidden items-center gap-2 rounded-xl border border-line bg-surface/75 px-3 text-xs transition sm:flex"
        >
          <Search className="size-3.5" />
          Find a file
          <ShortcutHint shortcut={readerShortcuts.search} />
        </button>
        <div className="hidden w-44 sm:block">
          <div className="text-mist flex items-center justify-between text-[11px]">
            <span>
              {signed}/{totalUnits} read
            </span>
            <span>{percent}%</span>
          </div>
          <div className="bg-surface-subtle mt-1.5 h-1.5 overflow-hidden rounded-full">
            <div
              className="bg-lime h-full rounded-full transition-all"
              style={{ width: `${percent}%` }}
            />
          </div>
        </div>
        <div
          aria-hidden="true"
          className="bg-surface-subtle absolute inset-x-0 bottom-0 h-0.5 sm:hidden"
        >
          <div
            className="bg-lime h-full transition-all"
            style={{ width: `${percent}%` }}
          />
        </div>
      </header>

      <div className="flex min-h-0 flex-1">
        {pathPanel !== "closed" && (
          <aside
            className={cn(
              "bg-panel border-line flex w-[320px] shrink-0 flex-col overflow-hidden border-r max-md:absolute max-md:inset-y-16 max-md:left-0 max-md:z-20 max-md:max-w-[calc(100%-3rem)] max-md:shadow-2xl",
              pathPanel === "auto" && "max-md:hidden",
            )}
          >
            <div className="bg-panel border-line sticky top-0 z-10 border-b p-3">
              <label className="relative block">
                <Search className="text-mist absolute top-1/2 left-3 size-4 -translate-y-1/2" />
                <input
                  ref={searchInputRef}
                  value={search}
                  onChange={(event) => setSearch(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === "Escape") {
                      event.preventDefault();
                      setSearch("");
                      event.currentTarget.blur();
                    }
                  }}
                  placeholder="Find a file"
                  aria-label="Find a file"
                  className="border-line bg-surface text-cloud focus:border-lime/50 h-10 w-full rounded-xl border pr-3 pl-9 text-xs outline-none"
                />
              </label>
              {progress.changedPending && (
                <div className="border-lime/20 bg-lime/7 text-lime mt-3 rounded-xl border px-3 py-2 text-[11px]">
                  Changed since your last read is pinned into the path below.
                </div>
              )}
            </div>
            <ReviewFilesPanel
              files={reviewFiles}
              search={search}
              selectedPath={activeFile?.path}
              pendingFileIds={busyFiles}
              treeLabel="Repository files"
              emptyLabel="No repository files match this view."
              onSelect={selectFile}
              onToggle={toggleReviewFile}
            />
          </aside>
        )}

        <section className="bg-code flex min-w-0 flex-1 flex-col">
          {activeFile ? (
            <>
              <div className="bg-panel border-line flex min-h-14 shrink-0 flex-wrap items-center gap-3 border-b px-4 py-2">
                <div className="min-w-0 flex-1">
                  <div className="text-cloud truncate text-xs font-medium">
                    {activeFile.path}
                  </div>
                  <div className="text-mist mt-0.5 truncate text-[11px]">
                    {activeFile.totalUnits} review{" "}
                    {activeFile.totalUnits === 1 ? "unit" : "units"} ·{" "}
                    {activeFile?.reviewedUnits ?? 0}/
                    {activeFile?.totalUnits ?? 0} reviewed · File{" "}
                    {activeFileIndex + 1}/{reviewFiles.length}
                  </div>
                </div>
                {(activeFile?.updatedUnits ?? 0) > 0 && (
                  <span className="border-amber-400/25 bg-amber-400/8 text-amber-700 dark:text-amber-300 rounded-lg border px-2 py-1 text-[10px] font-semibold">
                    {activeFile?.updatedUnits} updated
                  </span>
                )}
                {(activeFile?.newUnits ?? 0) > 0 && (
                  <span className="border-cyan/25 bg-cyan/8 text-cyan rounded-lg border px-2 py-1 text-[10px] font-semibold">
                    {activeFile?.newUnits} new
                  </span>
                )}
                {contextAvailable && (
                  <Button
                    size="sm"
                    variant={contextVisible ? "secondary" : "ghost"}
                    aria-pressed={contextVisible}
                    onClick={toggleContext}
                  >
                    <FileCode2 className="size-3.5" />
                    <span className="max-sm:sr-only">
                      {contextVisible ? "Hide context" : "Show context"}
                    </span>
                    <ShortcutHint
                      shortcut={readerShortcuts.context}
                      className="max-sm:hidden"
                    />
                  </Button>
                )}
                {hasPreviousSource && (
                  <Button
                    size="sm"
                    variant={showPrevious ? "secondary" : "ghost"}
                    aria-pressed={showPrevious}
                    onClick={togglePreviousSource}
                  >
                    <History className="size-3.5" />
                    {showPrevious ? "Current revision" : "Previous revision"}
                    <ShortcutHint
                      shortcut={readerShortcuts.togglePreviousSource}
                      className="max-sm:hidden"
                    />
                  </Button>
                )}
              </div>
              <div
                ref={codeScrollRef}
                className="min-h-0 flex-1 overflow-auto [overflow-anchor:none]"
              >
                {sourceError ? (
                  <div
                    role="alert"
                    className="flex h-full items-center justify-center p-6 text-center"
                  >
                    <div className="max-w-sm">
                      <TriangleAlert className="text-coral mx-auto size-8" />
                      <h2 className="text-cloud mt-4 font-semibold">
                        This file could not be opened
                      </h2>
                      <p className="text-mist mt-2 text-sm">{sourceError}</p>
                      <Button
                        className="mt-5"
                        size="sm"
                        disabled={detailsRefetching}
                        onClick={retryDetails}
                      >
                        {detailsRefetching ? (
                          <>
                            <LoaderCircle className="size-4 animate-spin" />{" "}
                            Trying again…
                          </>
                        ) : (
                          <>
                            <RotateCcw className="size-4" /> Try again
                          </>
                        )}
                      </Button>
                    </div>
                  </div>
                ) : sourceLoading ? (
                  <div className="text-mist flex h-full items-center justify-center gap-2 text-sm">
                    <LoaderCircle className="size-4 animate-spin" /> Loading
                    verified source…
                  </div>
                ) : (
                  <>
                    <ReviewFileCardHeader
                      members={activeFileUnits}
                      deleted={activeFile?.changeType === "deleted"}
                      index={0}
                      count={1}
                      selected
                      sourceBytes={reviewSourceByteLength(activeFileContext)}
                      fileContents={fullFileSource}
                      sourceMode="snapshot"
                    />
                    <ContextRevealControl
                      availableLines={availableBefore}
                      className="pt-3"
                      direction="above"
                      onReveal={revealContextAbove}
                      revealedLines={contextBefore}
                      shortcut={readerShortcuts.revealContextAbove}
                    />
                    <HighlightedSourceLines
                      key={activeFile.id}
                      lines={highlightedLines}
                      startLine={displayedStartLine}
                      focusRanges={fileFocusRanges}
                      pinnedLines={pinnedSourceLines}
                      selectedRange={ruleSelection}
                      onSelectLine={selectRuleLine}
                      renderBeforeLine={(lineNumber) =>
                        unitMarkersByLine.get(lineNumber)?.map((member) => (
                          <ReviewFileUnitMarker
                            key={member.id}
                            member={member}
                            current={member.id === currentUnit?.id}
                            sourceMode="snapshot"
                            onToggleReview={() => {
                              const position = unitPositions.get(member.id);
                              if (position !== undefined) {
                                toggleReviewUnit(
                                  activeFile.id,
                                  position,
                                  member,
                                );
                              }
                            }}
                            reviewActionDisabled={
                              !unitActionsReady ||
                              pendingFiles.has(activeFile.id) ||
                              member.status === "waiting"
                            }
                            reviewActionPending={pendingUnits.has(member.id)}
                          />
                        ))
                      }
                      renderAfterLine={(lineNumber) => (
                        <>
                          {ruleSelection?.endLine === lineNumber ? (
                            <div className="border-cyan/20 bg-panel mx-4 my-2 ml-[82px] rounded-xl border p-4 font-sans shadow-xl">
                              <div className="flex min-w-0 items-start justify-between gap-3">
                                <div>
                                  <p className="text-cloud flex items-center gap-2 text-xs font-semibold">
                                    <ShieldCheck className="text-cyan size-3.5" />
                                    Create compliance rule
                                  </p>
                                  <p className="text-fog mt-1 font-mono text-[9px]">
                                    {activeFile.path} · lines{" "}
                                    {ruleSelection.startLine}
                                    {ruleSelection.endLine !==
                                      ruleSelection.startLine &&
                                      `–${ruleSelection.endLine}`}
                                  </p>
                                </div>
                                <button
                                  type="button"
                                  aria-label="Close compliance rule editor"
                                  className="text-fog hover:bg-surface-hover hover:text-cloud rounded-lg p-1.5 transition"
                                  onClick={() => setRuleSelection(undefined)}
                                >
                                  <X className="size-3.5" />
                                </button>
                              </div>
                              <div className="mt-4 grid gap-3 lg:grid-cols-2">
                                <label className="text-mist text-[10px] font-medium">
                                  <span className="mb-1.5 block">
                                    Rule name
                                  </span>
                                  <input
                                    aria-label="Rule name"
                                    value={ruleForm.title}
                                    onChange={(event) =>
                                      setRuleForm({
                                        ...ruleForm,
                                        title: event.target.value,
                                      })
                                    }
                                    placeholder="Validate authorization at boundaries"
                                    className="form-input"
                                  />
                                </label>
                                <label className="text-mist text-[10px] font-medium">
                                  <span className="mb-1.5 block">
                                    Applies to
                                  </span>
                                  <input
                                    aria-label="Rule path glob"
                                    value={ruleForm.pathGlob}
                                    onChange={(event) =>
                                      setRuleForm({
                                        ...ruleForm,
                                        pathGlob: event.target.value,
                                      })
                                    }
                                    className="form-input font-mono"
                                  />
                                </label>
                              </div>
                              <label className="text-mist mt-3 block text-[10px] font-medium">
                                <span className="mb-1.5 block">
                                  Instruction
                                </span>
                                <textarea
                                  ref={ruleInstructionRef}
                                  aria-label="Rule instruction"
                                  value={ruleForm.instruction}
                                  onChange={(event) =>
                                    setRuleForm({
                                      ...ruleForm,
                                      instruction: event.target.value,
                                    })
                                  }
                                  onKeyDown={(event) => {
                                    if (event.key === "Escape") {
                                      event.preventDefault();
                                      setRuleSelection(undefined);
                                    } else if (
                                      event.key === "Enter" &&
                                      (event.metaKey || event.ctrlKey)
                                    ) {
                                      event.preventDefault();
                                      saveRule();
                                    }
                                  }}
                                  placeholder="Describe the convention that compliance checks should enforce…"
                                  rows={3}
                                  className="form-input h-auto resize-y py-3"
                                />
                              </label>
                              <div className="mt-3 flex flex-wrap items-end justify-between gap-3">
                                <div className="flex gap-3">
                                  <label className="text-mist text-[10px] font-medium">
                                    <span className="mb-1.5 block">Scope</span>
                                    <select
                                      aria-label="Rule scope"
                                      value={ruleForm.scope}
                                      onChange={(event) =>
                                        setRuleForm({
                                          ...ruleForm,
                                          scope: event.target
                                            .value as typeof ruleForm.scope,
                                        })
                                      }
                                      className="form-input w-auto"
                                    >
                                      <option value="file">Per file</option>
                                      <option value="repository">
                                        Repository-wide
                                      </option>
                                    </select>
                                  </label>
                                  <label className="text-mist text-[10px] font-medium">
                                    <span className="mb-1.5 block">
                                      Severity
                                    </span>
                                    <select
                                      aria-label="Rule severity"
                                      value={ruleForm.severity}
                                      onChange={(event) =>
                                        setRuleForm({
                                          ...ruleForm,
                                          severity: event.target
                                            .value as RuleSeverity,
                                        })
                                      }
                                      className="form-input w-auto"
                                    >
                                      <option value="low">Low</option>
                                      <option value="medium">Medium</option>
                                      <option value="high">High</option>
                                      <option value="critical">Critical</option>
                                    </select>
                                  </label>
                                </div>
                                <div className="flex items-center gap-2">
                                  <span className="text-fog hidden text-[9px] sm:inline">
                                    Shift-click another line to extend · ⌘ Enter
                                    to save
                                  </span>
                                  <Button
                                    size="sm"
                                    loading={addRule.isPending}
                                    disabled={
                                      !ruleForm.title.trim() ||
                                      !ruleForm.instruction.trim() ||
                                      !ruleForm.pathGlob.trim()
                                    }
                                    onClick={saveRule}
                                  >
                                    Add rule
                                  </Button>
                                </div>
                              </div>
                            </div>
                          ) : null}
                        </>
                      )}
                    />
                    <ContextRevealControl
                      availableLines={availableAfter}
                      className="pb-3"
                      direction="below"
                      onReveal={revealContextBelow}
                      revealedLines={contextAfter}
                      shortcut={readerShortcuts.revealContextBelow}
                    />
                  </>
                )}
              </div>
              {/* The footer lays out against its own width, which the path
                  column narrows: below ~36rem the file steps turn into
                  icons so the sign-off keeps its full label. */}
              <footer className="@container/footer bg-panel border-line flex h-16 shrink-0 items-center justify-between gap-2 border-t px-3 sm:px-4">
                <Button
                  size="sm"
                  variant="ghost"
                  aria-label="Previous file"
                  className="@max-xl/footer:px-2.5"
                  disabled={activeFileIndex <= 0}
                  onClick={() => stepFile(-1)}
                >
                  <ChevronLeft className="size-4" />
                  <span className="hidden @xl/footer:inline">
                    Previous file
                  </span>
                  <ShortcutHint
                    shortcut={readerShortcuts.previousUnit}
                    className="hidden @3xl/footer:inline-flex"
                  />
                </Button>
                <div className="flex min-w-0 flex-1 items-center justify-end gap-2 @xl/footer:flex-none @xl/footer:gap-3">
                  <Button
                    size="sm"
                    variant="ghost"
                    aria-label="Next file"
                    className="@max-xl/footer:px-2.5"
                    disabled={activeFileIndex >= reviewFiles.length - 1}
                    onClick={() => stepFile(1)}
                  >
                    <span className="hidden @xl/footer:inline">Next file</span>
                    <ChevronRight className="size-4" />
                    <ShortcutHint
                      shortcut={readerShortcuts.nextUnit}
                      className="hidden @3xl/footer:inline-flex"
                    />
                  </Button>
                  {activeFile?.state !== "reviewed" &&
                    activeFileUnits.length > 1 && (
                      <Button
                        size="sm"
                        variant="secondary"
                        aria-label="Sign off unit"
                        title={
                          currentUnit
                            ? `Sign off ${currentUnit.name} and read on`
                            : undefined
                        }
                        className="shrink-0 @max-xl/footer:px-2.5"
                        disabled={!canSignOffUnit}
                        onClick={runSignOffUnit}
                      >
                        <Check className="size-4" />
                        <span className="whitespace-nowrap @xl/footer:hidden">
                          Unit
                        </span>
                        <span className="hidden whitespace-nowrap @xl/footer:inline">
                          Sign off unit
                        </span>
                        <ShortcutHint
                          shortcut={readerShortcuts.signOffHere}
                          className="hidden @3xl/footer:inline-flex"
                        />
                      </Button>
                    )}
                  {activeFile?.state === "reviewed" ? (
                    <Button
                      size="sm"
                      variant="secondary"
                      className="min-w-0 flex-1 @xl/footer:flex-none"
                      loading={activeFileSaving}
                      disabled={!canUnreview}
                      onClick={runUnreview}
                    >
                      <Undo2 className="size-4" /> Return file
                      <ShortcutHint
                        shortcut={readerShortcuts.undoSignOff}
                        className="hidden @xl/footer:inline-flex"
                      />
                    </Button>
                  ) : (
                    <Button
                      size="sm"
                      className="min-w-0 flex-1 @xl/footer:flex-none"
                      loading={activeFileSaving}
                      onClick={runSignOff}
                    >
                      <Check className="size-4" />
                      <span className="whitespace-nowrap">
                        {/* Beside the unit button a narrow footer names the
                            file, so the pair says which is which. */}
                        <span className="@xl/footer:hidden">
                          {activeFileUnits.length > 1 ? "File" : "Sign off"}
                        </span>
                        <span className="hidden @xl/footer:inline">
                          Sign off file
                        </span>{" "}
                        ({outstandingInActiveFile})
                      </span>
                      <ShortcutHint
                        shortcut={readerShortcuts.signOff}
                        className="hidden @xl/footer:inline-flex"
                      />
                      <ChevronRight className="size-3.5" />
                    </Button>
                  )}
                </div>
              </footer>
            </>
          ) : (
            <div className="flex h-full items-center justify-center text-center">
              <div>
                <CheckCircle2 className="text-lime mx-auto size-9" />
                <h2 className="text-cloud mt-4 font-semibold">
                  No reviewable source units
                </h2>
                <p className="text-mist mt-2 text-sm">
                  The snapshot contains no supported code symbols.
                </p>
              </div>
            </div>
          )}
        </section>
      </div>
    </main>
  );
}
