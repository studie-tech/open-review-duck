import { createHash } from "node:crypto";
import type { reviewUnitVersions } from "@/drizzle/schema";
import { CURRENT_ANALYSIS_VERSION } from "~/server/analysis/engine";
import type { AnalyzedUnit } from "~/server/analysis/types";

/**
 * The version of the encoding `unitVersionDigest` hashes.
 *
 * It is part of every digest, so changing the encoding (the column order, how
 * a value is written) under a new format can never make an old digest match a
 * different payload.
 */
export const DIGEST_FORMAT = 1;

type UnitVersionColumn = keyof typeof reviewUnitVersions.$inferInsert;

/**
 * The columns that make a review unit version what it is.
 *
 * `id` and `pullRequestId` identify the row, `payloadDigest` is computed from
 * the rest, and `createdAt` only dates it. Everything a snapshot decides on its
 * own, such as review order, depth and whether a unit needs re-review, lives on
 * the snapshot's `snapshot_file` rows instead and is not a column here.
 */
export type UnitVersionPayloadColumn = Exclude<
  UnitVersionColumn,
  "id" | "pullRequestId" | "payloadDigest" | "createdAt"
>;

/** Every column of a review unit version that its digest covers. */
export type UnitVersionPayload = Pick<
  typeof reviewUnitVersions.$inferSelect,
  UnitVersionPayloadColumn
>;

/**
 * The payload columns in the order the digest encodes them.
 *
 * `satisfies` refuses a table column that is missing here as well as a name
 * that is not a column, so a column added to `review_unit_version` cannot be
 * left out of the digest. A missing column would let two payloads that differ
 * in it share a version, and a snapshot would be served the other one's ranges
 * or blobs.
 */
const payloadColumns = {
  analysisVersion: true,
  stableKey: true,
  path: true,
  language: true,
  kind: true,
  name: true,
  signature: true,
  startLine: true,
  endLine: true,
  startByte: true,
  endByte: true,
  previousStartByte: true,
  previousEndByte: true,
  relatedRanges: true,
  contentHash: true,
  semanticHash: true,
  changeType: true,
  complexity: true,
  changedLineCount: true,
  currentBlobId: true,
  previousBlobId: true,
} as const satisfies Record<UnitVersionPayloadColumn, true>;

/** The payload columns in digest order. */
export const UNIT_VERSION_PAYLOAD_COLUMNS = Object.freeze(
  Object.keys(payloadColumns) as UnitVersionPayloadColumn[],
);

/** Where a unit's source lies in its file's blobs, as snapshot preparation computes it. */
export interface UnitVersionSource {
  objectSide: "current" | "previous";
  startByte: number;
  endByte: number;
  previousStartByte?: number;
  previousEndByte?: number;
}

/** The blobs a file was stored as. */
export interface UnitVersionStoredFile {
  currentBlob?: { id: string } | null;
  previousBlob?: { id: string } | null;
}

/**
 * Chooses the blobs a unit's source is read from.
 *
 * A deleted unit only exists in the previous blob, so its byte range is
 * measured there and that blob stands in as its current one.
 */
export function unitVersionBlobIds(
  source: Pick<UnitVersionSource, "objectSide">,
  storedFile: UnitVersionStoredFile,
) {
  return {
    currentBlobId:
      (source.objectSide === "previous"
        ? (storedFile.previousBlob?.id ?? storedFile.currentBlob?.id)
        : (storedFile.currentBlob?.id ?? storedFile.previousBlob?.id)) ?? null,
    previousBlobId: storedFile.previousBlob?.id ?? null,
  };
}

/**
 * Builds the version payload of one analyzed unit, from the same inputs that
 * snapshot publication builds the unit's row from.
 *
 * Absent optional values are written as null, as the database stores them, so
 * a payload read back from a row digests the same as the one it was built
 * from.
 */
export function unitVersionPayload(
  unit: AnalyzedUnit,
  source: UnitVersionSource,
  storedFile: UnitVersionStoredFile,
  analysisVersion: number = CURRENT_ANALYSIS_VERSION,
): UnitVersionPayload {
  return {
    analysisVersion,
    stableKey: unit.stableKey,
    path: unit.path,
    language: unit.language,
    kind: unit.kind,
    name: unit.name,
    signature: unit.signature ?? null,
    startLine: unit.startLine,
    endLine: unit.endLine,
    startByte: source.startByte,
    endByte: source.endByte,
    previousStartByte: source.previousStartByte ?? null,
    previousEndByte: source.previousEndByte ?? null,
    relatedRanges: unit.relatedRanges ?? null,
    contentHash: unit.contentHash,
    semanticHash: unit.semanticHash,
    changeType: unit.changeType,
    complexity: unit.complexity,
    changedLineCount: unit.changedLineCount,
    ...unitVersionBlobIds(source, storedFile),
  };
}

/**
 * Reads the version payload of a unit stored as a `review_unit` row.
 *
 * The row holds every payload column but the analysis version, which its
 * snapshot records. A row written by publication yields the payload
 * {@link unitVersionPayload} built for it, so both digest alike.
 */
export function unitVersionPayloadOfRow(
  row: Omit<UnitVersionPayload, "analysisVersion">,
  analysisVersion: number,
): UnitVersionPayload {
  return {
    analysisVersion,
    stableKey: row.stableKey,
    path: row.path,
    language: row.language,
    kind: row.kind,
    name: row.name,
    signature: row.signature ?? null,
    startLine: row.startLine,
    endLine: row.endLine,
    startByte: row.startByte,
    endByte: row.endByte,
    previousStartByte: row.previousStartByte ?? null,
    previousEndByte: row.previousEndByte ?? null,
    relatedRanges: row.relatedRanges ?? null,
    contentHash: row.contentHash,
    semanticHash: row.semanticHash,
    changeType: row.changeType,
    complexity: row.complexity,
    changedLineCount: row.changedLineCount,
    currentBlobId: row.currentBlobId ?? null,
    previousBlobId: row.previousBlobId ?? null,
  };
}

/**
 * Returns the SHA-256 of a payload's canonical JSON, 32 bytes.
 *
 * The encoding is `[DIGEST_FORMAT, [[column, value], ...]]` with the columns
 * in `UNIT_VERSION_PAYLOAD_COLUMNS` order, so the order of a payload's own
 * keys never matters. Object keys inside a value are sorted at every depth
 * and keys holding `undefined` are dropped, the way `jsonb` stores them.
 */
export function unitVersionDigest(payload: UnitVersionPayload) {
  const columns = UNIT_VERSION_PAYLOAD_COLUMNS.map(
    (column) => `[${JSON.stringify(column)},${canonicalJson(payload[column])}]`,
  );
  return createHash("sha256")
    .update(`[${DIGEST_FORMAT},[${columns.join(",")}]]`)
    .digest();
}

/** Writes a JSON value with every object's keys in code-unit order. */
function canonicalJson(value: unknown): string {
  if (value === undefined || value === null) return "null";
  if (Array.isArray(value)) {
    // Array.from visits holes in a sparse array, which map skips.
    return `[${Array.from(value, (item) => canonicalJson(item)).join(",")}]`;
  }
  if (typeof value !== "object") return JSON.stringify(value);
  const members = Object.entries(value)
    .filter(([, member]) => member !== undefined)
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
    .map(([key, member]) => `${JSON.stringify(key)}:${canonicalJson(member)}`);
  return `{${members.join(",")}}`;
}
