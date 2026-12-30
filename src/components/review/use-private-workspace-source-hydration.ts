"use client";

import {
  type Dispatch,
  type SetStateAction,
  useCallback,
  useEffect,
  useMemo,
  useState,
  useSyncExternalStore,
} from "react";
import { toast } from "sonner";
import { VerifiedPrivateSourceCache } from "~/lib/private-source-client";
import {
  PrivateWorkspaceSourceStore,
  type WorkspaceSourcePriority,
  type WorkspaceSourceStatus,
} from "~/lib/private-workspace-source-store";
import {
  FILES_VIEWER_PREVIEW_RADIUS,
  outstandingReviewFileUnits,
  type ReviewMode,
  reviewFileCardsInTreeOrder,
  reviewFileEntries,
} from "~/lib/review-files";
import type { RouterOutputs } from "~/trpc/react";

type WorkspaceData = RouterOutputs["review"]["workspace"];
type ReviewUnit = WorkspaceData["units"][number];

/** Returns a stable no-op unsubscribe function for absent stores. */
const subscribeToNothing = () => () => undefined;

/** Returns the initial revision exposed while no store exists. */
const zeroRevision = () => 0;

/** Ledger entries by the source-bearing view that was materialized from them. */
const ledgerEntries = new WeakMap<ReviewUnit, ReviewUnit>();

/**
 * Removes source payloads from the mutable review ledger.
 *
 * A unit no decision touched keeps its ledger entry, so everything derived
 * from it stays valid.
 */
function reviewUnitWithoutSource(unit: ReviewUnit): ReviewUnit {
  if (!unit.source && unit.previousSource === null) return unit;
  return (
    ledgerEntries.get(unit) ?? { ...unit, source: "", previousSource: null }
  );
}

const REVIEW_DECISION_FIELDS = [
  "status",
  "changedSinceSignOff",
  "waitingSince",
  "signOffOrigin",
] as const;

/** Applies fresh server metadata without overwriting unacknowledged local decisions. */
export function reconcileReviewLedger(
  current: readonly ReviewUnit[],
  previousServer: readonly ReviewUnit[],
  incoming: readonly ReviewUnit[],
) {
  const localById = new Map(current.map((unit) => [unit.id, unit]));
  const baselineById = new Map(previousServer.map((unit) => [unit.id, unit]));
  return incoming.map((unit) => {
    const local = localById.get(unit.id);
    const baseline = baselineById.get(unit.id);
    const merged = { ...reviewUnitWithoutSource(unit) };
    if (!local || !baseline) return merged;
    for (const field of REVIEW_DECISION_FIELDS) {
      const localValue = local[field];
      const baselineValue = baseline[field];
      if (
        (localValue instanceof Date ? localValue.getTime() : localValue) !==
        (baselineValue instanceof Date
          ? baselineValue.getTime()
          : baselineValue)
      ) {
        Object.assign(merged, { [field]: local[field] });
      }
    }
    return merged;
  });
}

const mergedSources = new WeakMap<
  ReviewUnit,
  WeakMap<ReviewUnit, ReviewUnit>
>();

/** Preserves live review decisions while applying one store-owned source slice. */
function mergeReviewUnitSource(current: ReviewUnit, hydrated: ReviewUnit) {
  let versions = mergedSources.get(current);
  if (!versions) {
    versions = new WeakMap();
    mergedSources.set(current, versions);
  }
  const existing = versions.get(hydrated);
  if (existing) return existing;
  const merged = {
    ...current,
    source: hydrated.source,
    previousSource: hydrated.previousSource,
  };
  versions.set(hydrated, merged);
  ledgerEntries.set(merged, current);
  return merged;
}

/** Returns unique paths without losing the navigation order that predicted them. */
function uniquePaths(paths: Array<string | undefined>, activePath?: string) {
  return [
    ...new Set(
      paths.filter(
        (path): path is string => Boolean(path) && path !== activePath,
      ),
    ),
  ];
}

export interface WorkspaceSourcePlan {
  activePath?: string;
  nextPaths: string[];
  previewPaths: string[];
}

/**
 * Translates File or Guided navigation semantics into source-loading intent.
 *
 * The store remains mode-agnostic. File mode follows the file tree and its
 * visible previews; Guided mode follows the active concept's member order and
 * then warms every file in the next actionable concept.
 */
export function workspaceSourcePlan(
  data: Pick<WorkspaceData, "concepts" | "files">,
  units: readonly ReviewUnit[],
  activeUnitId: string | undefined,
  mode: ReviewMode,
): WorkspaceSourcePlan {
  const active = units.find(({ id }) => id === activeUnitId) ?? units[0];
  const activePath = active?.path;
  if (!active) return { activePath, nextPaths: [], previewPaths: [] };

  if (mode === "files") {
    const cards = reviewFileCardsInTreeOrder(
      reviewFileEntries(data.files, units),
    );
    const activeIndex = cards.findIndex(({ path }) => path === active.path);
    const next = Array.from(
      { length: Math.max(0, cards.length - 1) },
      (_, offset) =>
        cards[(Math.max(0, activeIndex) + offset + 1) % cards.length],
    ).find(
      (card) =>
        card && outstandingReviewFileUnits({ units: card.members }).length > 0,
    );
    const previewPaths =
      activeIndex < 0
        ? []
        : cards
            .slice(
              Math.max(0, activeIndex - FILES_VIEWER_PREVIEW_RADIUS),
              activeIndex + FILES_VIEWER_PREVIEW_RADIUS + 1,
            )
            .map(({ path }) => path);
    return {
      activePath,
      nextPaths: uniquePaths([next?.path], activePath),
      previewPaths: uniquePaths(previewPaths, activePath).filter(
        (path) => path !== next?.path,
      ),
    };
  }

  const activeConcept = data.concepts.find(({ memberIds }) =>
    memberIds.includes(active.id),
  );
  const unitById = new Map(units.map((unit) => [unit.id, unit]));
  const conceptMembers = activeConcept?.memberIds
    .map((id) => unitById.get(id))
    .filter((unit): unit is ReviewUnit => Boolean(unit));
  const actionableConceptPaths = uniquePaths(
    (conceptMembers ?? [])
      .filter(
        ({ id, status }) =>
          id !== active.id && status !== "signed_off" && status !== "waiting",
      )
      .map(({ path }) => path),
    activePath,
  );
  const nextGlobal = units.find(
    ({ id, status, path }) =>
      id !== active.id &&
      path !== activePath &&
      status !== "signed_off" &&
      status !== "waiting" &&
      !actionableConceptPaths.includes(path),
  );
  const nextConcept = nextGlobal
    ? data.concepts.find(({ memberIds }) => memberIds.includes(nextGlobal.id))
    : undefined;
  const nextConceptPaths = uniquePaths(
    (nextConcept?.memberIds ?? [])
      .map((id) => unitById.get(id))
      .filter(
        (unit): unit is ReviewUnit =>
          unit !== undefined &&
          unit.status !== "signed_off" &&
          unit.status !== "waiting",
      )
      .map(({ path }) => path),
    activePath,
  ).filter((path) => !actionableConceptPaths.includes(path));
  return {
    activePath,
    nextPaths: actionableConceptPaths,
    previewPaths: nextConceptPaths,
  };
}

/** Materializes source fields for the files that the shared store has loaded. */
function materializeUnits(
  units: readonly ReviewUnit[],
  store:
    | PrivateWorkspaceSourceStore<
        ReviewUnit,
        WorkspaceData["fileContexts"][number]
      >
    | undefined,
) {
  if (!store) return [...units];
  const hydratedById = new Map(
    [...new Set(units.map(({ path }) => path))].flatMap((path) =>
      (store.result(path)?.units ?? []).map((unit) => [unit.id, unit] as const),
    ),
  );
  return units.map((unit) => {
    const hydrated = hydratedById.get(unit.id);
    return hydrated ? mergeReviewUnitSource(unit, hydrated) : unit;
  });
}

/**
 * Owns review decisions separately from demand-loaded private source.
 *
 * Mode changes only replace the intent plan. Verified file results and in-flight
 * object promises survive, and an interactive request can promote queued work
 * without restarting the immutable snapshot.
 */
export function usePrivateWorkspaceSourceHydration(
  initialData: WorkspaceData,
  activeIndex: number,
  reviewMode: ReviewMode,
  intentReady = true,
) {
  const snapshotId = initialData.snapshot?.id;
  // This cache has no global owner and is discarded when this workspace
  // unmounts or changes PR. Every snapshot still authorizes its own reads.
  // biome-ignore lint/correctness/useExhaustiveDependencies: PR identity bounds the lifetime of private bytes
  const reusableSources = useMemo(
    () => new VerifiedPrivateSourceCache(),
    [initialData.pullRequest.id],
  );
  const [reviewLedger, setReviewLedger] = useState(() => ({
    snapshotId,
    serverUnits: initialData.units,
    units: initialData.units.map(reviewUnitWithoutSource),
  }));
  const snapshotChanged = reviewLedger.snapshotId !== snapshotId;
  const serverChanged = reviewLedger.serverUnits !== initialData.units;
  const reviewUnits = snapshotChanged
    ? initialData.units.map(reviewUnitWithoutSource)
    : serverChanged
      ? reconcileReviewLedger(
          reviewLedger.units,
          reviewLedger.serverUnits,
          initialData.units,
        )
      : reviewLedger.units;
  if (snapshotChanged || serverChanged) {
    setReviewLedger({
      snapshotId,
      serverUnits: initialData.units,
      units: reviewUnits,
    });
  }
  const activeUnitId = reviewUnits[activeIndex]?.id ?? reviewUnits[0]?.id;
  // A snapshot owns one immutable source manifest. Review-state refreshes must
  // not replace its verified cache or interrupt interactive navigation.
  // biome-ignore lint/correctness/useExhaustiveDependencies: snapshot identity owns its immutable source manifest
  const store = useMemo(
    () =>
      snapshotId
        ? new PrivateWorkspaceSourceStore({
            snapshotId,
            reusable: reusableSources,
            units: initialData.units,
            contexts: initialData.fileContexts,
            concurrency: 4,
            maximumReadyFiles: 24,
            onFailure: (cause) => {
              toast.error("Private source could not be loaded", {
                description:
                  cause instanceof Error
                    ? cause.message
                    : "Retry the affected file.",
              });
            },
            onMeasurement: (measurement) => {
              performance.measure("review-source-file-ready", {
                start: Math.max(
                  0,
                  performance.now() - measurement.totalMilliseconds,
                ),
                duration: measurement.totalMilliseconds,
                detail: measurement,
              });
            },
          })
        : undefined,
    [snapshotId, reusableSources],
  );
  useEffect(() => store?.retain(), [store]);
  const sourceRevision = useSyncExternalStore(
    store?.subscribe ?? subscribeToNothing,
    store?.revision ?? zeroRevision,
    zeroRevision,
  );
  const plan = useMemo(
    () =>
      workspaceSourcePlan(initialData, reviewUnits, activeUnitId, reviewMode),
    [activeUnitId, initialData, reviewMode, reviewUnits],
  );

  useEffect(() => {
    if (!store || !intentReady) return;
    store.protect([
      ...(plan.activePath ? [plan.activePath] : []),
      ...plan.nextPaths,
      ...plan.previewPaths,
    ]);
    let cancelled = false;
    const immediate: Promise<unknown>[] = [];
    /** Schedules intent without turning a prefetch failure into an unhandled rejection. */
    const request = (path: string, priority: WorkspaceSourcePriority) => {
      immediate.push(store.request(path, priority).catch(() => undefined));
    };
    if (plan.activePath) request(plan.activePath, "active");
    for (const path of plan.nextPaths) request(path, "next");
    for (const path of plan.previewPaths) request(path, "preview");
    if (reviewMode === "files") {
      const paths = reviewFileCardsInTreeOrder(
        reviewFileEntries(initialData.files, reviewUnits),
      ).map(({ path }) => path);
      const index = paths.indexOf(plan.activePath ?? "");
      const ahead = [
        ...paths.slice(index + 1),
        ...paths.slice(0, Math.max(0, index)),
      ];
      void Promise.all(immediate).then(() =>
        store.prefetch(ahead, () => cancelled),
      );
    }
    return () => {
      cancelled = true;
    };
  }, [initialData.files, intentReady, plan, reviewMode, reviewUnits, store]);

  // Reading the external revision materializes a fresh view whenever a file
  // settles or leaves the cache, without coupling source ownership to React.
  const units = useMemo(() => {
    void sourceRevision;
    return materializeUnits(reviewUnits, store);
  }, [reviewUnits, store, sourceRevision]);
  const setUnits: Dispatch<SetStateAction<ReviewUnit[]>> = useCallback(
    (update) => {
      setReviewLedger((current) => {
        const ledgerUnits =
          current.snapshotId === snapshotId
            ? current.units
            : initialData.units.map(reviewUnitWithoutSource);
        const materialized = materializeUnits(ledgerUnits, store);
        const next =
          typeof update === "function" ? update(materialized) : update;
        return {
          snapshotId,
          serverUnits:
            current.snapshotId === snapshotId
              ? current.serverUnits
              : initialData.units,
          units: next.map(reviewUnitWithoutSource),
        };
      });
    },
    [initialData.units, snapshotId, store],
  );
  const fileContexts = useMemo(() => {
    void sourceRevision;
    return initialData.fileContexts.map(
      (context) => store?.result(context.path)?.context ?? context,
    );
  }, [initialData.fileContexts, store, sourceRevision]);
  const { hydratedUnitIds, settledUnitIds } = useMemo(() => {
    void sourceRevision;
    const hydrated = new Set<string>();
    const settled = new Set<string>();
    for (const unit of store ? reviewUnits : []) {
      const status = store?.status(unit.path);
      if (status !== "ready" && status !== "error") continue;
      settled.add(unit.id);
      if (
        status === "ready" &&
        (unit.kind === "binary" || unit.currentBlobId || unit.previousBlobId)
      ) {
        hydrated.add(unit.id);
      }
    }
    return { hydratedUnitIds: hydrated, settledUnitIds: settled };
  }, [reviewUnits, store, sourceRevision]);
  const sourceStatus = useCallback(
    (path: string | undefined): WorkspaceSourceStatus =>
      store?.status(path) ?? "idle",
    [store],
  );
  const prepareSourcePath = useCallback(
    (
      path: string,
      priority: WorkspaceSourcePriority = "active",
      retry = false,
    ) =>
      retry
        ? (store?.retry(path, priority) ??
          Promise.reject(new Error("No source snapshot")))
        : (store?.request(path, priority) ??
          Promise.reject(new Error("No source snapshot"))),
    [store],
  );
  const retainSourcePath = useCallback(
    (path: string) => store?.retainPath(path),
    [store],
  );
  const activeStatus = sourceStatus(plan.activePath);

  return {
    fileContexts,
    hydratedUnitIds,
    /**
     * The same units without their source text. The list and its entries change
     * only with a review decision, never because a file finished loading.
     */
    ledgerUnits: reviewUnits,
    prepareSourcePath,
    retainSourcePath,
    settledUnitIds,
    setUnits,
    // Until the restored review position starts loading, the active source is
    // still on its way: report it as pending rather than as unavailable.
    sourceHydrationPending:
      Boolean(store) &&
      Boolean(plan.activePath) &&
      (activeStatus === "idle" ||
        activeStatus === "queued" ||
        activeStatus === "loading"),
    sourceStatus,
    units,
  };
}
