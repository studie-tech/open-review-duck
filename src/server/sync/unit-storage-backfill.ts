import { setTimeout as sleep } from "node:timers/promises";
import {
  and,
  asc,
  eq,
  getTableName,
  gt,
  inArray,
  isNull,
  like,
  ne,
  or,
  type SQL,
  sql,
} from "drizzle-orm";
import {
  aiJobs,
  aiReviewFindings,
  pullRequests,
  rateLimits,
  reviewComments,
  reviewConceptLayouts,
  reviewConceptMembers,
  reviewConcepts,
  reviewSnapshotDependencyGraphs,
  reviewSnapshots,
  reviewUnitDependencies,
  reviewUnits,
  reviewUnitVersions,
  reviewWaits,
  signOffs,
  snapshotFiles,
} from "@/drizzle/schema";
import type { db as database } from "~/server/db";
import {
  adaptiveBatchSizes,
  isStatementTimeout,
  runAdaptiveBatch,
  type SavedBatchSize,
} from "~/server/db/adaptive-batches";
import {
  encodeUnitDependencyGraph,
  snapshotUnitOrder,
  unitDependencyGraphFromAdjacency,
} from "~/server/review/unit-dependency-graph";
import {
  boundedTransactions,
  SweepDeadlineReached,
} from "./bounded-transactions";
import { drainLease } from "./drain-lease";
import { digestKey, UNIT_FLAGS } from "./persist-snapshot-analysis";
import { snapshotPublicationLockKey } from "./publication-lock";
import { PublicationBusy } from "./snapshot-deletion";
import { unitVersionDigest, unitVersionPayloadOfRow } from "./unit-version";

type Database = typeof database;
type Transaction = Parameters<Parameters<Database["transaction"]>[0]>[0];

/**
 * The longest any statement of the backfill may run. Batched statements
 * that reach it are repeated with a smaller batch.
 */
const BACKFILL_STATEMENT_MILLISECONDS = 5_000;

/** How long a sweep runs when its caller sets no deadline. */
const DEFAULT_SWEEP_MILLISECONDS = 25_000;

/** How many versions one statement inserts or looks up by digest. */
const VERSION_STATEMENT_BATCH_SIZE = 500;

/** How many units one read of a snapshot's units for its graph returns. */
const GRAPH_UNIT_READ_SIZE = 5_000;

/**
 * How long each sweep of dependency graphs in the durable backfill may run.
 * The largest graphs take far longer to read than the other parts' steps,
 * so they get sweeps of their own.
 */
export const UNIT_STORAGE_GRAPH_SWEEP_MILLISECONDS = 120_000;

/**
 * How long a graph must have ahead for a deadline that cuts it off to count
 * as a failed attempt: about a whole graph sweep.
 */
const WHOLE_GRAPH_ATTEMPT_MILLISECONDS = 100_000;

/**
 * How long a snapshot the backfill cannot convert is set aside before a
 * sweep tries it again, so sweeps do not retry it in a loop.
 */
const SET_ASIDE_DAYS = 7;

/**
 * In how many sweeps a snapshot's work may time out or outlast the sweep
 * before the snapshot is set aside.
 */
const MAXIMUM_STALLS = 3;

/** How long the record of what a conversion compared with is kept. */
const COMPARISON_DAYS = 30;

/**
 * How many rows each kind of backfill step handles at once; see
 * {@link adaptiveBatchSizes}.
 *
 * - `units`: units one conversion step writes as versions and file arrays.
 * - `reviewState`: units whose sign-offs and waits, or whose flags, one
 *   statement rewrites.
 * - `concepts`: concepts whose member arrays one step fills.
 * - `conceptChecks`: snapshots one statement looks for concepts to fill in.
 * - `graphEdges`: units whose dependency edges one read returns.
 * - `reviewKeys`: review state rows one statement gives subject keys.
 */
const batchSizes = adaptiveBatchSizes({
  units: { start: 2_000, min: 100, max: 2_000 },
  reviewState: { start: 500, min: 50, max: 2_000 },
  concepts: { start: 250, min: 10, max: 1_000 },
  conceptChecks: { start: 200, min: 1, max: 1_000 },
  graphEdges: { start: 2_000, min: 100, max: 10_000 },
  reviewKeys: { start: 1_000, min: 100, max: 5_000 },
});

type BatchKind = keyof typeof batchSizes.limits;

/** Forgets the batch sizes this process learned, as a new process would. */
export function forgetUnitStorageBackfillBatchSizes() {
  batchSizes.forget();
}

/** The parts of the backfill a sweep can run, in the order it runs them. */
export const UNIT_STORAGE_BACKFILL_PHASES = [
  "concepts",
  "units",
  "graphs",
  "reviewKeys",
] as const;

export type UnitStorageBackfillPhase =
  (typeof UNIT_STORAGE_BACKFILL_PHASES)[number];

/**
 * The parts a sweep runs unless told otherwise. Checking stored snapshots
 * for concepts to fill in is left to the nightly maintenance run.
 */
export const UNIT_STORAGE_BACKFILL_SWEEP_PHASES = [
  "units",
  "graphs",
  "reviewKeys",
] as const satisfies readonly UnitStorageBackfillPhase[];

/** One transaction of the backfill, as {@link UnitStorageBackfillOptions.observe} sees it. */
export interface UnitStorageBackfillSlice {
  /** What the transaction did. */
  step:
    | "plan"
    | "readUnits"
    | "writeVersions"
    | "compare"
    | "linkReviewState"
    | "concepts"
    | "publish"
    | "readGraph"
    | "writeGraph"
    | "reviewKeys";
  snapshotId?: string;
  /** Rows the transaction read or wrote. */
  rows: number;
  milliseconds: number;
}

export interface UnitStorageBackfillOptions {
  /** The parts to run; {@link UNIT_STORAGE_BACKFILL_SWEEP_PHASES} by default. */
  phases?: readonly UnitStorageBackfillPhase[];
  /** Only these review subjects; every one by default. */
  pullRequestIds?: readonly string[];
  /**
   * How long the sweep idles after each transaction, as a multiple of that
   * transaction's own time. The default 1 keeps the database busy with the
   * backfill at most half of the sweep.
   */
  idleRatio?: number;
  /** The most transactions the sweep runs before it stops with work left. */
  maxSlices?: number;
  /** The most units one conversion step writes, below the learned size. */
  unitsPerSlice?: number;
  /** Called after each transaction; the sweep waits for it. */
  observe?: (slice: UnitStorageBackfillSlice) => void | Promise<void>;
  /**
   * The generation of {@link unitStorageBackfillLease} the sweep runs under.
   * Each transaction then holds the lease and checks it still owns it, so a
   * sweep whose lease was taken commits nothing more and stops.
   */
  leaseGeneration?: number;
}

/** What one backfill sweep did. */
export interface UnitStorageBackfillSweep {
  /** Snapshots whose units the sweep stored as versions. */
  snapshots: number;
  /** Unit versions the sweep created. */
  versions: number;
  /** Dependency graphs the sweep stored. */
  graphs: number;
  /** Sign-offs, waits and comments the sweep gave their subject keys. */
  reviewKeys: number;
  /** Snapshots set aside because they cannot be converted. */
  setAside: number;
  /** Whether the sweep left work that a later one should do. */
  more: boolean;
}

/** Raised when a sweep stops before its deadline with work left. */
class SweepStopped extends Error {}

/** Raised when a sweep has run as many transactions as it may. */
class SliceLimitReached extends SweepStopped {}

/** Raised when the lease a sweep runs under has been taken from it. */
class LeaseLost extends SweepStopped {}

/** Raised when a snapshot is retired or converted while a sweep works on it. */
class SnapshotUnavailable extends Error {}

/**
 * Raised when the snapshot a conversion compares with is retired. A later
 * sweep plans the conversion again against the snapshot before it, and
 * compares the files already converted with that one too.
 */
class PredecessorRetired extends Error {}

/** Raised when a step times out even at its smallest batch. */
class BackfillStalled extends Error {}

/**
 * Raised when what a snapshot holds cannot be converted, so another attempt
 * would fail the same way.
 */
class Unconvertible extends Error {}

/** The SQLSTATE of a database error, looking through the errors wrapping it. */
function sqlState(cause: unknown) {
  for (
    let current: unknown = cause, depth = 0;
    current && typeof current === "object" && depth < 4;
    current = (current as { cause?: unknown }).cause, depth++
  ) {
    const code = (current as { code?: unknown }).code;
    if (typeof code === "string" && /^[0-9A-Z]{5}$/.test(code)) return code;
  }
  return undefined;
}

/**
 * The SQLSTATE classes of errors about the data or the statement itself
 * (data exceptions, integrity violations, statement errors, and errors
 * raised by triggers), which another attempt at the same work would raise
 * again.
 */
const DETERMINISTIC_STATE_CLASSES = new Set(["22", "23", "42", "P0"]);

/**
 * Whether an error would end the same way however often the work is
 * attempted. Anything else, such as a deadlock, a serialization failure, a
 * lost connection, a lock not available, a server running short of
 * resources or shutting down, or an error the backfill does not know, may
 * pass, so the work is attempted again in a later sweep.
 */
function isDeterministic(cause: unknown) {
  if (cause instanceof Unconvertible) return true;
  const state = sqlState(cause);
  return (
    state !== undefined && DETERMINISTIC_STATE_CLASSES.has(state.slice(0, 2))
  );
}

/** The unit columns a conversion reads, besides the version payload. */
const unitColumns = {
  id: reviewUnits.id,
  stableKey: reviewUnits.stableKey,
  path: reviewUnits.path,
  language: reviewUnits.language,
  kind: reviewUnits.kind,
  name: reviewUnits.name,
  signature: reviewUnits.signature,
  startLine: reviewUnits.startLine,
  endLine: reviewUnits.endLine,
  startByte: reviewUnits.startByte,
  endByte: reviewUnits.endByte,
  previousStartByte: reviewUnits.previousStartByte,
  previousEndByte: reviewUnits.previousEndByte,
  relatedRanges: reviewUnits.relatedRanges,
  contentHash: reviewUnits.contentHash,
  semanticHash: reviewUnits.semanticHash,
  changeType: reviewUnits.changeType,
  complexity: reviewUnits.complexity,
  changedLineCount: reviewUnits.changedLineCount,
  currentBlobId: reviewUnits.currentBlobId,
  previousBlobId: reviewUnits.previousBlobId,
  reviewOrder: reviewUnits.reviewOrder,
  depth: reviewUnits.depth,
  requiresReReview: reviewUnits.requiresReReview,
};

type StoredUnit = Pick<
  typeof reviewUnits.$inferSelect,
  keyof typeof unitColumns
>;

/** A snapshot still stored as unit rows only, as the backfill finds it. */
type PendingSnapshot = {
  id: string;
  pullRequestId: string;
  version: number;
  analysisVersion: number;
  repositoryId: string;
  number: number;
  externalId: string;
};

/** One file of a snapshot being converted. */
interface PlannedFile {
  id: string;
  path: string;
  /** Whether its unit arrays are written already. */
  converted: boolean;
  units: number;
}

/** A uuid list as one array parameter of a statement. */
function uuidArray(ids: readonly string[]) {
  return sql`${sql.param([...ids])}::uuid[]`;
}

/** A text list as one array parameter of a statement. */
function textArray(values: readonly string[]) {
  return sql`${sql.param([...values])}::text[]`;
}

/** The key under which a snapshot one part of the backfill skips is set aside. */
function setAsideKey(phase: BackfillPart, snapshotId: string) {
  return `unit-storage-backfill:${phase}:set-aside:${snapshotId}`;
}

/** Excludes the snapshots one part of the backfill set aside. */
function notSetAside(phase: BackfillPart, snapshotId: SQL) {
  const limits = sql.identifier(getTableName(rateLimits));
  return sql`not exists (
    select 1 from ${limits} aside
    where aside.key = ${`unit-storage-backfill:${phase}:set-aside:`} || ${snapshotId}::text
      and aside."expiresAt" > now()
  )`;
}

/** Keeps a snapshot query to the review subjects a sweep is limited to. */
function inSubjects(
  pullRequestIds: readonly string[] | undefined,
  pullRequestId: SQL,
) {
  return pullRequestIds
    ? sql`${pullRequestId} = any(${uuidArray(pullRequestIds)})`
    : sql`true`;
}

/**
 * Splits files into runs of at most `size` units each, in path order. A
 * file is never split, so a file with more units runs alone.
 */
function takeFiles(queue: PlannedFile[], size: number) {
  const taken: PlannedFile[] = [];
  let units = 0;
  while (queue.length > 0) {
    const next = queue[0] as PlannedFile;
    if (taken.length > 0 && units + next.units > size) break;
    taken.push(next);
    units += next.units;
    queue.shift();
  }
  return { files: taken, units };
}

/**
 * Stores the snapshots that only have unit rows as unit versions, a bounded
 * transaction at a time, until the deadline.
 *
 * The parts run in order, each resuming where the last sweep stopped:
 *
 * - `concepts`: snapshots stored both ways are checked, a bounded number per
 *   sweep from where the last check stopped, for concepts still without
 *   member arrays, which only a writer racing a conversion could leave, and
 *   those get them. It only runs when asked for.
 * - `units`: each snapshot with `unitStorage = 1`, newest first within its
 *   pull request, gets versions for its units (a new version takes the id of
 *   the newest unit row it stands for, so ids held by clients keep naming
 *   it), unit arrays on its files, version ids on the review state of its
 *   units, member arrays on every concept of every layout, and its counts.
 *   `unitStorage = 2` is written last, with the counts.
 * - `graphs`: each snapshot whose unit dependencies are only rows of
 *   `review_unit_dependency` gets its encoded graph. The rows stay.
 * - `reviewKeys`: once no snapshot waits for `units`, sign-offs, waits and
 *   comments still without their review subject's keys get them from their
 *   unit.
 *
 * Versions and file arrays are written together under the subject's
 * publication lock, so a version is listed by the moment it is committed and
 * version collection, which takes the same lock, never sees it unlisted. A
 * subject that is publishing is left for a later sweep, and so is any
 * snapshot older than one the sweep did not convert, so versions keep being
 * created newest first. Every statement is bounded, batched ones shrink when
 * they time out, and the sweep idles after each transaction for as long as
 * it took, whether it succeeded or not. The batch sizes learned are kept in
 * the database, so a new process starts from them. A part whose own planning
 * times out leaves its work for a later sweep, and the parts after it run.
 *
 * A snapshot or graph whose work keeps timing out or failing in ways that
 * may pass is left for a later sweep, and set aside after
 * {@link MAXIMUM_STALLS} such sweeps; one whose conversion fails in a way
 * that would fail again is set aside at once with the error. Either way the
 * sweep goes on with the rest.
 */
export async function backfillUnitStorage(
  db: Database,
  deadline = Date.now() + DEFAULT_SWEEP_MILLISECONDS,
  options: UnitStorageBackfillOptions = {},
): Promise<UnitStorageBackfillSweep> {
  const bounded = boundedTransactions(db, deadline);
  const phases = new Set<UnitStorageBackfillPhase>(
    options.phases ?? UNIT_STORAGE_BACKFILL_SWEEP_PHASES,
  );
  const idleRatio = options.idleRatio ?? 1;
  const startedAt = Date.now();
  const sweep: UnitStorageBackfillSweep = {
    snapshots: 0,
    versions: 0,
    graphs: 0,
    reviewKeys: 0,
    setAside: 0,
    more: false,
  };
  let slices = 0;

  /**
   * Runs one transaction of the backfill, under the subject's publication
   * lock when `lockKey` is given, then idles for as long as it took.
   */
  const slice = async <T>(
    step: UnitStorageBackfillSlice["step"],
    work: (tx: Transaction) => Promise<T>,
    {
      lockKey,
      snapshotId,
      rows,
    }: {
      lockKey?: string;
      snapshotId?: string;
      rows?: (result: T) => number;
    } = {},
  ) => {
    if (options.maxSlices !== undefined && slices >= options.maxSlices) {
      throw new SliceLimitReached();
    }
    slices += 1;
    const started = performance.now();
    /** Idles for as long as the transaction took, within the deadline. */
    const idle = async (milliseconds: number) => {
      const pause = Math.min(milliseconds * idleRatio, deadline - Date.now());
      if (pause > 0) await sleep(pause);
    };
    const { leaseGeneration } = options;
    const held =
      leaseGeneration === undefined
        ? work
        : async (tx: Transaction) => {
            if (!(await unitStorageBackfillLease.hold(tx, leaseGeneration))) {
              throw new LeaseLost();
            }
            return work(tx);
          };
    let result: T;
    try {
      result = await bounded(held, {
        statementMilliseconds: BACKFILL_STATEMENT_MILLISECONDS,
        ...(lockKey ? { lockKey, skipIfLocked: true } : {}),
      });
    } catch (cause) {
      if (!(cause instanceof SweepDeadlineReached)) {
        await idle(performance.now() - started);
      }
      throw cause;
    }
    const milliseconds = performance.now() - started;
    await options.observe?.({
      step,
      snapshotId,
      rows: rows ? rows(result) : 0,
      milliseconds,
    });
    await idle(milliseconds);
    return result;
  };

  /** Runs a batched step at its learned size, shrinking it on timeouts. */
  const batched = <T>(
    kind: BatchKind,
    attempt: (size: number) => Promise<T>,
    full: (result: T, size: number) => boolean,
  ) =>
    runAdaptiveBatch(
      batchSizes,
      kind,
      attempt,
      full,
      (message, cause) => new BackfillStalled(message, { cause }),
    );

  /** Sets a snapshot aside for one part of the backfill. */
  const setAside = async (
    phase: BackfillPart,
    snapshotId: string,
    reason: string,
  ) => {
    console.warn(
      `The unit storage backfill set snapshot ${snapshotId} aside from ${phase}: ${reason}`,
    );
    sweep.setAside += 1;
    await slice("plan", (tx) =>
      tx
        .insert(rateLimits)
        .values({
          key: setAsideKey(phase, snapshotId),
          count: 0,
          expiresAt: sql`now() + ${`${SET_ASIDE_DAYS} days`}::interval`,
        })
        .onConflictDoUpdate({
          target: rateLimits.key,
          set: { expiresAt: sql`excluded."expiresAt"` },
        }),
    );
  };

  /**
   * Handles what stopped one snapshot's work in a part of the backfill:
   * work that must wait is left for a later sweep, an error that would end
   * the same way again sets the snapshot aside, and anything else, such as
   * a step that keeps timing out or a deadlock, counts a stall. The sweep's
   * own limits pass through.
   */
  const settle = async (
    phase: BackfillPart,
    snapshotId: string,
    cause: unknown,
  ) => {
    if (
      cause instanceof SweepDeadlineReached ||
      cause instanceof SweepStopped
    ) {
      throw cause;
    }
    sweep.more = true;
    if (
      cause instanceof PublicationBusy ||
      cause instanceof PredecessorRetired
    ) {
      return;
    }
    if (isDeterministic(cause)) {
      console.error(
        `The unit storage backfill could not convert snapshot ${snapshotId}`,
        cause,
      );
      await setAside(
        phase,
        snapshotId,
        cause instanceof Error ? cause.message : String(cause),
      );
      return;
    }
    await stalled(
      phase,
      snapshotId,
      cause instanceof BackfillStalled || isStatementTimeout(cause)
        ? "a step kept timing out"
        : `a step failed${sqlState(cause) ? ` with ${sqlState(cause)}` : ""}`,
      cause,
    );
  };

  /**
   * Counts one sweep in which a snapshot's work could not finish, and sets
   * the snapshot aside once that has happened {@link MAXIMUM_STALLS} times.
   */
  const stalled = async (
    phase: BackfillPart,
    snapshotId: string,
    reason: string,
    cause?: unknown,
  ) => {
    console.warn(
      `The unit storage backfill left snapshot ${snapshotId} for now: ${reason}`,
      ...(cause ? [cause] : []),
    );
    const stalls = await slice("plan", (tx) =>
      countStall(tx, stallKey(phase, snapshotId)),
    );
    if (stalls >= MAXIMUM_STALLS) {
      await setAside(phase, snapshotId, `${reason} in ${stalls} sweeps`);
    }
  };

  const context: SweepContext = {
    slice,
    batched,
    setAside,
    settle,
    stalled,
    sweep,
    options,
    deadline,
    startedAt,
  };

  /**
   * Runs one part of the sweep. A part whose own work times out, or fails in
   * a way that may pass, is left for a later sweep, and the parts after it
   * still run; the sweep's own limits end the sweep.
   */
  const part = async (
    phase: UnitStorageBackfillPhase,
    run: () => Promise<unknown>,
  ) => {
    try {
      await run();
    } catch (cause) {
      if (
        cause instanceof SweepDeadlineReached ||
        cause instanceof SweepStopped ||
        isDeterministic(cause)
      ) {
        throw cause;
      }
      sweep.more = true;
      console.warn(
        `The unit storage backfill left its ${phase} for a later sweep`,
        cause,
      );
    }
  };

  try {
    try {
      await restoreBatchSizes(bounded);
    } catch (cause) {
      if (cause instanceof SweepDeadlineReached) throw cause;
      console.warn(
        "The unit storage backfill could not take over its batch sizes",
        cause,
      );
    }
    if (phases.has("concepts")) {
      await part("concepts", () => checkStoredConcepts(context));
    }
    let unitsWaiting = false;
    if (phases.has("units")) {
      const before = sweep.more;
      sweep.more = false;
      await part("units", () => convertSnapshots(context));
      unitsWaiting = sweep.more;
      sweep.more ||= before;
    }
    if (phases.has("graphs")) {
      await part("graphs", () => convertDependencyGraphs(context));
    }
    if (phases.has("reviewKeys")) {
      // Converting a snapshot keys its review state itself, so the separate
      // pass waits until no snapshot is left to convert.
      if (unitsWaiting) sweep.more = true;
      else await part("reviewKeys", () => keyReviewState(context));
    }
  } catch (cause) {
    if (
      cause instanceof SweepDeadlineReached ||
      cause instanceof SweepStopped
    ) {
      return { ...sweep, more: true };
    }
    throw cause;
  } finally {
    await saveBatchSizes(db);
  }
  return sweep;
}

/** The parts of the backfill that set snapshots aside. */
type BackfillPart = "units" | "graphs" | "concepts";

/** The key counting the sweeps in which a snapshot's work could not finish. */
function stallKey(phase: BackfillPart, snapshotId: string) {
  return `unit-storage-backfill:${phase}:stalls:${snapshotId}`;
}

/**
 * Counts one more stall under `key` and returns the count. A count whose
 * time has run out starts again at one.
 */
async function countStall(tx: Transaction, key: string) {
  const [row] = await tx
    .insert(rateLimits)
    .values({
      key,
      count: 1,
      expiresAt: sql`now() + ${`${SET_ASIDE_DAYS} days`}::interval`,
    })
    .onConflictDoUpdate({
      target: rateLimits.key,
      set: {
        count: sql`case when ${rateLimits.expiresAt} > now()
          then ${rateLimits.count} + 1 else 1 end`,
        expiresAt: sql`excluded."expiresAt"`,
      },
    })
    .returning({ count: rateLimits.count });
  return row?.count ?? 1;
}

/** The prefix of the keys under which learned batch sizes are kept. */
const BATCH_SIZE_KEY = "unit-storage-backfill:batch:";

/** The prefix of the keys under which sizes that timed out are kept. */
const CEILING_KEY = "unit-storage-backfill:ceiling:";

/** How long a learned batch size is kept for the next process. */
const BATCH_SIZE_DAYS = 2;

/**
 * Takes over the batch sizes earlier sweeps learned, so a new process does
 * not learn them again by timing out.
 */
async function restoreBatchSizes(
  bounded: ReturnType<typeof boundedTransactions>,
) {
  const rows = await bounded(
    (tx) =>
      tx
        .select({
          key: rateLimits.key,
          count: rateLimits.count,
          expiresAt: rateLimits.expiresAt,
        })
        .from(rateLimits)
        .where(
          and(
            or(
              like(rateLimits.key, `${BATCH_SIZE_KEY}%`),
              like(rateLimits.key, `${CEILING_KEY}%`),
            ),
            gt(rateLimits.expiresAt, sql`now()`),
          ),
        ),
    { statementMilliseconds: BACKFILL_STATEMENT_MILLISECONDS },
  );
  const saved = new Map<string, SavedBatchSize<string>>();
  for (const { key, count, expiresAt } of rows) {
    const ceiling = key.startsWith(CEILING_KEY);
    const kind = key.slice((ceiling ? CEILING_KEY : BATCH_SIZE_KEY).length);
    const entry = saved.get(kind) ?? { kind, size: count };
    if (ceiling) {
      entry.ceiling = { size: count, until: expiresAt.getTime() };
    } else {
      entry.size = count;
    }
    saved.set(kind, entry);
  }
  batchSizes.restore([...saved.values()]);
}

/** Keeps the batch sizes this process learned for the next one. */
async function saveBatchSizes(db: Database) {
  const saved = batchSizes.saved();
  if (saved.length === 0) return;
  try {
    await db
      .insert(rateLimits)
      .values(
        saved.flatMap(({ kind, size, ceiling }) => [
          {
            key: `${BATCH_SIZE_KEY}${kind}`,
            count: size,
            expiresAt: sql`now() + ${`${BATCH_SIZE_DAYS} days`}::interval`,
          },
          ...(ceiling
            ? [
                {
                  key: `${CEILING_KEY}${kind}`,
                  count: ceiling.size,
                  expiresAt: new Date(ceiling.until),
                },
              ]
            : []),
        ]),
      )
      .onConflictDoUpdate({
        target: rateLimits.key,
        set: {
          count: sql`excluded.count`,
          expiresAt: sql`excluded."expiresAt"`,
        },
      });
  } catch (cause) {
    console.warn(
      "The unit storage backfill could not keep its batch sizes",
      cause,
    );
  }
}

/** The transaction runner one sweep shares among its parts. */
type Slice = <T>(
  step: UnitStorageBackfillSlice["step"],
  work: (tx: Transaction) => Promise<T>,
  options?: {
    lockKey?: string;
    snapshotId?: string;
    rows?: (result: T) => number;
  },
) => Promise<T>;

/** The batched step runner one sweep shares among its parts. */
type Batched = <T>(
  kind: BatchKind,
  attempt: (size: number) => Promise<T>,
  full: (result: T, size: number) => boolean,
) => Promise<{ result: T; size: number }>;

interface SweepContext {
  slice: Slice;
  batched: Batched;
  setAside: (
    phase: BackfillPart,
    snapshotId: string,
    reason: string,
  ) => Promise<void>;
  settle: (
    phase: BackfillPart,
    snapshotId: string,
    cause: unknown,
  ) => Promise<void>;
  stalled: (
    phase: BackfillPart,
    snapshotId: string,
    reason: string,
    cause?: unknown,
  ) => Promise<void>;
  sweep: UnitStorageBackfillSweep;
  options: UnitStorageBackfillOptions;
  deadline: number;
  startedAt: number;
}

/**
 * Converts every snapshot still stored as unit rows only, one pull request at
 * a time and newest snapshot first.
 */
async function convertSnapshots(context: SweepContext) {
  const snapshotTable = sql.identifier(getTableName(reviewSnapshots));
  const pullRequestTable = sql.identifier(getTableName(pullRequests));
  const pending = await context.slice(
    "plan",
    async (tx) =>
      (
        await tx.execute<PendingSnapshot>(sql`
          select snapshot.id, snapshot."pullRequestId", snapshot.version,
                 snapshot."analysisVersion", subject."repositoryId",
                 subject.number, subject."externalId"
          from ${snapshotTable} snapshot
          join ${pullRequestTable} subject on subject.id = snapshot."pullRequestId"
          where snapshot."unitStorage" = 1 and snapshot.version > 0
            and ${inSubjects(context.options.pullRequestIds, sql`snapshot."pullRequestId"`)}
            and ${notSetAside("units", sql`snapshot.id`)}
          order by snapshot."pullRequestId", snapshot.version desc`)
      ).rows,
    { rows: (rows) => rows.length },
  );
  let leftBehind: string | undefined;
  for (const snapshot of pending) {
    // A snapshot older than one this sweep did not convert waits for it, so
    // each version is created from the newest unit it stands for.
    if (leftBehind === snapshot.pullRequestId) {
      context.sweep.more = true;
      continue;
    }
    try {
      const outcome = await convertSnapshot(context, snapshot);
      if (outcome === "converted") context.sweep.snapshots += 1;
      if (outcome === "setAside") leftBehind = snapshot.pullRequestId;
    } catch (cause) {
      leftBehind = snapshot.pullRequestId;
      await context.settle("units", snapshot.id, cause);
    }
  }
}

/**
 * Converts one snapshot. Returns `converted` once it has `unitStorage = 2`,
 * `gone` when it was retired or converted meanwhile, and `setAside` when its
 * units cannot be stored as versions.
 */
async function convertSnapshot(
  context: SweepContext,
  snapshot: PendingSnapshot,
): Promise<"converted" | "gone" | "setAside"> {
  const { slice, batched } = context;
  const snapshotId = snapshot.id;
  const lockKey = snapshotPublicationLockKey(snapshot);
  const plan = await slice("plan", (tx) => planSnapshot(tx, snapshot), {
    snapshotId,
  });
  if (plan === "gone") return "gone";
  if ("unlisted" in plan) {
    await context.setAside(
      "units",
      snapshotId,
      `units of ${plan.unlisted} have no file in their snapshot`,
    );
    return "setAside";
  }
  /** How many units a conversion step writes at this batch size. */
  const sliceUnits = (size: number) =>
    Math.min(size, context.options.unitsPerSlice ?? size);

  try {
    // Files converted while another snapshot was compared with are compared
    // again, so every file's flags name the same previous snapshot.
    if (plan.comparedWith !== plan.predecessorId) {
      await compareAgain(context, snapshot, plan);
    }
    const pending = plan.files.filter((file) => !file.converted);
    while (pending.length > 0) {
      await batched(
        "units",
        async (size) => {
          const { files, units } = takeFiles([...pending], sliceUnits(size));
          try {
            const rows = await slice(
              "readUnits",
              (tx) => readUnits(tx, snapshot, plan.predecessorId, files),
              { snapshotId, rows: (rows) => rows.length },
            );
            const created = await slice(
              "writeVersions",
              (tx) =>
                writeVersions(tx, snapshot, plan.predecessorId, files, rows),
              { lockKey, snapshotId, rows: () => rows.length },
            );
            context.sweep.versions += created;
          } catch (cause) {
            // A file is never split, so a smaller batch would time out on
            // the same file again.
            if (files.length === 1 && isStatementTimeout(cause)) {
              throw new BackfillStalled(
                `${files[0]?.path} with ${units} units timed out on its own`,
                { cause },
              );
            }
            throw cause;
          }
          pending.splice(0, files.length);
          return units;
        },
        (units, size) => units >= sliceUnits(size),
      );
    }
    await linkReviewState(context, snapshot, plan.files);
    await fillConceptMembers(context, snapshotId);
    await slice(
      "publish",
      (tx) => publishSnapshot(tx, snapshot, plan.predecessorId),
      { lockKey, snapshotId },
    );
  } catch (cause) {
    if (cause instanceof SnapshotUnavailable) return "gone";
    throw cause;
  }
  return "converted";
}

/** What a conversion knows about a snapshot before it reads any unit. */
type SnapshotPlan = "gone" | { unlisted: string } | ConversionPlan;

interface ConversionPlan {
  /** The snapshot published before, which decides which units existed before. */
  predecessorId: string | undefined;
  /**
   * The previous snapshot the files converted so far were compared with:
   * the predecessor when none was converted, and {@link UNKNOWN_COMPARISON}
   * when no record of it is left.
   */
  comparedWith: string | undefined;
  files: PlannedFile[];
}

/** Marks that no record says what converted files were compared with. */
const UNKNOWN_COMPARISON = "unknown";

/**
 * The key recording which previous snapshot a snapshot's converted files
 * were compared with; `none` when it had none.
 */
function comparisonKey(snapshotId: string, predecessorId?: string) {
  return `${comparisonPrefix(snapshotId)}${predecessorId ?? "none"}`;
}

/** What every {@link comparisonKey} of a snapshot starts with. */
function comparisonPrefix(snapshotId: string) {
  return `unit-storage-backfill:units:compared:${snapshotId}:`;
}

/** What every key counting a snapshot's finished files starts with. */
function progressPrefix(snapshotId: string) {
  return `unit-storage-backfill:units:progress:${snapshotId}:`;
}

/**
 * The key counting how many files, in path order, one step of a snapshot's
 * conversion has finished: `link`, or `compare:<previous snapshot>`.
 */
function progressKey(snapshotId: string, step: string) {
  return `${progressPrefix(snapshotId)}${step}`;
}

/** How many files the step counted under `key` has finished. */
async function readProgress(tx: Transaction, key: string) {
  const [row] = await tx
    .select({ count: rateLimits.count })
    .from(rateLimits)
    .where(and(eq(rateLimits.key, key), gt(rateLimits.expiresAt, sql`now()`)))
    .limit(1);
  return row?.count ?? 0;
}

/** Records that the step counted under `key` has finished `files` files. */
async function saveProgress(tx: Transaction, key: string, files: number) {
  await tx
    .insert(rateLimits)
    .values({
      key,
      count: files,
      expiresAt: sql`now() + ${`${COMPARISON_DAYS} days`}::interval`,
    })
    .onConflictDoUpdate({
      target: rateLimits.key,
      set: { count: sql`excluded.count`, expiresAt: sql`excluded."expiresAt"` },
    });
}

/** The keys a snapshot's conversion keeps while it is under way. */
function conversionKeys(snapshotId: string) {
  return or(
    like(rateLimits.key, `${comparisonPrefix(snapshotId)}%`),
    like(rateLimits.key, `${progressPrefix(snapshotId)}%`),
    eq(rateLimits.key, stallKey("units", snapshotId)),
  );
}

/**
 * Reads what converting a snapshot takes: the snapshot published before it,
 * which decides which units existed before, its files with the number of
 * units each holds, and what the files converted so far were compared with.
 */
async function planSnapshot(
  tx: Transaction,
  snapshot: PendingSnapshot,
): Promise<SnapshotPlan> {
  const snapshotTable = sql.identifier(getTableName(reviewSnapshots));
  const fileTable = sql.identifier(getTableName(snapshotFiles));
  const unitTable = sql.identifier(getTableName(reviewUnits));
  const {
    rows: [current],
  } = await tx.execute<{ version: number; unitStorage: number }>(sql`
    select version, "unitStorage" from ${snapshotTable} where id = ${snapshot.id}`);
  if (!current || current.version <= 0 || current.unitStorage !== 1) {
    return "gone";
  }
  const {
    rows: [predecessor],
  } = await tx.execute<{ id: string }>(sql`
    select id from ${snapshotTable}
    where "pullRequestId" = ${snapshot.pullRequestId}
      and version > 0 and version < ${current.version}
    order by version desc
    limit 1`);
  const { rows: files } = await tx.execute<{
    id: string;
    path: string;
    converted: boolean;
  }>(sql`
    select id, path, "unitIds" is not null as converted
    from ${fileTable} where "snapshotId" = ${snapshot.id}`);
  const { rows: counts } = await tx.execute<{ path: string; units: number }>(
    sql`
    select path, count(*)::int as units
    from ${unitTable} where "snapshotId" = ${snapshot.id}
    group by path`,
  );
  const unitsByPath = new Map(counts.map(({ path, units }) => [path, units]));
  const paths = new Set(files.map(({ path }) => path));
  const unlisted = counts.find(({ path }) => !paths.has(path));
  if (unlisted) return { unlisted: unlisted.path };
  let comparedWith = predecessor?.id;
  if (files.some(({ converted }) => converted)) {
    const prefix = comparisonPrefix(snapshot.id);
    const [record] = await tx
      .select({ key: rateLimits.key })
      .from(rateLimits)
      .where(like(rateLimits.key, `${prefix}%`))
      .limit(1);
    const recorded = record?.key.slice(prefix.length);
    comparedWith =
      recorded === undefined
        ? UNKNOWN_COMPARISON
        : recorded === "none"
          ? undefined
          : recorded;
  }
  return {
    predecessorId: predecessor?.id,
    comparedWith,
    files: files
      .map((file) => ({ ...file, units: unitsByPath.get(file.path) ?? 0 }))
      .sort((left, right) =>
        left.path < right.path ? -1 : left.path > right.path ? 1 : 0,
      ),
  };
}

/** A unit row ready to be written as a version. */
type PreparedUnit = StoredUnit & {
  digest: Buffer;
  existedBefore: boolean;
  versionId: string;
};

/**
 * Reads the units of these files and computes their version digests, and
 * which of them the snapshot before had.
 */
async function readUnits(
  tx: Transaction,
  snapshot: PendingSnapshot,
  predecessorId: string | undefined,
  files: readonly PlannedFile[],
): Promise<PreparedUnit[]> {
  const paths = files.filter(({ units }) => units > 0).map(({ path }) => path);
  if (paths.length === 0) return [];
  const rows: StoredUnit[] = await tx
    .select(unitColumns)
    .from(reviewUnits)
    .where(
      and(
        eq(reviewUnits.snapshotId, snapshot.id),
        inArray(reviewUnits.path, paths),
      ),
    );
  const before = new Set<string>();
  if (predecessorId) {
    const unitTable = sql.identifier(getTableName(reviewUnits));
    const { rows: keys } = await tx.execute<{ stableKey: string }>(sql`
      select "stableKey" from ${unitTable}
      where "snapshotId" = ${predecessorId}
        and "stableKey" = any(${textArray(rows.map(({ stableKey }) => stableKey))})`);
    for (const { stableKey } of keys) before.add(stableKey);
  }
  return rows.map((row) => ({
    ...row,
    digest: unitVersionDigest(
      unitVersionPayloadOfRow(row, snapshot.analysisVersion),
    ),
    existedBefore: before.has(row.stableKey),
    versionId: row.id,
  }));
}

/**
 * Refuses to go on unless the snapshot is still published and stored as
 * rows only, and the snapshot it is compared with is still published.
 */
async function assertConvertible(
  tx: Transaction,
  snapshotId: string,
  predecessorId: string | undefined,
) {
  const snapshotTable = sql.identifier(getTableName(reviewSnapshots));
  const { rows } = await tx.execute<{
    id: string;
    version: number;
    unitStorage: number;
  }>(sql`
    select id, version, "unitStorage" from ${snapshotTable}
    where id = any(${uuidArray(predecessorId ? [snapshotId, predecessorId] : [snapshotId])})`);
  const current = rows.find(({ id }) => id === snapshotId);
  if (!current || current.version <= 0 || current.unitStorage !== 1) {
    throw new SnapshotUnavailable();
  }
  if (predecessorId) {
    const predecessor = rows.find(({ id }) => id === predecessorId);
    if (!predecessor || predecessor.version <= 0) {
      throw new PredecessorRetired();
    }
  }
}

/**
 * Writes the versions of these files' units, the files' unit arrays and the
 * version ids on the units' review state, in one transaction under the
 * publication lock. A unit whose payload the pull request already has a
 * version of names that version; every other unit gets a new version with
 * the unit's own id. Returns how many versions it created, and sets each
 * unit's `versionId`.
 */
async function writeVersions(
  tx: Transaction,
  snapshot: PendingSnapshot,
  predecessorId: string | undefined,
  files: readonly PlannedFile[],
  units: PreparedUnit[],
) {
  await assertConvertible(tx, snapshot.id, predecessorId);
  const idByDigest = new Map<string, string>();
  /** Reads the versions the pull request already has for these digests. */
  const readExisting = async (digests: readonly Buffer[]) => {
    for (
      let offset = 0;
      offset < digests.length;
      offset += VERSION_STATEMENT_BATCH_SIZE
    ) {
      const existing = await tx
        .select({
          id: reviewUnitVersions.id,
          payloadDigest: reviewUnitVersions.payloadDigest,
        })
        .from(reviewUnitVersions)
        .where(
          and(
            eq(reviewUnitVersions.pullRequestId, snapshot.pullRequestId),
            inArray(
              reviewUnitVersions.payloadDigest,
              digests.slice(offset, offset + VERSION_STATEMENT_BATCH_SIZE),
            ),
          ),
        );
      for (const { id, payloadDigest } of existing) {
        idByDigest.set(digestKey(payloadDigest), id);
      }
    }
  };
  await readExisting(units.map(({ digest }) => digest));
  const missing = units.filter(
    ({ digest }) => !idByDigest.has(digestKey(digest)),
  );
  let created = 0;
  for (
    let offset = 0;
    offset < missing.length;
    offset += VERSION_STATEMENT_BATCH_SIZE
  ) {
    const inserted = await tx
      .insert(reviewUnitVersions)
      .values(
        missing
          .slice(offset, offset + VERSION_STATEMENT_BATCH_SIZE)
          .map((unit) => ({
            id: unit.id,
            pullRequestId: snapshot.pullRequestId,
            payloadDigest: unit.digest,
            ...unitVersionPayloadOfRow(unit, snapshot.analysisVersion),
          })),
      )
      .onConflictDoNothing({
        target: [
          reviewUnitVersions.pullRequestId,
          reviewUnitVersions.payloadDigest,
        ],
      })
      .returning({
        id: reviewUnitVersions.id,
        payloadDigest: reviewUnitVersions.payloadDigest,
      });
    created += inserted.length;
    for (const { id, payloadDigest } of inserted) {
      idByDigest.set(digestKey(payloadDigest), id);
    }
  }
  const conflicted = missing.filter(
    ({ digest }) => !idByDigest.has(digestKey(digest)),
  );
  if (conflicted.length > 0) {
    await readExisting(conflicted.map(({ digest }) => digest));
  }
  for (const unit of units) {
    const id = idByDigest.get(digestKey(unit.digest));
    if (!id)
      throw new Error(`Review unit version ${unit.stableKey} was not saved`);
    unit.versionId = id;
  }

  const unitsByPath = new Map<string, PreparedUnit[]>();
  for (const unit of units) {
    const pathUnits = unitsByPath.get(unit.path);
    if (pathUnits) pathUnits.push(unit);
    else unitsByPath.set(unit.path, [unit]);
  }
  const fileRows = files.map((file) => {
    const fileUnits = (unitsByPath.get(file.path) ?? []).sort(
      (left, right) =>
        left.reviewOrder - right.reviewOrder ||
        (left.stableKey < right.stableKey
          ? -1
          : left.stableKey > right.stableKey
            ? 1
            : 0),
    );
    return {
      id: file.id,
      unitIds: fileUnits.map(({ versionId }) => versionId),
      unitReviewOrders: fileUnits.map(({ reviewOrder }) => reviewOrder),
      unitDepths: fileUnits.map(({ depth }) => depth),
      unitFlags: fileUnits.map(
        (unit) =>
          (unit.requiresReReview ? UNIT_FLAGS.requiresReReview : 0) |
          (unit.existedBefore ? UNIT_FLAGS.existedBefore : 0) |
          (unit.kind === "file" ? UNIT_FLAGS.fileContext : 0),
      ),
    };
  });
  await linkUnitState(tx, snapshot.pullRequestId, units);
  await recordComparison(tx, snapshot.id, predecessorId);
  const fileTable = sql.identifier(getTableName(snapshotFiles));
  await tx.execute(sql`
    update ${fileTable} as file set
      "unitIds" = item."unitIds",
      "unitReviewOrders" = item."unitReviewOrders",
      "unitDepths" = item."unitDepths",
      "unitFlags" = item."unitFlags"
    from jsonb_to_recordset(${JSON.stringify(fileRows)}::jsonb) as item(
      id uuid,
      "unitIds" uuid[],
      "unitReviewOrders" integer[],
      "unitDepths" integer[],
      "unitFlags" smallint[]
    )
    where file.id = item.id and file."snapshotId" = ${snapshot.id}`);
  return created;
}

/**
 * Points the review state of these units that is written without the
 * publication lock at their versions: the version id on comments, AI jobs
 * and findings, and the subject keys on comments that lack them. Rows that
 * already name a version or key keep it. Returns how many rows it changed.
 * Sign-offs and waits, of which there are many more, are linked once the
 * whole snapshot is converted; see {@link linkReviewState}.
 */
async function linkUnitState(
  tx: Transaction,
  pullRequestId: string,
  units: readonly PreparedUnit[],
) {
  if (units.length === 0) return 0;
  const link = sql`unnest(
    ${uuidArray(units.map(({ id }) => id))},
    ${uuidArray(units.map(({ versionId }) => versionId))},
    ${textArray(units.map(({ path }) => path))}
  ) as link("unitId", "versionId", path)`;
  const subject = sql`${pullRequestId}::uuid`;
  let linked = 0;
  for (const statement of [
    sql`
      update ${sql.identifier(getTableName(reviewComments))} as row set
        "unitVersionId" = coalesce(row."unitVersionId", link."versionId"),
        "pullRequestId" = coalesce(row."pullRequestId", ${subject}),
        path = coalesce(row.path, link.path)
      from ${link}
      where row."unitId" = link."unitId"
        and (row."unitVersionId" is null or row."pullRequestId" is null
          or row.path is null)`,
    sql`
      update ${sql.identifier(getTableName(aiJobs))} as row
      set "unitVersionId" = link."versionId"
      from ${link}
      where row."unitId" = link."unitId" and row."unitVersionId" is null`,
    sql`
      update ${sql.identifier(getTableName(aiReviewFindings))} as row
      set "unitVersionId" = link."versionId"
      from ${link}
      where row."unitId" = link."unitId" and row."unitVersionId" is null`,
  ]) {
    linked += (await tx.execute(statement)).rowCount ?? 0;
  }
  return linked;
}

/**
 * Records which previous snapshot a snapshot's converted files were
 * compared with, in the transaction that converts them.
 */
async function recordComparison(
  tx: Transaction,
  snapshotId: string,
  predecessorId: string | undefined,
) {
  const key = comparisonKey(snapshotId, predecessorId);
  await tx
    .delete(rateLimits)
    .where(
      and(
        like(rateLimits.key, `${comparisonPrefix(snapshotId)}%`),
        ne(rateLimits.key, key),
      ),
    );
  await tx
    .insert(rateLimits)
    .values({
      key,
      count: 0,
      expiresAt: sql`now() + ${`${COMPARISON_DAYS} days`}::interval`,
    })
    .onConflictDoNothing({ target: rateLimits.key });
}

/**
 * Compares the files a snapshot converted so far with its current previous
 * snapshot again, rewriting whether each unit existed before, a batch of
 * files at a time, and then records the comparison. A conversion that
 * resumes after the snapshot it compared with was retired, or without a
 * record of it, does this before converting more files. Each batch counts
 * the files it finished against that previous snapshot, so a comparison cut
 * off by a sweep goes on after them; one against another previous snapshot
 * starts again.
 */
async function compareAgain(
  context: SweepContext,
  snapshot: PendingSnapshot,
  plan: ConversionPlan,
) {
  const fileTable = sql.identifier(getTableName(snapshotFiles));
  const unitTable = sql.identifier(getTableName(reviewUnits));
  const versionTable = sql.identifier(getTableName(reviewUnitVersions));
  const converted = plan.files.filter(
    ({ converted, units }) => converted && units > 0,
  );
  const previous = plan.predecessorId
    ? sql`exists (
        select 1 from ${unitTable} before
        where before."snapshotId" = ${plan.predecessorId}
          and before."stableKey" = version."stableKey")`
    : sql`false`;
  const progress = `${progressPrefix(snapshot.id)}compare:`;
  const key = `${progress}${plan.predecessorId ?? "none"}`;
  let finished = await context.slice(
    "plan",
    async (tx) => {
      await tx
        .delete(rateLimits)
        .where(
          and(like(rateLimits.key, `${progress}%`), ne(rateLimits.key, key)),
        );
      return readProgress(tx, key);
    },
    { snapshotId: snapshot.id },
  );
  converted.splice(0, finished);
  while (converted.length > 0) {
    await context.batched(
      "reviewState",
      async (size) => {
        const { files, units } = takeFiles([...converted], size);
        const reached = finished + files.length;
        await context.slice(
          "compare",
          async (tx) => {
            await tx.execute(sql`
              update ${fileTable} as file set "unitFlags" = compared.flags
              from (
                select file.id, array_agg(
                  ((member.flag & ${UNIT_FLAGS.requiresReReview | UNIT_FLAGS.fileContext})
                    | case when ${previous} then ${UNIT_FLAGS.existedBefore} else 0 end
                  )::smallint
                  order by member.position) as flags
                from ${fileTable} file
                cross join lateral unnest(file."unitIds", file."unitFlags")
                  with ordinality as member(id, flag, position)
                join ${versionTable} version on version.id = member.id
                where file.id = any(${uuidArray(files.map(({ id }) => id))})
                group by file.id
              ) as compared
              where file.id = compared.id`);
            await saveProgress(tx, key, reached);
          },
          { snapshotId: snapshot.id, rows: () => units },
        );
        finished = reached;
        converted.splice(0, files.length);
        return units;
      },
      (units, size) => units >= size,
    );
  }
  await context.slice(
    "compare",
    async (tx) => {
      await recordComparison(tx, snapshot.id, plan.predecessorId);
      await tx.delete(rateLimits).where(like(rateLimits.key, `${progress}%`));
    },
    { snapshotId: snapshot.id },
  );
  plan.comparedWith = plan.predecessorId;
}

/**
 * Points the sign-offs and waits on a converted snapshot's units at their
 * versions and gives them their subject keys, a small batch of files' units
 * per statement. It runs once every file of the snapshot lists its versions,
 * so the sign-off writers, which hold publication off and read the versions
 * from the files, already name the version of anything they write
 * meanwhile, and no publication lock is needed. Each statement locks the
 * rows it changes in id order before it changes them, so it cannot deadlock
 * with a reviewer's writes, and keeps them only briefly. Rows that already
 * name a version or key keep it. Each statement counts the files it
 * finished, so linking cut off by a sweep goes on after them.
 */
async function linkReviewState(
  context: SweepContext,
  snapshot: PendingSnapshot,
  planned: readonly PlannedFile[],
) {
  const fileTable = sql.identifier(getTableName(snapshotFiles));
  const unitTable = sql.identifier(getTableName(reviewUnits));
  const versionTable = sql.identifier(getTableName(reviewUnitVersions));
  const signOffTable = sql.identifier(getTableName(signOffs));
  const waitTable = sql.identifier(getTableName(reviewWaits));
  const subject = sql`${snapshot.pullRequestId}::uuid`;
  const pending = planned.filter(({ units }) => units > 0);
  const key = progressKey(snapshot.id, "link");
  let finished = await context.slice("plan", (tx) => readProgress(tx, key), {
    snapshotId: snapshot.id,
  });
  pending.splice(0, finished);
  while (pending.length > 0) {
    await context.batched(
      "reviewState",
      async (size) => {
        const { files, units } = takeFiles([...pending], size);
        const reached = finished + files.length;
        const target = sql`target as materialized (
          with listed as materialized (
            select file.path, version."stableKey", version.id
            from ${fileTable} file
            cross join lateral unnest(file."unitIds") as listed(id)
            join ${versionTable} version on version.id = listed.id
            where file.id = any(${uuidArray(files.map(({ id }) => id))})
          )
          select unit.id, unit."stableKey", unit."contentHash",
                 listed.id as "versionId"
          from ${unitTable} unit
          left join listed
            on listed.path = unit.path and listed."stableKey" = unit."stableKey"
          where unit."snapshotId" = ${snapshot.id}
            and unit.path = any(${textArray(files.map(({ path }) => path))})
        )`;
        const linked = await context.slice(
          "linkReviewState",
          async (tx) => {
            const signed = await tx.execute(sql`
              with ${target},
              locked as (
                select row.id, target."versionId", target."stableKey"
                from ${signOffTable} row
                join target on target.id = row."unitId"
                where row."unitVersionId" is null or row."pullRequestId" is null
                  or row."stableKey" is null
                order by row.id
                for update of row
              )
              update ${signOffTable} as row set
                "unitVersionId" = coalesce(row."unitVersionId", locked."versionId"),
                "pullRequestId" = coalesce(row."pullRequestId", ${subject}),
                "stableKey" = coalesce(row."stableKey", locked."stableKey")
              from locked
              where row.id = locked.id`);
            const waited = await tx.execute(sql`
              with ${target},
              locked as (
                select row.id, target."stableKey", target."contentHash"
                from ${waitTable} row
                join target on target.id = row."unitId"
                where row."pullRequestId" is null or row."stableKey" is null
                  or row."contentHash" is null
                order by row.id
                for update of row
              )
              update ${waitTable} as row set
                "pullRequestId" = coalesce(row."pullRequestId", ${subject}),
                "stableKey" = coalesce(row."stableKey", locked."stableKey"),
                "contentHash" = coalesce(row."contentHash", locked."contentHash")
              from locked
              where row.id = locked.id`);
            await saveProgress(tx, key, reached);
            return (signed.rowCount ?? 0) + (waited.rowCount ?? 0);
          },
          { snapshotId: snapshot.id, rows: (rows) => rows },
        );
        context.sweep.reviewKeys += linked;
        finished = reached;
        pending.splice(0, files.length);
        return units;
      },
      (units, size) => units >= size,
    );
  }
}

/**
 * Fills the member arrays of every concept of a snapshot's layouts from
 * their member rows, in member order, a batch of concepts at a time. Only
 * layouts with a concept still to fill are visited.
 */
async function fillConceptMembers(context: SweepContext, snapshotId: string) {
  const conceptTable = sql.identifier(getTableName(reviewConcepts));
  const layoutTable = sql.identifier(getTableName(reviewConceptLayouts));
  const layouts = await context.slice(
    "concepts",
    async (tx) =>
      (
        await tx.execute<{ id: string }>(sql`
          select layout.id from ${layoutTable} layout
          where layout."snapshotId" = ${snapshotId}
            and exists (
              select 1 from ${conceptTable} concept
              where concept."layoutId" = layout.id
                and concept."memberUnitIds" is null)`)
      ).rows,
    { snapshotId, rows: (rows) => rows.length },
  );
  for (const { id: layoutId } of layouts) {
    for (let after: number | undefined, more = true; more; ) {
      const from = after;
      const { result } = await context.batched(
        "concepts",
        (size) =>
          context.slice(
            "concepts",
            async (tx) => {
              const concepts = await tx
                .select({
                  id: reviewConcepts.id,
                  reviewOrder: reviewConcepts.reviewOrder,
                })
                .from(reviewConcepts)
                .where(
                  and(
                    eq(reviewConcepts.layoutId, layoutId),
                    isNull(reviewConcepts.memberUnitIds),
                    from === undefined
                      ? undefined
                      : gt(reviewConcepts.reviewOrder, from),
                  ),
                )
                .orderBy(asc(reviewConcepts.reviewOrder))
                .limit(size);
              const filled = await writeConceptMembers(
                tx,
                snapshotId,
                concepts.map(({ id }) => id),
              );
              return {
                filled,
                taken: concepts.length,
                last: concepts.at(-1)?.reviewOrder,
                size,
              };
            },
            { snapshotId, rows: ({ filled }) => filled },
          ),
        ({ taken }, size) => taken >= size,
      );
      after = result.last;
      more = result.taken >= result.size;
    }
  }
}

/**
 * Writes the member arrays of these concepts of a snapshot from their member
 * rows and returns how many members it named. Each member is named by the
 * version its file lists for it; a concept without members gets an empty
 * array.
 */
async function writeConceptMembers(
  tx: Transaction,
  snapshotId: string,
  conceptIds: readonly string[],
) {
  if (conceptIds.length === 0) return 0;
  const memberTable = sql.identifier(getTableName(reviewConceptMembers));
  const unitTable = sql.identifier(getTableName(reviewUnits));
  const fileTable = sql.identifier(getTableName(snapshotFiles));
  const versionTable = sql.identifier(getTableName(reviewUnitVersions));
  const { rows: members } = await tx.execute<{
    conceptId: string;
    unitId: string;
    versionId: string | null;
  }>(sql`
    with member as materialized (
      select member."conceptId", member."memberOrder", member."unitId",
             unit.path, unit."stableKey"
      from ${memberTable} member
      join ${unitTable} unit on unit.id = member."unitId"
      where member."conceptId" = any(${uuidArray(conceptIds)})
    ),
    listed as materialized (
      select file.path, version."stableKey", version.id
      from ${fileTable} file
      cross join lateral unnest(file."unitIds") as listed(id)
      join ${versionTable} version on version.id = listed.id
      where file."snapshotId" = ${snapshotId}
        and file.path in (select distinct path from member)
    )
    select member."conceptId", member."unitId", listed.id as "versionId"
    from member
    left join listed
      on listed.path = member.path and listed."stableKey" = member."stableKey"
    order by member."conceptId", member."memberOrder"`);
  const membersOf = new Map<string, string[]>(conceptIds.map((id) => [id, []]));
  for (const { conceptId, unitId, versionId } of members) {
    if (!versionId) {
      throw new Unconvertible(`Concept member ${unitId} has no unit version`);
    }
    membersOf.get(conceptId)?.push(versionId);
  }
  const conceptTable = sql.identifier(getTableName(reviewConcepts));
  const rows = [...membersOf].map(([id, memberUnitIds]) => ({
    id,
    memberUnitIds,
  }));
  await tx.execute(sql`
    update ${conceptTable} as concept set "memberUnitIds" = item."memberUnitIds"
    from jsonb_to_recordset(${JSON.stringify(rows)}::jsonb)
      as item(id uuid, "memberUnitIds" uuid[])
    where concept.id = item.id and concept."memberUnitIds" is null`);
  return members.length;
}

/**
 * Completes a snapshot's conversion under the publication lock, once the
 * snapshot it was compared with is still published: fills the member arrays
 * of any concept written since they were filled, points the comments, AI
 * jobs and findings written meanwhile at their versions, stores the counts
 * its file arrays give, and marks it as stored both ways.
 */
async function publishSnapshot(
  tx: Transaction,
  snapshot: PendingSnapshot,
  predecessorId: string | undefined,
) {
  const snapshotId = snapshot.id;
  await assertConvertible(tx, snapshotId, predecessorId);
  const fileTable = sql.identifier(getTableName(snapshotFiles));
  const snapshotTable = sql.identifier(getTableName(reviewSnapshots));
  const layoutTable = sql.identifier(getTableName(reviewConceptLayouts));
  const conceptTable = sql.identifier(getTableName(reviewConcepts));
  const {
    rows: [unconverted],
  } = await tx.execute<{ count: number }>(sql`
    select count(*)::int as count from ${fileTable}
    where "snapshotId" = ${snapshotId} and "unitIds" is null`);
  if (unconverted && unconverted.count > 0) {
    throw new Unconvertible(
      `${unconverted.count} files of snapshot ${snapshotId} have no unit arrays`,
    );
  }
  const { rows: unfilled } = await tx.execute<{ id: string }>(sql`
    select concept.id from ${conceptTable} concept
    join ${layoutTable} layout on layout.id = concept."layoutId"
    where layout."snapshotId" = ${snapshotId}
      and concept."memberUnitIds" is null`);
  await writeConceptMembers(
    tx,
    snapshotId,
    unfilled.map(({ id }) => id),
  );
  await repairUnitState(tx, snapshot);
  await tx.delete(rateLimits).where(conversionKeys(snapshotId));
  await tx.execute(sql`
    update ${snapshotTable} as snapshot set
      "unitStorage" = 2,
      "reviewableUnitCount" = counts.units,
      "changedUnitCount" = counts.changed,
      "reviewableFileCount" = counts.files
    from (
      select
        count(*) filter (where flag & ${UNIT_FLAGS.fileContext} = 0)::int as units,
        count(*) filter (
          where flag & ${UNIT_FLAGS.fileContext} = 0
            and flag & ${UNIT_FLAGS.requiresReReview} <> 0
        )::int as changed,
        count(distinct file.id) filter (
          where flag & ${UNIT_FLAGS.fileContext} = 0
        )::int as files
      from ${fileTable} file
      cross join lateral unnest(file."unitFlags") as member(flag)
      where file."snapshotId" = ${snapshotId}
    ) as counts
    where snapshot.id = ${snapshotId} and snapshot."unitStorage" = 1`);
}

/**
 * Points comments, AI jobs and findings on a snapshot's units that name no
 * version at the version their file lists. Those writers do not hold
 * publication off, so one that read the files before they listed versions
 * can commit a row without one while the snapshot converts. The rows are
 * found through the snapshot's AI jobs and the pull request's comments, not
 * through every unit.
 */
async function repairUnitState(tx: Transaction, snapshot: PendingSnapshot) {
  const fileTable = sql.identifier(getTableName(snapshotFiles));
  const unitTable = sql.identifier(getTableName(reviewUnits));
  const versionTable = sql.identifier(getTableName(reviewUnitVersions));
  const jobTable = sql.identifier(getTableName(aiJobs));
  const findingTable = sql.identifier(getTableName(aiReviewFindings));
  const commentTable = sql.identifier(getTableName(reviewComments));
  /** The version a snapshot's file lists for the unit `unit`. */
  const versionOf = sql`(
    select version.id
    from ${fileTable} file
    cross join lateral unnest(file."unitIds") as listed(id)
    join ${versionTable} version on version.id = listed.id
    where file."snapshotId" = ${snapshot.id} and file.path = unit.path
      and version."stableKey" = unit."stableKey"
    limit 1)`;
  for (const { table, candidates } of [
    {
      table: jobTable,
      candidates: sql`
        select row.id, row."unitId" from ${jobTable} row
        where row."snapshotId" = ${snapshot.id}
          and row."unitId" is not null and row."unitVersionId" is null`,
    },
    {
      table: findingTable,
      candidates: sql`
        select row.id, row."unitId" from ${findingTable} row
        join ${jobTable} job on job.id = row."jobId"
        where job."snapshotId" = ${snapshot.id}
          and row."unitId" is not null and row."unitVersionId" is null`,
    },
    {
      table: commentTable,
      candidates: sql`
        select row.id, row."unitId" from ${commentTable} row
        where row."pullRequestId" = ${snapshot.pullRequestId}
          and row."unitVersionId" is null`,
    },
  ]) {
    await tx.execute(sql`
      update ${table} as target set "unitVersionId" = resolved."versionId"
      from (
        select candidate.id, ${versionOf} as "versionId"
        from (${candidates}) as candidate
        join ${unitTable} unit
          on unit.id = candidate."unitId" and unit."snapshotId" = ${snapshot.id}
      ) as resolved
      where target.id = resolved.id and resolved."versionId" is not null`);
  }
}

/**
 * Stores an encoded dependency graph for every published snapshot whose
 * dependencies are only `review_unit_dependency` rows, newest first. A
 * snapshot with an edge to a unit outside it cannot be numbered; it is set
 * aside and keeps reading its rows.
 */
async function convertDependencyGraphs(context: SweepContext) {
  const snapshotTable = sql.identifier(getTableName(reviewSnapshots));
  const graphTable = sql.identifier(
    getTableName(reviewSnapshotDependencyGraphs),
  );
  const unitTable = sql.identifier(getTableName(reviewUnits));
  const limits = sql.identifier(getTableName(rateLimits));
  const pending = await context.slice(
    "plan",
    async (tx) =>
      (
        await tx.execute<{ id: string }>(sql`
          select snapshot.id from ${snapshotTable} snapshot
          left join ${limits} attempts
            on attempts.key = ${stallKey("graphs", "")} || snapshot.id::text
            and attempts."expiresAt" > now()
          where snapshot.version > 0
            and ${inSubjects(context.options.pullRequestIds, sql`snapshot."pullRequestId"`)}
            and not exists (
              select 1 from ${graphTable} graph where graph."snapshotId" = snapshot.id)
            and exists (
              select 1 from ${unitTable} unit where unit."snapshotId" = snapshot.id)
            and ${notSetAside("graphs", sql`snapshot.id`)}
          order by coalesce(attempts.count, 0), snapshot."createdAt" desc,
                   snapshot.id desc`)
      ).rows,
    { rows: (rows) => rows.length },
  );
  const budget = context.deadline - context.startedAt;
  for (const { id: snapshotId } of pending) {
    // A graph is read whole before it is stored, so one is only started
    // with at least half the sweep ahead; the rest wait for the next sweep.
    const ahead = context.deadline - Date.now();
    if (ahead < budget / 2) {
      context.sweep.more = true;
      return;
    }
    // A graph given a whole graph sweep counts its attempt before it starts,
    // so one that never fits is set aside even if the process ends with it.
    // A graph cut off by a shorter sweep's deadline counts nothing, and one
    // whose step fails counts a stall.
    const whole = ahead >= WHOLE_GRAPH_ATTEMPT_MILLISECONDS;
    if (whole) {
      const attempts = await context.slice("plan", (tx) =>
        countStall(tx, stallKey("graphs", snapshotId)),
      );
      if (attempts > MAXIMUM_STALLS) {
        await context.setAside(
          "graphs",
          snapshotId,
          `its graph did not finish in ${MAXIMUM_STALLS} sweeps`,
        );
        continue;
      }
    }
    try {
      await convertDependencyGraph(context, snapshotId);
      await context.slice("writeGraph", (tx) =>
        tx
          .delete(rateLimits)
          .where(eq(rateLimits.key, stallKey("graphs", snapshotId))),
      );
    } catch (cause) {
      if (whole && !isDeterministic(cause)) {
        if (
          cause instanceof SweepDeadlineReached ||
          cause instanceof SweepStopped
        ) {
          throw cause;
        }
        context.sweep.more = true;
        console.warn(
          `The unit storage backfill left the graph of snapshot ${snapshotId} for now`,
          cause,
        );
        continue;
      }
      await context.settle("graphs", snapshotId, cause);
    }
  }
}

/** The most stored snapshots one sweep checks for concepts to fill in. */
const CONCEPT_CHECK_SNAPSHOTS = 5_000;

/** What the key keeping where the check of stored snapshots stopped starts with. */
const CONCEPT_CHECK_KEY = "unit-storage-backfill:concepts:after:";

/**
 * Keeps the snapshot id after which the next check of stored snapshots goes
 * on, or forgets it so the next check starts from the first snapshot.
 */
async function saveConceptCheckCursor(tx: Transaction, after?: string) {
  await tx
    .delete(rateLimits)
    .where(like(rateLimits.key, `${CONCEPT_CHECK_KEY}%`));
  if (!after) return;
  await tx.insert(rateLimits).values({
    key: `${CONCEPT_CHECK_KEY}${after}`,
    count: 0,
    expiresAt: sql`now() + ${`${SET_ASIDE_DAYS} days`}::interval`,
  });
}

/**
 * Fills the member arrays of concepts on snapshots stored both ways that
 * still lack them, which only a writer racing a conversion could leave.
 * Snapshots are checked in id order, a batch per statement and at most
 * {@link CONCEPT_CHECK_SNAPSHOTS} per sweep, from where the last check
 * stopped; once the check reaches the last snapshot, the next one starts
 * again from the first. Where the check stands is only moved past a batch
 * once its concepts are filled.
 */
async function checkStoredConcepts(context: SweepContext) {
  const snapshotTable = sql.identifier(getTableName(reviewSnapshots));
  const layoutTable = sql.identifier(getTableName(reviewConceptLayouts));
  const conceptTable = sql.identifier(getTableName(reviewConcepts));
  // Only a scan of every subject keeps its place; a scan of named subjects
  // starts at their first snapshot and leaves that place alone.
  const keepsPlace = context.options.pullRequestIds === undefined;
  let after = await context.slice("plan", async (tx) => {
    if (!keepsPlace) return undefined;
    const [row] = await tx
      .select({ key: rateLimits.key })
      .from(rateLimits)
      .where(
        and(
          like(rateLimits.key, `${CONCEPT_CHECK_KEY}%`),
          gt(rateLimits.expiresAt, sql`now()`),
        ),
      )
      .limit(1);
    return row?.key.slice(CONCEPT_CHECK_KEY.length);
  });
  for (let checked = 0; checked < CONCEPT_CHECK_SNAPSHOTS; ) {
    const from = after;
    const remaining = CONCEPT_CHECK_SNAPSHOTS - checked;
    const { result } = await context.batched(
      "conceptChecks",
      (size) =>
        context.slice(
          "concepts",
          async (tx) => {
            const limit = Math.min(size, remaining);
            const { rows } = await tx.execute<{
              id: string;
              unfilled: boolean;
            }>(sql`
              with checked as materialized (
                select snapshot.id from ${snapshotTable} snapshot
                where snapshot."unitStorage" = 2 and snapshot.version > 0
                  ${from === undefined ? sql`` : sql`and snapshot.id > ${from}::uuid`}
                  and ${inSubjects(context.options.pullRequestIds, sql`snapshot."pullRequestId"`)}
                order by snapshot.id
                limit ${limit}
              )
              select checked.id,
                ${notSetAside("concepts", sql`checked.id`)} and exists (
                  select 1 from ${layoutTable} layout
                  join ${conceptTable} concept on concept."layoutId" = layout.id
                  where layout."snapshotId" = checked.id
                    and concept."memberUnitIds" is null
                ) as unfilled
              from checked
              order by checked.id`);
            // The batch before this one is filled in by now.
            if (keepsPlace) await saveConceptCheckCursor(tx, from);
            return { rows, finished: rows.length < limit };
          },
          { rows: ({ rows }) => rows.length },
        ),
      ({ rows }, size) => rows.length >= size,
    );
    for (const { id, unfilled } of result.rows) {
      if (!unfilled) continue;
      try {
        await fillConceptMembers(context, id);
      } catch (cause) {
        await context.settle("concepts", id, cause);
      }
    }
    checked += result.rows.length;
    after = result.finished ? undefined : result.rows.at(-1)?.id;
    if (result.finished) break;
  }
  if (!keepsPlace) return;
  const next = after;
  await context.slice("concepts", (tx) => saveConceptCheckCursor(tx, next));
}

/** Reads one snapshot's dependency rows and stores them as its graph. */
async function convertDependencyGraph(
  context: SweepContext,
  snapshotId: string,
) {
  const units: { id: string; reviewOrder: number; stableKey: string }[] = [];
  for (let after: string | undefined, more = true; more; ) {
    const from = after;
    const walk = await context.slice(
      "readGraph",
      (tx) =>
        tx
          .select({
            id: reviewUnits.id,
            reviewOrder: reviewUnits.reviewOrder,
            stableKey: reviewUnits.stableKey,
          })
          .from(reviewUnits)
          .where(
            and(
              eq(reviewUnits.snapshotId, snapshotId),
              from === undefined ? undefined : gt(reviewUnits.stableKey, from),
            ),
          )
          .orderBy(asc(reviewUnits.stableKey))
          .limit(GRAPH_UNIT_READ_SIZE),
      { snapshotId, rows: (rows) => rows.length },
    );
    units.push(...walk);
    after = walk.at(-1)?.stableKey;
    more = walk.length === GRAPH_UNIT_READ_SIZE;
  }
  const order = snapshotUnitOrder(units);
  units.length = 0;
  const nodeOf = new Map(order.map((id, node) => [id, node]));
  const adjacency: number[][] = Array.from({ length: order.length }, () => []);
  const edgeTable = sql.identifier(getTableName(reviewUnitDependencies));
  let edges = 0;
  let outside = 0;
  for (let offset = 0; offset < order.length; ) {
    const start = offset;
    const { result: rows, size } = await context.batched(
      "graphEdges",
      (size) =>
        context.slice(
          "readGraph",
          async (tx) =>
            (
              await tx.execute<{ unitId: string; dependencyId: string }>(sql`
                select "unitId", "dependencyId" from ${edgeTable}
                where "unitId" = any(${uuidArray(order.slice(start, start + size))})`)
            ).rows,
          { snapshotId, rows: (rows) => rows.length },
        ),
      (_, size) => start + size <= order.length,
    );
    for (const { unitId, dependencyId } of rows) {
      edges += 1;
      const node = nodeOf.get(unitId);
      const target = nodeOf.get(dependencyId);
      if (node === undefined || target === undefined) outside += 1;
      else adjacency[node]?.push(target);
    }
    offset = start + size;
  }
  const graph = unitDependencyGraphFromAdjacency(adjacency);
  if (outside > 0 || graph.edgeCount !== edges) {
    await context.setAside(
      "graphs",
      snapshotId,
      `${outside} of its ${edges} dependency edges leave the snapshot`,
    );
    return;
  }
  const encoded = encodeUnitDependencyGraph(graph);
  const stored = await context.slice(
    "writeGraph",
    async (tx) => {
      // Retention may have deleted the snapshot since its rows were read.
      const [snapshot] = await tx
        .select({ id: reviewSnapshots.id })
        .from(reviewSnapshots)
        .where(eq(reviewSnapshots.id, snapshotId))
        .for("share");
      if (!snapshot) return 0;
      const inserted = await tx
        .insert(reviewSnapshotDependencyGraphs)
        .values({
          snapshotId,
          unitCount: graph.nodeCount,
          edgeCount: graph.edgeCount,
          graph: encoded,
        })
        .onConflictDoNothing({
          target: reviewSnapshotDependencyGraphs.snapshotId,
        })
        .returning({ snapshotId: reviewSnapshotDependencyGraphs.snapshotId });
      return inserted.length;
    },
    { snapshotId, rows: () => graph.edgeCount },
  );
  context.sweep.graphs += stored;
}

/**
 * Gives sign-offs, waits and comments that lack them the keys of their
 * review subject, from their unit and its snapshot, a batch of rows per
 * statement.
 */
async function keyReviewState(
  context: Pick<SweepContext, "slice" | "batched" | "sweep"> & {
    options: UnitStorageBackfillOptions;
  },
) {
  const unitTable = sql.identifier(getTableName(reviewUnits));
  const snapshotTable = sql.identifier(getTableName(reviewSnapshots));
  /** The columns each table takes from its unit, besides the subject. */
  const tables = [
    {
      table: sql.identifier(getTableName(signOffs)),
      columns: sql`"stableKey" = coalesce(row."stableKey", unit."stableKey")`,
    },
    {
      table: sql.identifier(getTableName(reviewWaits)),
      columns: sql`"stableKey" = coalesce(row."stableKey", unit."stableKey"),
        "contentHash" = coalesce(row."contentHash", unit."contentHash")`,
    },
    {
      table: sql.identifier(getTableName(reviewComments)),
      columns: sql`path = coalesce(row.path, unit.path)`,
    },
  ];
  for (const { table, columns } of tables) {
    for (let more = true; more; ) {
      const { result, size } = await context.batched(
        "reviewKeys",
        (size) =>
          context.slice(
            "reviewKeys",
            async (tx) =>
              (
                await tx.execute(sql`
                  with batch as (
                    select row.id from ${table} row
                    where row."pullRequestId" is null
                      and ${
                        context.options.pullRequestIds
                          ? sql`exists (
                              select 1 from ${unitTable} unit
                              join ${snapshotTable} snapshot on snapshot.id = unit."snapshotId"
                              where unit.id = row."unitId"
                                and ${inSubjects(context.options.pullRequestIds, sql`snapshot."pullRequestId"`)})`
                          : sql`true`
                      }
                    limit ${size}
                  )
                  update ${table} as row set
                    "pullRequestId" = snapshot."pullRequestId",
                    ${columns}
                  from batch, ${unitTable} unit, ${snapshotTable} snapshot
                  where row.id = batch.id and unit.id = row."unitId"
                    and snapshot.id = unit."snapshotId"`)
              ).rowCount ?? 0,
            { rows: (rows) => rows },
          ),
        (keyed, size) => keyed >= size,
      );
      context.sweep.reviewKeys += result;
      more = result >= size;
    }
  }
}

/**
 * The format of what the backfill writes. Raise it with every change to
 * what it writes, so a durable backfill still running the code before the
 * change stops when the next maintenance run takes the lease.
 */
export const UNIT_STORAGE_BACKFILL_FORMAT = 1;

/**
 * The lease that lets one unit storage backfill run at a time, whether in a
 * maintenance run or in its durable workflow; see {@link drainLease}.
 */
export const unitStorageBackfillLease = drainLease("unit-storage-backfill", {
  format: UNIT_STORAGE_BACKFILL_FORMAT,
});

/** How long each sweep of the durable backfill may run. */
export const UNIT_STORAGE_BACKFILL_SWEEP_MILLISECONDS = 30_000;

/**
 * Runs one sweep of the durable backfill and reports whether it should
 * sweep again after its pause: a sweep of the other parts, then one of
 * dependency graphs with a budget of its own.
 *
 * A backfill that lost its lease stops without sweeping. Once a sweep leaves
 * nothing behind, or on the backfill's last sweep, the lease is given up, so
 * the next maintenance run that ends with work left starts a new one.
 */
export async function sweepForUnitStorageBackfill(
  db: Database,
  generation: number,
  { last }: { last: boolean },
): Promise<UnitStorageBackfillSweep> {
  const idle: UnitStorageBackfillSweep = {
    snapshots: 0,
    versions: 0,
    graphs: 0,
    reviewKeys: 0,
    setAside: 0,
    more: false,
  };
  if (!(await unitStorageBackfillLease.renew(db, generation))) return idle;
  const rest = await backfillUnitStorage(
    db,
    Date.now() + UNIT_STORAGE_BACKFILL_SWEEP_MILLISECONDS,
    { phases: ["units", "reviewKeys"], leaseGeneration: generation },
  );
  const graphs = (await unitStorageBackfillLease.renew(db, generation))
    ? await backfillUnitStorage(
        db,
        Date.now() + UNIT_STORAGE_GRAPH_SWEEP_MILLISECONDS,
        { phases: ["graphs"], leaseGeneration: generation },
      )
    : { ...idle, more: true };
  const sweep: UnitStorageBackfillSweep = {
    snapshots: rest.snapshots + graphs.snapshots,
    versions: rest.versions + graphs.versions,
    graphs: rest.graphs + graphs.graphs,
    reviewKeys: rest.reviewKeys + graphs.reviewKeys,
    setAside: rest.setAside + graphs.setAside,
    more: rest.more || graphs.more,
  };
  if (
    sweep.more &&
    !last &&
    (await unitStorageBackfillLease.renew(db, generation))
  ) {
    return sweep;
  }
  await unitStorageBackfillLease.release(db, generation);
  return { ...sweep, more: false };
}
