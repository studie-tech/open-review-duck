import "server-only";

import { inArray } from "drizzle-orm";
import { sourceBlobs } from "@/drizzle/schema";
import type { db as database } from "~/server/db";
import { readSourceBlob } from "./source-blobs";

type Database = typeof database;

interface StoredUnit {
  currentBlobId: string | null;
  previousBlobId: string | null;
  startByte: number;
  endByte: number;
  previousStartByte: number | null;
  previousEndByte: number | null;
}

/** Decodes one validated source-object byte range. */
function decodeSlice(bytes: Uint8Array, start: number, end: number) {
  if (start < 0 || end < start || end > bytes.byteLength) {
    throw new Error("Review unit source range is invalid");
  }
  return new TextDecoder("utf-8", { fatal: true }).decode(
    bytes.subarray(start, end),
  );
}

type SourceBlobRow = typeof sourceBlobs.$inferSelect;

/** Lists the distinct source objects a set of units reads from. */
function referencedBlobIds(units: readonly StoredUnit[]) {
  return [
    ...new Set(
      units.flatMap((unit) =>
        [unit.currentBlobId, unit.previousBlobId].filter((id): id is string =>
          Boolean(id),
        ),
      ),
    ),
  ];
}

/** Loads the object rows behind these units in one query. */
export async function reviewUnitSourceBlobs(
  db: Database,
  units: readonly StoredUnit[],
): Promise<ReadonlyMap<string, SourceBlobRow>> {
  const blobIds = referencedBlobIds(units);
  const blobs = blobIds.length
    ? await db.query.sourceBlobs.findMany({
        where: inArray(sourceBlobs.id, blobIds),
      })
    : [];
  return new Map(blobs.map((blob) => [blob.id, blob]));
}

/**
 * Hydrates units whose object rows are already loaded.
 *
 * Only the objects these units reference are read, so a caller can hydrate a
 * large set one file at a time and keep its own bound on reads in flight.
 */
export async function hydrateReviewUnitsFromBlobs<Unit extends StoredUnit>(
  rows: ReadonlyMap<string, SourceBlobRow>,
  units: Unit[],
): Promise<
  Array<
    Unit & {
      blobDigest: string | null;
      source: string;
      previousSource: string | null;
    }
  >
> {
  const bytes = new Map<string, Uint8Array>();
  await Promise.all(
    referencedBlobIds(units).map(async (id) => {
      const blob = rows.get(id);
      if (blob) bytes.set(id, await readSourceBlob(blob));
    }),
  );
  return units.map((unit) => {
    const currentBytes = unit.currentBlobId
      ? bytes.get(unit.currentBlobId)
      : undefined;
    const previousBytes = unit.previousBlobId
      ? bytes.get(unit.previousBlobId)
      : undefined;
    if (
      unit.currentBlobId &&
      (!rows.has(unit.currentBlobId) || !currentBytes)
    ) {
      throw new Error("Review unit source object is missing");
    }
    if (
      unit.previousBlobId &&
      (!rows.has(unit.previousBlobId) || !previousBytes)
    ) {
      throw new Error("Review unit previous source object is missing");
    }
    return {
      ...unit,
      blobDigest: unit.currentBlobId
        ? (rows.get(unit.currentBlobId)?.digest ?? null)
        : null,
      source: currentBytes
        ? decodeSlice(currentBytes, unit.startByte, unit.endByte)
        : "",
      previousSource:
        previousBytes &&
        unit.previousStartByte !== null &&
        unit.previousEndByte !== null
          ? decodeSlice(
              previousBytes,
              unit.previousStartByte,
              unit.previousEndByte,
            )
          : null,
    };
  });
}

/** Hydrates private source ranges on the server without exposing object keys. */
export async function hydrateReviewUnits<Unit extends StoredUnit>(
  db: Database,
  units: Unit[],
) {
  return hydrateReviewUnitsFromBlobs(
    await reviewUnitSourceBlobs(db, units),
    units,
  );
}
