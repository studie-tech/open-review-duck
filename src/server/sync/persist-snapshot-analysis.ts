import { and, eq, getTableName, inArray, sql } from "drizzle-orm";
import {
  reviewConceptDependencies,
  reviewConceptLayouts,
  reviewConceptMembers,
  reviewConcepts,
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

/**
 * The columns publication reads back from each inserted unit.
 *
 * A repository snapshot inserts tens of thousands of units, so reading back
 * whole rows would hold every signature and related range a second time while
 * the snapshot is published.
 */
const insertedReviewUnitColumns = {
  id: reviewUnits.id,
  stableKey: reviewUnits.stableKey,
  kind: reviewUnits.kind,
  semanticHash: reviewUnits.semanticHash,
  contentHash: reviewUnits.contentHash,
  requiresReReview: reviewUnits.requiresReReview,
  reviewOrder: reviewUnits.reviewOrder,
};

type InsertedReviewUnit = Pick<
  typeof reviewUnits.$inferSelect,
  keyof typeof insertedReviewUnitColumns
>;
const CONCEPT_INSERT_BATCH_SIZE = 500;
const CONCEPT_MEMBER_INSERT_BATCH_SIZE = 1_000;
const CONCEPT_DEPENDENCY_INSERT_BATCH_SIZE = 1_000;
const REVIEW_STATE_INSERT_BATCH_SIZE = 500;
// A version row has 26 columns, like a unit row.
const UNIT_VERSION_INSERT_BATCH_SIZE = 500;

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
type PriorUnit = Pick<
  typeof reviewUnits.$inferSelect,
  "id" | "semanticHash" | "contentHash"
>;

interface PersistSnapshotAnalysisInput {
  snapshotId: string;
  pullRequestId: string;
  units: AnalyzedUnit[];
  snapshotFileByPath: ReadonlyMap<string, typeof snapshotFiles.$inferSelect>;
  storedFileByPath: ReadonlyMap<string, SnapshotAnalysisStoredFile>;
  priorByKey: ReadonlyMap<string, PriorUnit>;
  reviewImpact: ReadonlyMap<string, boolean>;
  /**
   * The snapshot's unit versions, from {@link publishUnitVersions}. A
   * snapshot published without them stores its units as rows only.
   */
  versions?: SnapshotUnitVersions;
  signOffsByUnit: ReadonlyMap<
    string,
    readonly (typeof signOffs.$inferSelect)[]
  >;
  waitsByUnit: ReadonlyMap<
    string,
    readonly (typeof reviewWaits.$inferSelect)[]
  >;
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
 * Persists a snapshot's units, concepts and carried review state.
 *
 * Each unit is written as a row of the snapshot, and, when the snapshot was
 * published with versions, its concepts name their members by version too.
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
  /** Builds one unit row; rows are built per batch so a tree's rows are never all held. */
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
  const insertedUnits: InsertedReviewUnit[] = [];
  for (
    let offset = 0;
    offset < input.units.length;
    offset += UNIT_INSERT_BATCH_SIZE
  ) {
    insertedUnits.push(
      ...(await tx
        .insert(reviewUnits)
        .values(
          input.units
            .slice(offset, offset + UNIT_INSERT_BATCH_SIZE)
            .map(unitValue),
        )
        .returning(insertedReviewUnitColumns)),
    );
  }
  const insertedByKey = new Map(
    insertedUnits.map((unit) => [unit.stableKey, unit]),
  );

  const analyzedByKey = new Map(
    input.units.map((unit) => [unit.stableKey, unit]),
  );
  await persistSnapshotDependencyGraph(
    tx,
    input.snapshotId,
    insertedUnits,
    function* dependencyIds(unit) {
      for (const dependencyKey of analyzedByKey.get(unit.stableKey)
        ?.dependencies ?? []) {
        const dependency = insertedByKey.get(dependencyKey);
        if (dependency) yield dependency.id;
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
  const versionIdByKey = input.versions?.versionIdByKey;
  const conceptRows = conceptDefinitions.map((concept) => ({
    layoutId: baselineLayout.id,
    stableKey: concept.stableKey,
    title: concept.title,
    rationale: concept.rationale,
    reviewOrder: concept.reviewOrder,
    changedLineCount: concept.changedLineCount,
    fileCount: concept.fileCount,
    oversized: concept.oversized,
    memberUnitIds: versionIdByKey
      ? concept.memberStableKeys.map((stableKey) => {
          const versionId = versionIdByKey.get(stableKey);
          if (!versionId) throw new Error(input.missingMemberError(stableKey));
          return versionId;
        })
      : null,
  }));
  const insertedConcepts: (typeof reviewConcepts.$inferSelect)[] = [];
  for (
    let offset = 0;
    offset < conceptRows.length;
    offset += CONCEPT_INSERT_BATCH_SIZE
  ) {
    insertedConcepts.push(
      ...(await tx
        .insert(reviewConcepts)
        .values(conceptRows.slice(offset, offset + CONCEPT_INSERT_BATCH_SIZE))
        .returning()),
    );
  }
  const insertedConceptByKey = new Map(
    insertedConcepts.map((concept) => [concept.stableKey, concept]),
  );
  const conceptMemberRows = conceptDefinitions.flatMap((concept) => {
    const insertedConcept = insertedConceptByKey.get(concept.stableKey);
    if (!insertedConcept) return [];
    return concept.memberStableKeys.map((stableKey, memberOrder) => {
      const unit = insertedByKey.get(stableKey);
      if (!unit) {
        throw new Error(input.missingMemberError(stableKey));
      }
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

  const carriedSignOffs = insertedUnits.flatMap((unit) => {
    const prior = input.priorByKey.get(unit.stableKey);
    if (
      prior?.semanticHash !== unit.semanticHash ||
      input.reviewImpact.get(unit.stableKey)
    ) {
      return [];
    }
    return (input.signOffsByUnit.get(prior.id) ?? []).map((signOff) => ({
      unitId: unit.id,
      userId: signOff.userId,
      semanticHash: unit.semanticHash,
      pullRequestId: input.pullRequestId,
      stableKey: unit.stableKey,
      unitVersionId: versionIdByKey?.get(unit.stableKey) ?? null,
      note: signOff.note,
      durationSeconds: signOff.durationSeconds,
      signedOffAt: signOff.signedOffAt,
    }));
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

  const carriedWaits = insertedUnits.flatMap((unit) => {
    const prior = input.priorByKey.get(unit.stableKey);
    if (!prior || !canCarryReviewWait(prior.contentHash, unit.contentHash)) {
      return [];
    }
    return (input.waitsByUnit.get(prior.id) ?? []).map((wait) => ({
      unitId: unit.id,
      userId: wait.userId,
      pullRequestId: input.pullRequestId,
      stableKey: unit.stableKey,
      contentHash: unit.contentHash,
      providerThreadIds: wait.providerThreadIds,
      observedCommentIds: wait.observedCommentIds,
      waitingSince: wait.waitingSince,
    }));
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

  return insertedUnits;
}
