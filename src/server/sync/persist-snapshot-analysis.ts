import { and, asc, eq, getTableName, gt, inArray, sql } from "drizzle-orm";
import {
  reviewConceptDependencies,
  reviewConceptLayouts,
  reviewConcepts,
  reviewSnapshots,
  reviewUnits,
  reviewUnitVersions,
  reviewWaits,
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
import { VERSIONS_ONLY_UNIT_STORAGE } from "~/server/review/unit-storage-mode";
import { canCarryReviewWait } from "~/server/review/waiting";
import {
  indexSourceLines,
  persistedUnitSourceRange,
  previousSourceRange,
} from "./source-range";
import { unitVersionDigest, unitVersionPayload } from "./unit-version";

type Database = typeof database;
type Transaction = Parameters<Parameters<Database["transaction"]>[0]>[0];

const CONCEPT_INSERT_BATCH_SIZE = 500;
const CONCEPT_DEPENDENCY_INSERT_BATCH_SIZE = 1_000;
// A version row has 26 columns, so 500 rows stay well inside the protocol's
// 65,535-parameter ceiling.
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

interface PersistSnapshotAnalysisInput {
  snapshotId: string;
  pullRequestId: string;
  units: AnalyzedUnit[];
  storedFileByPath: ReadonlyMap<string, SnapshotAnalysisStoredFile>;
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
 * Persists a new snapshot's dependency graph and concepts, and ends the waits
 * on code it changed.
 *
 * The snapshot is published as versions alone (`unitStorage = 3`): its units
 * are the versions its `snapshot_file` arrays list, and its concepts name
 * their members by version. Review state is keyed by code, a sign-off by
 * `(pullRequestId, userId, stableKey, semanticHash)` and a wait by
 * `(pullRequestId, userId, stableKey, contentHash)`, so nothing is copied
 * onto the snapshot: a reviewer's sign-off on unchanged code already names it.
 * A wait ends when the code it watches changes, so the waits on any code of
 * the previous snapshot that this one changed or removed are deleted.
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

  await releaseWaitsOnChangedCode(
    tx,
    input.pullRequestId,
    input.priorByKey,
    analyzedByKey,
  );
  return publishedUnitCounts(input.units, input.priorByKey, input.reviewImpact);
}

/** The `unitStorage` every snapshot publication writes. */
export const PUBLISHED_UNIT_STORAGE = VERSIONS_ONLY_UNIT_STORAGE;

/**
 * Deletes the waits on code the previous snapshot held under a stable key
 * whose content the new snapshot changed or no longer holds: a wait ends when
 * the code it watches changes, as it always has, and code that returns later
 * is not waited on again.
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
