import {
  and,
  asc,
  eq,
  getTableName,
  gt,
  inArray,
  isNull,
  sql,
} from "drizzle-orm";
import {
  reviewConceptDependencies,
  reviewConceptLayouts,
  reviewConceptMembers,
  reviewConcepts,
  reviewSnapshots,
  reviewUnits,
  reviewUnitVersions,
  reviewWaits,
  signOffs,
  snapshotFiles,
} from "@/drizzle/schema";
import {
  clusterReviewConceptSteps,
  validateConceptPartitionSteps,
} from "~/server/analysis/concepts";
import { runCooperatively } from "~/server/analysis/cooperative";
import type { AnalyzedUnit, SourceFile } from "~/server/analysis/types";
import type { db as database } from "~/server/db";
import { persistSnapshotDependencyGraph } from "~/server/review/unit-dependencies";
import {
  hasUnitRows,
  type PublishedUnitStorage,
} from "~/server/review/unit-storage-mode";
import { canCarryReviewWait } from "~/server/review/waiting";
import {
  indexSourceLines,
  persistedUnitSourceRange,
  previousSourceRange,
} from "./source-range";
import {
  unitVersionBlobIds,
  unitVersionDigest,
  unitVersionPayload,
} from "./unit-version";

type Database = typeof database;
type Transaction = Parameters<Parameters<Database["transaction"]>[0]>[0];

// A review unit row has 27 columns; 500 rows stay well inside the protocol's
// 65,535-parameter ceiling while a whole-repository snapshot of ten thousand
// units needs about twenty round trips.
const UNIT_INSERT_BATCH_SIZE = 500;
const CONCEPT_INSERT_BATCH_SIZE = 500;
const CONCEPT_MEMBER_INSERT_BATCH_SIZE = 1_000;
const CONCEPT_DEPENDENCY_INSERT_BATCH_SIZE = 1_000;
const REVIEW_STATE_INSERT_BATCH_SIZE = 500;
// A version row has 26 columns, like a unit row.
const UNIT_VERSION_INSERT_BATCH_SIZE = 500;
/** Stable keys one statement ending waits on changed code names. */
const WAIT_RELEASE_BATCH_SIZE = 1_000;
/** Files of the previous snapshot one read of its units covers. */
const PRIOR_FILE_PAGE_SIZE = 500;

/**
 * The per-snapshot facts `snapshot_file."unitFlags"` records about each unit,
 * as bits.
 */
export const UNIT_FLAGS = {
  /** The unit's semantics differ from the previous snapshot's. */
  requiresReReview: 1,
  /** The previous snapshot has a unit with the same stable key. */
  existedBefore: 2,
  /** A whole-file context unit, which is never reviewed. */
  fileContext: 4,
} as const;

interface SnapshotAnalysisStoredFile {
  file: Pick<SourceFile, "content" | "previousContent">;
  currentBlob?: { id: string } | null;
  previousBlob?: { id: string } | null;
}

/** A unit of the previous snapshot, as publication compares against it. */
export interface PriorUnit {
  stableKey: string;
  semanticHash: string;
  contentHash: string;
}

/** A row a snapshot's units were inserted as, as publication reads it back. */
interface InsertedReviewUnit {
  id: string;
  stableKey: string;
  semanticHash: string;
  contentHash: string;
}

interface PersistSnapshotAnalysisInput {
  snapshotId: string;
  pullRequestId: string;
  /** The `unitStorage` the snapshot was inserted with. */
  unitStorage: PublishedUnitStorage;
  units: AnalyzedUnit[];
  storedFileByPath: ReadonlyMap<string, SnapshotAnalysisStoredFile>;
  /**
   * The snapshot's `snapshot_file` rows by path, which the `review_unit` rows
   * of a snapshot stored both ways name.
   */
  snapshotFileByPath: ReadonlyMap<string, { id: string }>;
  /** The snapshot published before this one, whose review state is carried. */
  priorSnapshot?: { id: string; unitStorage: number };
  priorByKey: ReadonlyMap<string, PriorUnit>;
  reviewImpact: ReadonlyMap<string, boolean>;
  /** The snapshot's unit versions, from {@link publishUnitVersions}. */
  versions: SnapshotUnitVersions;
  partitionFiles: SourceFile[];
  prepared?: PreparedSnapshotAnalysis;
  missingLayoutError: string;
  missingMemberError: (stableKey: string) => string;
}

type PreparedSnapshotAnalysis = Awaited<
  ReturnType<typeof prepareSnapshotAnalysis>
>;

/**
 * Prepares source byte ranges and version digests, and validates concepts,
 * before publication takes a database lock.
 *
 * A repository snapshot holds tens of thousands of units, so the work pauses
 * between files, units and concepts and lets the event loop run whenever it
 * has held it for a short slice: the invocation keeps renewing its queue claim
 * while a large layout is computed.
 */
export function prepareSnapshotAnalysis(
  units: AnalyzedUnit[],
  partitionFiles: SourceFile[],
  storedFileByPath: ReadonlyMap<string, SnapshotAnalysisStoredFile>,
) {
  return runCooperatively(
    snapshotAnalysisSteps(units, partitionFiles, storedFileByPath),
  );
}

/** The steps of `prepareSnapshotAnalysis`. */
function* snapshotAnalysisSteps(
  units: AnalyzedUnit[],
  partitionFiles: SourceFile[],
  storedFileByPath: ReadonlyMap<string, SnapshotAnalysisStoredFile>,
) {
  // Line indexes are built one file at a time and dropped once that file's
  // units have their ranges, so a whole tree's indexes are never held at once.
  const unitsByPath = new Map<string, AnalyzedUnit[]>();
  for (const unit of units) {
    const pathUnits = unitsByPath.get(unit.path);
    if (pathUnits) pathUnits.push(unit);
    else unitsByPath.set(unit.path, [unit]);
  }
  const sourceRanges = new Map<
    string,
    ReturnType<typeof persistedUnitSourceRange> &
      ReturnType<typeof previousSourceRange>
  >();
  // Each unit's version digest, computed here so publication only compares
  // them while it holds the lock.
  const versionDigests = new Map<string, Buffer>();
  for (const [path, pathUnits] of unitsByPath) {
    yield;
    const stored = storedFileByPath.get(path);
    if (!stored) throw new Error(`Source object is missing for ${path}`);
    const fileBoundaries = {
      current: indexSourceLines(stored.file.content),
      previous:
        stored.file.previousContent === undefined
          ? undefined
          : indexSourceLines(stored.file.previousContent),
    };
    for (const unit of pathUnits) {
      const range = {
        ...persistedUnitSourceRange(stored.file, unit, fileBoundaries),
        ...previousSourceRange(
          stored.file.previousContent ?? "",
          unit,
          fileBoundaries.previous,
        ),
      };
      sourceRanges.set(unit.stableKey, range);
      versionDigests.set(
        unit.stableKey,
        unitVersionDigest(unitVersionPayload(unit, range, stored)),
      );
    }
  }
  unitsByPath.clear();
  const reviewableUnits = units.filter(({ kind }) => kind !== "file");
  const conceptDefinitions = yield* clusterReviewConceptSteps(reviewableUnits);
  yield* validateConceptPartitionSteps(
    reviewableUnits,
    conceptDefinitions,
    partitionFiles,
  );
  return { sourceRanges, versionDigests, conceptDefinitions };
}

/**
 * Reports whether a unit needs another review in this snapshot: the previous
 * snapshot has it, and its semantics changed or a change it depends on does.
 */
export function unitRequiresReReview(
  unit: Pick<AnalyzedUnit, "stableKey" | "semanticHash">,
  priorByKey: ReadonlyMap<string, Pick<PriorUnit, "semanticHash">>,
  reviewImpact: ReadonlyMap<string, boolean>,
) {
  const prior = priorByKey.get(unit.stableKey);
  if (!prior) return false;
  return (
    prior.semanticHash !== unit.semanticHash ||
    Boolean(reviewImpact.get(unit.stableKey))
  );
}

/** One snapshot file's units, as its `snapshot_file` row stores them. */
export interface SnapshotFileUnits {
  unitIds: string[];
  unitReviewOrders: number[];
  unitDepths: number[];
  unitFlags: number[];
}

/** The counts a snapshot stores about its reviewable units. */
export interface SnapshotUnitCounts {
  /** Units a reviewer can sign off, leaving out whole-file context units. */
  reviewableUnitCount: number;
  /**
   * Reviewable units flagged as requiring re-review, the `changed` figure of
   * the snapshot's review progress. Units new in this snapshot are not
   * counted.
   */
  changedUnitCount: number;
  /** Files that hold at least one reviewable unit. */
  reviewableFileCount: number;
}

/** A snapshot's units as versions: what its rows record and what it counts. */
export interface SnapshotUnitVersions {
  /** Each unit's version id, by stable key. */
  versionIdByKey: ReadonlyMap<string, string>;
  /** The unit arrays of each file with units, by path. */
  filesByPath: ReadonlyMap<string, SnapshotFileUnits>;
  counts: SnapshotUnitCounts;
  /** How many versions this publication created. */
  created: number;
}

/** The unit arrays of a file without units. */
const NO_FILE_UNITS: SnapshotFileUnits = Object.freeze({
  unitIds: [],
  unitReviewOrders: [],
  unitDepths: [],
  unitFlags: [],
});

/** The unit columns of one `snapshot_file` row of a snapshot. */
export function snapshotFileUnitColumns(
  versions: SnapshotUnitVersions,
  path: string,
): SnapshotFileUnits {
  return versions.filesByPath.get(path) ?? NO_FILE_UNITS;
}

/**
 * Lays a snapshot's units out by file: each file's version ids in review
 * order with their review orders, depths and flags, and the counts the
 * snapshot stores.
 */
export function snapshotUnitMembership(
  units: readonly AnalyzedUnit[],
  versionIdByKey: ReadonlyMap<string, string>,
  priorByKey: ReadonlyMap<string, Pick<PriorUnit, "semanticHash">>,
  reviewImpact: ReadonlyMap<string, boolean>,
) {
  const unitsByPath = new Map<string, AnalyzedUnit[]>();
  for (const unit of units) {
    const pathUnits = unitsByPath.get(unit.path);
    if (pathUnits) pathUnits.push(unit);
    else unitsByPath.set(unit.path, [unit]);
  }
  const filesByPath = new Map<string, SnapshotFileUnits>();
  const counts: SnapshotUnitCounts = {
    reviewableUnitCount: 0,
    changedUnitCount: 0,
    reviewableFileCount: 0,
  };
  for (const [path, pathUnits] of unitsByPath) {
    pathUnits.sort((left, right) => left.reviewOrder - right.reviewOrder);
    const file: SnapshotFileUnits = {
      unitIds: [],
      unitReviewOrders: [],
      unitDepths: [],
      unitFlags: [],
    };
    let reviewable = false;
    for (const unit of pathUnits) {
      const versionId = versionIdByKey.get(unit.stableKey);
      if (!versionId) {
        throw new Error(`Review unit version is missing for ${unit.stableKey}`);
      }
      const changed = unitRequiresReReview(unit, priorByKey, reviewImpact);
      file.unitIds.push(versionId);
      file.unitReviewOrders.push(unit.reviewOrder);
      file.unitDepths.push(unit.depth);
      file.unitFlags.push(
        (changed ? UNIT_FLAGS.requiresReReview : 0) |
          (priorByKey.has(unit.stableKey) ? UNIT_FLAGS.existedBefore : 0) |
          (unit.kind === "file" ? UNIT_FLAGS.fileContext : 0),
      );
      if (unit.kind === "file") continue;
      reviewable = true;
      counts.reviewableUnitCount += 1;
      if (changed) counts.changedUnitCount += 1;
    }
    if (reviewable) counts.reviewableFileCount += 1;
    filesByPath.set(path, file);
  }
  return { filesByPath, counts };
}

/** Writes a payload digest as a map key. */
export function digestKey(digest: Uint8Array) {
  return Buffer.from(
    digest.buffer,
    digest.byteOffset,
    digest.byteLength,
  ).toString("hex");
}

/**
 * Reads the versions a published snapshot lists, by payload digest, so the
 * next snapshot can name the unchanged ones without writing them again.
 *
 * It runs before publication takes its lock. That is safe because only the
 * newest snapshot's versions are reused, and publication refuses to proceed
 * unless that snapshot is still the newest, which retention never deletes.
 */
export async function snapshotUnitVersionsByDigest(
  db: Pick<Database, "execute">,
  snapshotId: string | undefined,
) {
  const byDigest = new Map<string, string>();
  if (!snapshotId) return byDigest;
  const fileTable = sql.identifier(getTableName(snapshotFiles));
  const versionTable = sql.identifier(getTableName(reviewUnitVersions));
  const { rows } = await db.execute<{ id: string; payloadDigest: Buffer }>(sql`
    select version.id, version."payloadDigest"
    from ${fileTable} file
    cross join lateral unnest(file."unitIds") as member(id)
    join ${versionTable} version on version.id = member.id
    where file."snapshotId" = ${snapshotId}`);
  for (const { id, payloadDigest } of rows) {
    byDigest.set(digestKey(payloadDigest), id);
  }
  return byDigest;
}

/**
 * Writes each unit of a new snapshot as a content-addressed version of its
 * pull request, and lays the snapshot's units out for its `snapshot_file`
 * rows.
 *
 * A unit whose payload the previous snapshot already lists reuses that
 * version. Every other unit is inserted; one whose digest an older version
 * of the pull request already has (the code went back to an earlier state)
 * conflicts, and that version is read back instead. Runs under the
 * publication lock, which version collection also takes, so a version read
 * back here is not collected before the snapshot naming it is committed.
 */
export async function publishUnitVersions(
  tx: Transaction,
  input: {
    pullRequestId: string;
    units: AnalyzedUnit[];
    prepared: Pick<PreparedSnapshotAnalysis, "sourceRanges" | "versionDigests">;
    storedFileByPath: ReadonlyMap<string, SnapshotAnalysisStoredFile>;
    priorByKey: ReadonlyMap<string, Pick<PriorUnit, "semanticHash">>;
    reviewImpact: ReadonlyMap<string, boolean>;
    /** The previous snapshot's versions, by digest. */
    previousVersions: ReadonlyMap<string, string>;
  },
): Promise<SnapshotUnitVersions> {
  const versionIdByKey = new Map<string, string>();
  /** Units that need a version of their own, by digest. */
  const missing = new Map<string, { unit: AnalyzedUnit; digest: Buffer }>();
  for (const unit of input.units) {
    const digest = input.prepared.versionDigests.get(unit.stableKey);
    if (!digest)
      throw new Error(`Version digest is missing for ${unit.stableKey}`);
    const key = digestKey(digest);
    const reused = input.previousVersions.get(key);
    if (reused) versionIdByKey.set(unit.stableKey, reused);
    else missing.set(key, { unit, digest });
  }
  const pending = [...missing.values()];
  const idByDigest = new Map<string, string>();
  for (
    let offset = 0;
    offset < pending.length;
    offset += UNIT_VERSION_INSERT_BATCH_SIZE
  ) {
    const batch = pending.slice(
      offset,
      offset + UNIT_VERSION_INSERT_BATCH_SIZE,
    );
    const inserted = await tx
      .insert(reviewUnitVersions)
      .values(
        batch.map(({ unit, digest }) => {
          const storedFile = input.storedFileByPath.get(unit.path);
          const source = input.prepared.sourceRanges.get(unit.stableKey);
          if (!storedFile || !source) {
            throw new Error(`Source range is missing for ${unit.stableKey}`);
          }
          return {
            pullRequestId: input.pullRequestId,
            payloadDigest: digest,
            ...unitVersionPayload(unit, source, storedFile),
          };
        }),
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
    for (const { id, payloadDigest } of inserted) {
      idByDigest.set(digestKey(payloadDigest), id);
    }
  }
  const created = idByDigest.size;
  const conflicted = pending.filter(
    ({ digest }) => !idByDigest.has(digestKey(digest)),
  );
  for (
    let offset = 0;
    offset < conflicted.length;
    offset += UNIT_VERSION_INSERT_BATCH_SIZE
  ) {
    const existing = await tx
      .select({
        id: reviewUnitVersions.id,
        payloadDigest: reviewUnitVersions.payloadDigest,
      })
      .from(reviewUnitVersions)
      .where(
        and(
          eq(reviewUnitVersions.pullRequestId, input.pullRequestId),
          inArray(
            reviewUnitVersions.payloadDigest,
            conflicted
              .slice(offset, offset + UNIT_VERSION_INSERT_BATCH_SIZE)
              .map(({ digest }) => digest),
          ),
        ),
      );
    for (const { id, payloadDigest } of existing) {
      idByDigest.set(digestKey(payloadDigest), id);
    }
  }
  for (const [key, { unit }] of missing) {
    const id = idByDigest.get(key);
    if (!id)
      throw new Error(`Review unit version ${unit.stableKey} was not saved`);
    versionIdByKey.set(unit.stableKey, id);
  }
  return {
    versionIdByKey,
    ...snapshotUnitMembership(
      input.units,
      versionIdByKey,
      input.priorByKey,
      input.reviewImpact,
    ),
    created,
  };
}

/**
 * Reads the units of a published snapshot that the next one is compared
 * against: each unit's stable key and hashes.
 *
 * A snapshot stored as versions is read from its unit arrays, a few hundred
 * files a statement, so a whole repository's units are never held twice while
 * a result arrives; an older one from its `review_unit` rows.
 */
export async function loadPriorUnits(
  db: Pick<Database, "select">,
  snapshot: { id: string; unitStorage: number } | undefined,
): Promise<PriorUnit[]> {
  if (!snapshot) return [];
  if (snapshot.unitStorage < 2) {
    return db
      .select({
        stableKey: reviewUnits.stableKey,
        semanticHash: reviewUnits.semanticHash,
        contentHash: reviewUnits.contentHash,
      })
      .from(reviewUnits)
      .where(eq(reviewUnits.snapshotId, snapshot.id));
  }
  const units: PriorUnit[] = [];
  for (let after: string | undefined; ; ) {
    const files = await db
      .select({ path: snapshotFiles.path })
      .from(snapshotFiles)
      .where(
        and(
          eq(snapshotFiles.snapshotId, snapshot.id),
          after === undefined ? undefined : gt(snapshotFiles.path, after),
        ),
      )
      .orderBy(asc(snapshotFiles.path))
      .limit(PRIOR_FILE_PAGE_SIZE);
    const last = files.at(-1);
    if (!last) return units;
    const member = db
      .select({
        id: sql<string>`unnest(${snapshotFiles.unitIds})`.as("member_id"),
      })
      .from(snapshotFiles)
      .where(
        and(
          eq(snapshotFiles.snapshotId, snapshot.id),
          after === undefined ? undefined : gt(snapshotFiles.path, after),
          sql`${snapshotFiles.path} <= ${last.path}`,
        ),
      )
      .as("prior_member");
    const page = await db
      .select({
        stableKey: reviewUnitVersions.stableKey,
        semanticHash: reviewUnitVersions.semanticHash,
        contentHash: reviewUnitVersions.contentHash,
      })
      .from(member)
      .innerJoin(reviewUnitVersions, eq(reviewUnitVersions.id, member.id));
    for (const unit of page) units.push(unit);
    if (files.length < PRIOR_FILE_PAGE_SIZE) return units;
    after = last.path;
  }
}

/**
 * Counts a published snapshot's reviewable units, leaving out whole-file
 * context units: the count publication stored on it, or counted from its
 * unit arrays or rows when it stored none.
 */
export async function snapshotReviewableUnitCount(
  db: Pick<Database, "select" | "$count">,
  snapshotId: string,
) {
  const [snapshot] = await db
    .select({
      reviewableUnitCount: reviewSnapshots.reviewableUnitCount,
      unitStorage: reviewSnapshots.unitStorage,
    })
    .from(reviewSnapshots)
    .where(eq(reviewSnapshots.id, snapshotId));
  if (!snapshot) return 0;
  if (snapshot.reviewableUnitCount !== null)
    return snapshot.reviewableUnitCount;
  if (snapshot.unitStorage < 2) {
    return db.$count(
      reviewUnits,
      and(
        eq(reviewUnits.snapshotId, snapshotId),
        sql`${reviewUnits.kind} <> 'file'`,
      ),
    );
  }
  const [counted] = await db
    .select({
      count: sql<number>`count(*)::int`,
    })
    .from(
      db
        .select({
          flags: sql<number>`unnest(${snapshotFiles.unitFlags})`.as(
            "member_flags",
          ),
        })
        .from(snapshotFiles)
        .where(eq(snapshotFiles.snapshotId, snapshotId))
        .as("member"),
    )
    .where(
      sql`(member_flags & ${sql.raw(String(UNIT_FLAGS.fileContext))}) = 0`,
    );
  return counted?.count ?? 0;
}

/**
 * How a published snapshot's units compare with its predecessor's: the
 * reviewable units, and those new in it or changed since, which is what a
 * synchronization reports.
 */
export function publishedUnitCounts(
  units: readonly AnalyzedUnit[],
  priorByKey: ReadonlyMap<string, PriorUnit>,
  reviewImpact: ReadonlyMap<string, boolean>,
) {
  let unitCount = 0;
  let changedUnitCount = 0;
  for (const unit of units) {
    if (unit.kind === "file") continue;
    unitCount += 1;
    if (
      !priorByKey.has(unit.stableKey) ||
      unitRequiresReReview(unit, priorByKey, reviewImpact)
    ) {
      changedUnitCount += 1;
    }
  }
  return { unitCount, changedUnitCount };
}

/**
 * Persists a new snapshot's units, dependency graph and concepts, and carries
 * its review state.
 *
 * Every snapshot's units are the versions its `snapshot_file` arrays list,
 * and its concepts name their members by version. A snapshot stored both
 * ways (`unitStorage = 2`) also gets a `review_unit` row per unit and a
 * concept member row per member, and each reviewer's sign-offs and waits on
 * the previous snapshot are copied onto the rows of the code they still
 * cover, which is how every release that reads rows finds them.
 *
 * A snapshot published as versions alone (`unitStorage = 3`) gets none of
 * these: review state is keyed by code, a sign-off by `(pullRequestId,
 * userId, stableKey, semanticHash)` and a wait by `(pullRequestId, userId,
 * stableKey, contentHash)`, so a reviewer's sign-off on unchanged code
 * already names it.
 *
 * Either way a wait ends when the code it watches changes, so the waits on
 * any code of the previous snapshot that this one changed or removed are
 * deleted, and code that returns later is not waited on again.
 */
export async function persistSnapshotAnalysis(
  tx: Transaction,
  input: PersistSnapshotAnalysisInput,
) {
  const prepared =
    input.prepared ??
    (await prepareSnapshotAnalysis(
      input.units,
      input.partitionFiles,
      input.storedFileByPath,
    ));
  const insertedByKey = hasUnitRows(input)
    ? await insertUnitRows(tx, input, prepared)
    : undefined;
  const analyzedByKey = new Map(
    input.units.map((unit) => [unit.stableKey, unit]),
  );
  // The graph numbers units by their place in review order, so it is built
  // from stable keys, which name each unit once in a snapshot.
  await persistSnapshotDependencyGraph(
    tx,
    input.snapshotId,
    input.units.map(({ stableKey, reviewOrder }) => ({
      id: stableKey,
      stableKey,
      reviewOrder,
    })),
    function* dependencyKeys(unit) {
      for (const dependencyKey of analyzedByKey.get(unit.stableKey)
        ?.dependencies ?? []) {
        if (analyzedByKey.has(dependencyKey)) yield dependencyKey;
      }
    },
  );

  const { conceptDefinitions } = prepared;
  const [baselineLayout] = await tx
    .insert(reviewConceptLayouts)
    .values({
      snapshotId: input.snapshotId,
      source: "deterministic",
      version: 1,
    })
    .returning();
  if (!baselineLayout) {
    throw new Error(input.missingLayoutError);
  }
  const { versionIdByKey } = input.versions;
  const conceptRows = conceptDefinitions.map((concept) => ({
    layoutId: baselineLayout.id,
    stableKey: concept.stableKey,
    title: concept.title,
    rationale: concept.rationale,
    reviewOrder: concept.reviewOrder,
    changedLineCount: concept.changedLineCount,
    fileCount: concept.fileCount,
    oversized: concept.oversized,
    memberUnitIds: concept.memberStableKeys.map((stableKey) => {
      const versionId = versionIdByKey.get(stableKey);
      if (!versionId) throw new Error(input.missingMemberError(stableKey));
      return versionId;
    }),
  }));
  const insertedConcepts: { id: string; stableKey: string }[] = [];
  for (
    let offset = 0;
    offset < conceptRows.length;
    offset += CONCEPT_INSERT_BATCH_SIZE
  ) {
    insertedConcepts.push(
      ...(await tx
        .insert(reviewConcepts)
        .values(conceptRows.slice(offset, offset + CONCEPT_INSERT_BATCH_SIZE))
        .returning({
          id: reviewConcepts.id,
          stableKey: reviewConcepts.stableKey,
        })),
    );
  }
  const insertedConceptByKey = new Map(
    insertedConcepts.map((concept) => [concept.stableKey, concept]),
  );
  if (insertedByKey) {
    const conceptMemberRows = conceptDefinitions.flatMap((concept) => {
      const insertedConcept = insertedConceptByKey.get(concept.stableKey);
      if (!insertedConcept) return [];
      return concept.memberStableKeys.map((stableKey, memberOrder) => {
        const unit = insertedByKey.get(stableKey);
        if (!unit) throw new Error(input.missingMemberError(stableKey));
        return {
          layoutId: baselineLayout.id,
          conceptId: insertedConcept.id,
          unitId: unit.id,
          snapshotId: input.snapshotId,
          memberOrder,
        };
      });
    });
    for (
      let offset = 0;
      offset < conceptMemberRows.length;
      offset += CONCEPT_MEMBER_INSERT_BATCH_SIZE
    ) {
      await tx
        .insert(reviewConceptMembers)
        .values(
          conceptMemberRows.slice(
            offset,
            offset + CONCEPT_MEMBER_INSERT_BATCH_SIZE,
          ),
        );
    }
  }
  const conceptDependencyRows = conceptDefinitions.flatMap((concept) => {
    const insertedConcept = insertedConceptByKey.get(concept.stableKey);
    if (!insertedConcept) return [];
    return concept.dependencies.flatMap((dependencyKey) => {
      const dependency = insertedConceptByKey.get(dependencyKey);
      return dependency
        ? [
            {
              layoutId: baselineLayout.id,
              conceptId: insertedConcept.id,
              dependencyId: dependency.id,
            },
          ]
        : [];
    });
  });
  for (
    let offset = 0;
    offset < conceptDependencyRows.length;
    offset += CONCEPT_DEPENDENCY_INSERT_BATCH_SIZE
  ) {
    await tx
      .insert(reviewConceptDependencies)
      .values(
        conceptDependencyRows.slice(
          offset,
          offset + CONCEPT_DEPENDENCY_INSERT_BATCH_SIZE,
        ),
      );
  }

  if (insertedByKey) await carryReviewState(tx, input, insertedByKey);
  await releaseWaitsOnChangedCode(
    tx,
    input.pullRequestId,
    input.priorByKey,
    analyzedByKey,
  );
  return publishedUnitCounts(input.units, input.priorByKey, input.reviewImpact);
}

/**
 * Inserts a `review_unit` row for each of a snapshot's units, built a batch
 * at a time so a tree's rows are never all held, and returns them by stable
 * key.
 */
async function insertUnitRows(
  tx: Transaction,
  input: PersistSnapshotAnalysisInput,
  prepared: PreparedSnapshotAnalysis,
) {
  /** Builds one unit row. */
  const unitValue = (unit: AnalyzedUnit) => {
    const snapshotFile = input.snapshotFileByPath.get(unit.path);
    const storedFile = input.storedFileByPath.get(unit.path);
    if (!snapshotFile || !storedFile) {
      throw new Error(`Source object is missing for ${unit.path}`);
    }
    const persistedSource = prepared.sourceRanges.get(unit.stableKey);
    if (!persistedSource)
      throw new Error(`Source range is missing for ${unit.stableKey}`);
    return {
      snapshotId: input.snapshotId,
      snapshotFileId: snapshotFile.id,
      ...unitVersionBlobIds(persistedSource, storedFile),
      stableKey: unit.stableKey,
      path: unit.path,
      language: unit.language,
      kind: unit.kind,
      name: unit.name,
      signature: unit.signature,
      startLine: unit.startLine,
      endLine: unit.endLine,
      startByte: persistedSource.startByte,
      endByte: persistedSource.endByte,
      previousStartByte: persistedSource.previousStartByte,
      previousEndByte: persistedSource.previousEndByte,
      relatedRanges: unit.relatedRanges,
      contentHash: unit.contentHash,
      semanticHash: unit.semanticHash,
      changeType: unit.changeType,
      depth: unit.depth,
      reviewOrder: unit.reviewOrder,
      complexity: unit.complexity,
      changedLineCount: unit.changedLineCount,
      requiresReReview: unitRequiresReReview(
        unit,
        input.priorByKey,
        input.reviewImpact,
      ),
    };
  };
  const insertedByKey = new Map<string, InsertedReviewUnit>();
  for (
    let offset = 0;
    offset < input.units.length;
    offset += UNIT_INSERT_BATCH_SIZE
  ) {
    const inserted = await tx
      .insert(reviewUnits)
      .values(
        input.units
          .slice(offset, offset + UNIT_INSERT_BATCH_SIZE)
          .map(unitValue),
      )
      .returning({
        id: reviewUnits.id,
        stableKey: reviewUnits.stableKey,
        semanticHash: reviewUnits.semanticHash,
        contentHash: reviewUnits.contentHash,
      });
    for (const unit of inserted) insertedByKey.set(unit.stableKey, unit);
  }
  return insertedByKey;
}

/**
 * Copies each reviewer's active sign-offs and waits on the previous snapshot
 * onto the rows of a snapshot stored both ways.
 *
 * A sign-off is copied onto a unit whose semantics did not change, and a
 * wait onto one whose content did not. Review state on a previous snapshot
 * with rows is read from them, so each copy is of what a reader of that
 * snapshot's rows saw; on one stored as versions alone it is read by code,
 * one sign-off and one wait per reviewer and code. The caller holds the
 * publication lock that sign-off and undo paths wait for, so a review taken
 * back while the snapshot was analyzed is not copied as active.
 */
async function carryReviewState(
  tx: Transaction,
  input: PersistSnapshotAnalysisInput,
  insertedByKey: ReadonlyMap<string, InsertedReviewUnit>,
) {
  const prior = input.priorSnapshot;
  if (!prior) return;
  const signedKeys = new Set<string>();
  const waitedKeys = new Set<string>();
  for (const unit of insertedByKey.values()) {
    const previous = input.priorByKey.get(unit.stableKey);
    if (!previous) continue;
    if (
      previous.semanticHash === unit.semanticHash &&
      !input.reviewImpact.get(unit.stableKey)
    ) {
      signedKeys.add(unit.stableKey);
    }
    if (canCarryReviewWait(previous.contentHash, unit.contentHash)) {
      waitedKeys.add(unit.stableKey);
    }
  }
  const versionIdByKey = input.versions.versionIdByKey;
  const priorSignOffs = await priorActiveSignOffs(
    tx,
    input.pullRequestId,
    prior,
    [...signedKeys].map((stableKey) => ({
      stableKey,
      hash: input.priorByKey.get(stableKey)?.semanticHash ?? "",
    })),
  );
  const carriedSignOffs = priorSignOffs.flatMap(({ stableKey, signOff }) => {
    const unit = insertedByKey.get(stableKey);
    if (!unit || !signedKeys.has(stableKey)) return [];
    return [
      {
        unitId: unit.id,
        userId: signOff.userId,
        semanticHash: unit.semanticHash,
        pullRequestId: input.pullRequestId,
        stableKey,
        unitVersionId: versionIdByKey.get(stableKey) ?? null,
        note: signOff.note,
        durationSeconds: signOff.durationSeconds,
        signedOffAt: signOff.signedOffAt,
      },
    ];
  });
  for (
    let offset = 0;
    offset < carriedSignOffs.length;
    offset += REVIEW_STATE_INSERT_BATCH_SIZE
  ) {
    await tx
      .insert(signOffs)
      .values(
        carriedSignOffs.slice(offset, offset + REVIEW_STATE_INSERT_BATCH_SIZE),
      );
  }

  const priorWaits = await priorReviewWaits(
    tx,
    input.pullRequestId,
    prior,
    [...waitedKeys].map((stableKey) => ({
      stableKey,
      hash: input.priorByKey.get(stableKey)?.contentHash ?? "",
    })),
  );
  const carriedWaits = priorWaits.flatMap(({ stableKey, wait }) => {
    const unit = insertedByKey.get(stableKey);
    if (!unit || !waitedKeys.has(stableKey)) return [];
    return [
      {
        unitId: unit.id,
        userId: wait.userId,
        pullRequestId: input.pullRequestId,
        stableKey,
        contentHash: unit.contentHash,
        providerThreadIds: wait.providerThreadIds,
        observedCommentIds: wait.observedCommentIds,
        waitingSince: wait.waitingSince,
      },
    ];
  });
  for (
    let offset = 0;
    offset < carriedWaits.length;
    offset += REVIEW_STATE_INSERT_BATCH_SIZE
  ) {
    await tx
      .insert(reviewWaits)
      .values(
        carriedWaits.slice(offset, offset + REVIEW_STATE_INSERT_BATCH_SIZE),
      );
  }
}

/** A stable key and the hash of the code under it that review state names. */
interface CodeOfKey {
  stableKey: string;
  hash: string;
}

/**
 * Reads the active sign-offs a previous snapshot shows: those on its rows,
 * or, for one stored as versions alone, each reviewer's earliest active
 * sign-off on each named code.
 */
async function priorActiveSignOffs(
  tx: Transaction,
  pullRequestId: string,
  prior: { id: string; unitStorage: number },
  codes: readonly CodeOfKey[],
) {
  if (codes.length === 0) return [];
  if (hasUnitRows(prior)) {
    return tx
      .select({ stableKey: reviewUnits.stableKey, signOff: signOffs })
      .from(signOffs)
      .innerJoin(reviewUnits, eq(reviewUnits.id, signOffs.unitId))
      .where(
        and(
          eq(reviewUnits.snapshotId, prior.id),
          isNull(signOffs.invalidatedAt),
        ),
      );
  }
  const signed = await tx
    .selectDistinctOn([signOffs.userId, signOffs.stableKey])
    .from(signOffs)
    .where(
      and(
        eq(signOffs.pullRequestId, pullRequestId),
        isNull(signOffs.invalidatedAt),
        sql`(${signOffs.stableKey}, ${signOffs.semanticHash}) in (
          select * from unnest(
            ${sql.param(codes.map(({ stableKey }) => stableKey))}::text[],
            ${sql.param(codes.map(({ hash }) => hash))}::text[]
          )
        )`,
      ),
    )
    .orderBy(
      signOffs.userId,
      signOffs.stableKey,
      signOffs.signedOffAt,
      signOffs.id,
    );
  return signed.map((signOff) => ({
    stableKey: signOff.stableKey ?? "",
    signOff,
  }));
}

/**
 * Reads the waits a previous snapshot shows: those on its rows, or, for one
 * stored as versions alone, each reviewer's newest wait on each named code.
 */
async function priorReviewWaits(
  tx: Transaction,
  pullRequestId: string,
  prior: { id: string; unitStorage: number },
  codes: readonly CodeOfKey[],
) {
  if (codes.length === 0) return [];
  if (hasUnitRows(prior)) {
    return tx
      .select({ stableKey: reviewUnits.stableKey, wait: reviewWaits })
      .from(reviewWaits)
      .innerJoin(reviewUnits, eq(reviewUnits.id, reviewWaits.unitId))
      .where(eq(reviewUnits.snapshotId, prior.id));
  }
  const waits = await tx
    .selectDistinctOn([reviewWaits.userId, reviewWaits.stableKey])
    .from(reviewWaits)
    .where(
      and(
        eq(reviewWaits.pullRequestId, pullRequestId),
        sql`(${reviewWaits.stableKey}, ${reviewWaits.contentHash}) in (
          select * from unnest(
            ${sql.param(codes.map(({ stableKey }) => stableKey))}::text[],
            ${sql.param(codes.map(({ hash }) => hash))}::text[]
          )
        )`,
      ),
    )
    .orderBy(
      reviewWaits.userId,
      reviewWaits.stableKey,
      sql`${reviewWaits.waitingSince} desc`,
      reviewWaits.id,
    );
  return waits.map((wait) => ({ stableKey: wait.stableKey ?? "", wait }));
}

/**
 * Deletes the waits on code the previous snapshot held under a stable key
 * whose content the new snapshot changed or no longer holds: a wait ends when
 * the code it watches changes, and code that returns later is not waited on
 * again.
 */
async function releaseWaitsOnChangedCode(
  tx: Transaction,
  pullRequestId: string,
  priorByKey: ReadonlyMap<string, PriorUnit>,
  currentByKey: ReadonlyMap<string, Pick<AnalyzedUnit, "contentHash">>,
) {
  const changed: { stableKey: string; contentHash: string | null }[] = [];
  for (const [stableKey, prior] of priorByKey) {
    const current = currentByKey.get(stableKey);
    if (current && canCarryReviewWait(prior.contentHash, current.contentHash)) {
      continue;
    }
    changed.push({ stableKey, contentHash: current?.contentHash ?? null });
  }
  const waitTable = sql.identifier(getTableName(reviewWaits));
  for (
    let offset = 0;
    offset < changed.length;
    offset += WAIT_RELEASE_BATCH_SIZE
  ) {
    const batch = changed.slice(offset, offset + WAIT_RELEASE_BATCH_SIZE);
    await tx.execute(sql`
      delete from ${waitTable} wait
      using unnest(
        ${sql.param(batch.map(({ stableKey }) => stableKey))}::text[],
        ${sql.param(batch.map(({ contentHash }) => contentHash))}::text[]
      ) as changed(stable_key, content_hash)
      where wait."pullRequestId" = ${pullRequestId}
        and wait."stableKey" = changed.stable_key
        and wait."contentHash" is distinct from changed.content_hash`);
  }
}
