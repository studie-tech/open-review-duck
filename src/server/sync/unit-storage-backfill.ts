import { setTimeout as sleep } from "node:timers/promises";
import {
  and,
  asc,
  eq,
  getTableName,
  gt,
  inArray,
  isNull,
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
  runAdaptiveBatch,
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
 * How long a snapshot the backfill cannot convert is set aside before a
 * sweep tries it again, so sweeps do not retry it in a loop.
 */
const SET_ASIDE_DAYS = 7;

/**
 * How many rows each kind of backfill step handles at once; see
 * {@link adaptiveBatchSizes}.
 *
 * - `units`: units one conversion step writes as versions and file arrays.
 * - `concepts`: concepts whose member arrays one step fills.
 * - `graphEdges`: units whose dependency edges one read returns.
 * - `reviewKeys`: review state rows one statement gives subject keys.
 */
const batchSizes = adaptiveBatchSizes({
  units: { start: 2_000, min: 100, max: 2_000 },
  concepts: { start: 250, min: 10, max: 1_000 },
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
  "units",
  "graphs",
  "reviewKeys",
] as const;

export type UnitStorageBackfillPhase =
  (typeof UNIT_STORAGE_BACKFILL_PHASES)[number];

/** One transaction of the backfill, as {@link UnitStorageBackfillOptions.observe} sees it. */
export interface UnitStorageBackfillSlice {
  /** What the transaction did. */
  step:
    | "plan"
    | "readUnits"
    | "writeVersions"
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
  /** The parts to run; every part by default. */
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
  /** Called after each transaction. */
  observe?: (slice: UnitStorageBackfillSlice) => void;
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

/** Raised when a sweep has run as many transactions as it may. */
class SliceLimitReached extends Error {}

/** Raised when a snapshot is retired or converted while a sweep works on it. */
class SnapshotUnavailable extends Error {}

/**
 * Raised when the snapshot a conversion compares with is retired, so the
 * conversion has to start over against the one before it.
 */
class PredecessorRetired extends Error {}

/** Raised when a step times out even at its smallest batch. */
class BackfillStalled extends Error {}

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
function setAsideKey(phase: "units" | "graphs", snapshotId: string) {
  return `unit-storage-backfill:${phase}:set-aside:${snapshotId}`;
}

/** Excludes the snapshots one part of the backfill set aside. */
function notSetAside(phase: "units" | "graphs", snapshotId: SQL) {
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
 * Three parts run in order, each resuming where the last sweep stopped:
 *
 * - `units`: each snapshot with `unitStorage = 1`, newest first within its
 *   pull request, gets versions for its units (a new version takes the id of
 *   the newest unit row it stands for, so ids held by clients keep naming
 *   it), unit arrays on its files, member arrays on every concept of every
 *   layout, version ids on the review state of its units, and its counts.
 *   `unitStorage = 2` is written last, with the counts.
 * - `graphs`: each snapshot whose unit dependencies are only rows of
 *   `review_unit_dependency` gets its encoded graph. The rows stay.
 * - `reviewKeys`: sign-offs, waits and comments still without their review
 *   subject's keys get them from their unit.
 *
 * Versions and file arrays are written together under the subject's
 * publication lock, so a version is listed by the moment it is committed and
 * version collection, which takes the same lock, never sees it unlisted. A
 * subject that is publishing is left for a later sweep, and so is any
 * snapshot older than one the sweep had to leave, so versions keep being
 * created newest first. Every statement is bounded, batched ones shrink when
 * they time out, and the sweep idles after each transaction for as long as
 * it took.
 */
export async function backfillUnitStorage(
  db: Database,
  deadline = Date.now() + DEFAULT_SWEEP_MILLISECONDS,
  options: UnitStorageBackfillOptions = {},
): Promise<UnitStorageBackfillSweep> {
  const bounded = boundedTransactions(db, deadline);
  const phases = new Set(options.phases ?? UNIT_STORAGE_BACKFILL_PHASES);
  const idleRatio = options.idleRatio ?? 1;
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
   * lock when `lockKey` is given, then idles.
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
    const result = await bounded(work, {
      statementMilliseconds: BACKFILL_STATEMENT_MILLISECONDS,
      ...(lockKey ? { lockKey, skipIfLocked: true } : {}),
    });
    const milliseconds = performance.now() - started;
    options.observe?.({
      step,
      snapshotId,
      rows: rows ? rows(result) : 0,
      milliseconds,
    });
    const idle = Math.min(milliseconds * idleRatio, deadline - Date.now());
    if (idle > 0) await sleep(idle);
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
    phase: "units" | "graphs",
    snapshotId: string,
    reason: string,
  ) => {
    console.warn(
      `The unit storage backfill set snapshot ${snapshotId} aside: ${reason}`,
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

  try {
    if (phases.has("units")) {
      await convertSnapshots({ slice, batched, setAside, sweep, options });
    }
    if (phases.has("graphs")) {
      await convertDependencyGraphs({
        slice,
        batched,
        setAside,
        sweep,
        options,
      });
    }
    if (phases.has("reviewKeys")) {
      await keyReviewState({ slice, batched, sweep, options });
    }
  } catch (cause) {
    if (
      cause instanceof SweepDeadlineReached ||
      cause instanceof SliceLimitReached
    ) {
      return { ...sweep, more: true };
    }
    throw cause;
  }
  return sweep;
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
    phase: "units" | "graphs",
    snapshotId: string,
    reason: string,
  ) => Promise<void>;
  sweep: UnitStorageBackfillSweep;
}

/**
 * Converts every snapshot still stored as unit rows only, one pull request at
 * a time and newest snapshot first.
 */
async function convertSnapshots(
  context: SweepContext & { options: UnitStorageBackfillOptions },
) {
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
    // A snapshot older than one this sweep had to leave waits for it, so
    // each version is created from the newest unit it stands for.
    if (leftBehind === snapshot.pullRequestId) continue;
    try {
      const outcome = await convertSnapshot(context, snapshot);
      if (outcome === "converted") context.sweep.snapshots += 1;
    } catch (cause) {
      if (
        cause instanceof PublicationBusy ||
        cause instanceof PredecessorRetired ||
        cause instanceof BackfillStalled
      ) {
        if (cause instanceof BackfillStalled) {
          console.warn(
            `The unit storage backfill left snapshot ${snapshot.id} for now: a step kept timing out`,
            cause,
          );
        }
        context.sweep.more = true;
        leftBehind = snapshot.pullRequestId;
        continue;
      }
      throw cause;
    }
  }
}

/**
 * Converts one snapshot. Returns `converted` once it has `unitStorage = 2`,
 * `gone` when it was retired or converted meanwhile, and `setAside` when its
 * units cannot be stored as versions.
 */
async function convertSnapshot(
  context: SweepContext & { options: UnitStorageBackfillOptions },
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
    // Files an earlier sweep converted are done, review state included.
    const pending = plan.files.filter((file) => !file.converted);
    while (pending.length > 0) {
      await batched(
        "units",
        async (size) => {
          const { files, units } = takeFiles([...pending], sliceUnits(size));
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
          pending.splice(0, files.length);
          return units;
        },
        (units, size) => units >= sliceUnits(size),
      );
    }
    await fillConceptMembers(context, snapshotId);
    await slice("publish", (tx) => publishSnapshot(tx, snapshotId), {
      lockKey,
      snapshotId,
    });
  } catch (cause) {
    if (cause instanceof SnapshotUnavailable) return "gone";
    throw cause;
  }
  return "converted";
}

/** What a conversion knows about a snapshot before it reads any unit. */
type SnapshotPlan =
  | "gone"
  | { unlisted: string }
  | { predecessorId: string | undefined; files: PlannedFile[] };

/**
 * Reads what converting a snapshot takes: the snapshot published before it,
 * which decides which units existed before, and its files with the number
 * of units each holds.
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
  return {
    predecessorId: predecessor?.id,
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
 * Points the review state of these units at their versions: the version id
 * on sign-offs, comments, AI jobs and findings, and the subject keys on
 * sign-offs, waits and comments that lack them. Rows that already name a
 * version or key keep it. Returns how many rows it changed.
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
    ${textArray(units.map(({ stableKey }) => stableKey))},
    ${textArray(units.map(({ path }) => path))},
    ${textArray(units.map(({ contentHash }) => contentHash))}
  ) as link("unitId", "versionId", "stableKey", path, "contentHash")`;
  const subject = sql`${pullRequestId}::uuid`;
  let linked = 0;
  for (const statement of [
    sql`
      update ${sql.identifier(getTableName(signOffs))} as row set
        "unitVersionId" = coalesce(row."unitVersionId", link."versionId"),
        "pullRequestId" = coalesce(row."pullRequestId", ${subject}),
        "stableKey" = coalesce(row."stableKey", link."stableKey")
      from ${link}
      where row."unitId" = link."unitId"
        and (row."unitVersionId" is null or row."pullRequestId" is null
          or row."stableKey" is null)`,
    sql`
      update ${sql.identifier(getTableName(reviewWaits))} as row set
        "pullRequestId" = coalesce(row."pullRequestId", ${subject}),
        "stableKey" = coalesce(row."stableKey", link."stableKey"),
        "contentHash" = coalesce(row."contentHash", link."contentHash")
      from ${link}
      where row."unitId" = link."unitId"
        and (row."pullRequestId" is null or row."stableKey" is null
          or row."contentHash" is null)`,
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
      throw new Error(`Concept member ${unitId} has no unit version`);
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
 * Completes a snapshot's conversion under the publication lock: fills the
 * member arrays of any concept written since they were filled, stores the
 * counts its file arrays give, and marks it as stored both ways.
 */
async function publishSnapshot(tx: Transaction, snapshotId: string) {
  await assertConvertible(tx, snapshotId, undefined);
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
    throw new Error(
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
 * Stores an encoded dependency graph for every published snapshot whose
 * dependencies are only `review_unit_dependency` rows, newest first. A
 * snapshot with an edge to a unit outside it cannot be numbered; it is set
 * aside and keeps reading its rows.
 */
async function convertDependencyGraphs(
  context: SweepContext & { options: UnitStorageBackfillOptions },
) {
  const snapshotTable = sql.identifier(getTableName(reviewSnapshots));
  const graphTable = sql.identifier(
    getTableName(reviewSnapshotDependencyGraphs),
  );
  const unitTable = sql.identifier(getTableName(reviewUnits));
  const pending = await context.slice(
    "plan",
    async (tx) =>
      (
        await tx.execute<{ id: string }>(sql`
          select snapshot.id from ${snapshotTable} snapshot
          where snapshot.version > 0
            and ${inSubjects(context.options.pullRequestIds, sql`snapshot."pullRequestId"`)}
            and not exists (
              select 1 from ${graphTable} graph where graph."snapshotId" = snapshot.id)
            and exists (
              select 1 from ${unitTable} unit where unit."snapshotId" = snapshot.id)
            and ${notSetAside("graphs", sql`snapshot.id`)}
          order by snapshot."createdAt" desc, snapshot.id desc`)
      ).rows,
    { rows: (rows) => rows.length },
  );
  for (const { id: snapshotId } of pending) {
    try {
      await convertDependencyGraph(context, snapshotId);
    } catch (cause) {
      if (!(cause instanceof BackfillStalled)) throw cause;
      console.warn(
        `The unit storage backfill left the graph of snapshot ${snapshotId} for now: a read kept timing out`,
        cause,
      );
      context.sweep.more = true;
    }
  }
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
 * The lease that lets one unit storage backfill run at a time, whether in a
 * maintenance run or in its durable workflow; see {@link drainLease}.
 */
export const unitStorageBackfillLease = drainLease("unit-storage-backfill");

/** How long each sweep of the durable backfill may run. */
export const UNIT_STORAGE_BACKFILL_SWEEP_MILLISECONDS = 30_000;

/**
 * Runs one sweep of the durable backfill and reports whether it should
 * sweep again after its pause.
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
  if (!(await unitStorageBackfillLease.renew(db, generation))) {
    return {
      snapshots: 0,
      versions: 0,
      graphs: 0,
      reviewKeys: 0,
      setAside: 0,
      more: false,
    };
  }
  const sweep = await backfillUnitStorage(
    db,
    Date.now() + UNIT_STORAGE_BACKFILL_SWEEP_MILLISECONDS,
  );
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
