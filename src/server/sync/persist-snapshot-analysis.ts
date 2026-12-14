import {
  reviewConceptDependencies,
  reviewConceptLayouts,
  reviewConceptMembers,
  reviewConcepts,
  reviewUnitDependencies,
  reviewUnits,
  reviewWaits,
  signOffs,
  type snapshotFiles,
} from "@/drizzle/schema";
import {
  clusterReviewConceptSteps,
  validateConceptPartitionSteps,
} from "~/server/analysis/concepts";
import { runCooperatively } from "~/server/analysis/cooperative";
import type { AnalyzedUnit, SourceFile } from "~/server/analysis/types";
import type { db as database } from "~/server/db";
import { canCarryReviewWait } from "~/server/review/waiting";
import {
  indexSourceLines,
  persistedUnitSourceRange,
  previousSourceRange,
} from "./source-range";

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
};

type InsertedReviewUnit = Pick<
  typeof reviewUnits.$inferSelect,
  keyof typeof insertedReviewUnitColumns
>;
const DEPENDENCY_INSERT_BATCH_SIZE = 1_000;
const CONCEPT_INSERT_BATCH_SIZE = 500;
const CONCEPT_MEMBER_INSERT_BATCH_SIZE = 1_000;
const CONCEPT_DEPENDENCY_INSERT_BATCH_SIZE = 1_000;
const REVIEW_STATE_INSERT_BATCH_SIZE = 500;

interface SnapshotAnalysisStoredFile {
  file: Pick<SourceFile, "content" | "previousContent">;
  currentBlob?: { id: string } | null;
  previousBlob?: { id: string } | null;
}

interface PersistSnapshotAnalysisInput {
  snapshotId: string;
  units: AnalyzedUnit[];
  snapshotFileByPath: ReadonlyMap<string, typeof snapshotFiles.$inferSelect>;
  storedFileByPath: ReadonlyMap<string, SnapshotAnalysisStoredFile>;
  priorByKey: ReadonlyMap<
    string,
    Pick<typeof reviewUnits.$inferSelect, "id" | "semanticHash" | "contentHash">
  >;
  reviewImpact: ReadonlyMap<string, boolean>;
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
 * Prepares source byte ranges and validates concepts before publication takes
 * a database lock.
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
      sourceRanges.set(unit.stableKey, {
        ...persistedUnitSourceRange(stored.file, unit, fileBoundaries),
        ...previousSourceRange(
          stored.file.previousContent ?? "",
          unit,
          fileBoundaries.previous,
        ),
      });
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
  return { sourceRanges, conceptDefinitions };
}

/** Persists units, concepts, and carried review state for one snapshot. */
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
    const prior = input.priorByKey.get(unit.stableKey);
    const unchanged =
      prior?.semanticHash === unit.semanticHash &&
      !input.reviewImpact.get(unit.stableKey);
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
      currentBlobId:
        persistedSource.objectSide === "previous"
          ? (storedFile.previousBlob?.id ?? storedFile.currentBlob?.id)
          : (storedFile.currentBlob?.id ?? storedFile.previousBlob?.id),
      previousBlobId: storedFile.previousBlob?.id,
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
      requiresReReview: Boolean(prior && !unchanged),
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

  const dependencyRows = input.units.flatMap((unit) => {
    const inserted = insertedByKey.get(unit.stableKey);
    if (!inserted) return [];
    return unit.dependencies.flatMap((dependencyKey) => {
      const dependency = insertedByKey.get(dependencyKey);
      return dependency
        ? [{ unitId: inserted.id, dependencyId: dependency.id }]
        : [];
    });
  });
  for (
    let offset = 0;
    offset < dependencyRows.length;
    offset += DEPENDENCY_INSERT_BATCH_SIZE
  ) {
    await tx
      .insert(reviewUnitDependencies)
      .values(
        dependencyRows.slice(offset, offset + DEPENDENCY_INSERT_BATCH_SIZE),
      );
  }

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
  const conceptRows = conceptDefinitions.map((concept) => ({
    layoutId: baselineLayout.id,
    stableKey: concept.stableKey,
    title: concept.title,
    rationale: concept.rationale,
    reviewOrder: concept.reviewOrder,
    changedLineCount: concept.changedLineCount,
    fileCount: concept.fileCount,
    oversized: concept.oversized,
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
