import "server-only";

import { eq } from "drizzle-orm";
import { snapshotFiles } from "@/drizzle/schema";
import { mapWithLimit } from "~/lib/concurrency";
import { type MovedCodeFileRanges, movedCodeRanges } from "~/lib/moved-code";
import type { db as database } from "~/server/db";
import { loadSnapshotUnits } from "~/server/review/snapshot-units";
import {
  hydrateReviewUnitsFromBlobs,
  reviewUnitSourceBlobs,
} from "~/server/storage/review-units";

/**
 * Files whose sources are read at once.
 *
 * Each file reads at most its current and previous object, so at most twice
 * this many object reads are in flight, and a new read starts as soon as any
 * earlier one finishes.
 */
const MOVED_CODE_FILE_CONCURRENCY = 16;

/** Snapshots whose moved-code ranges this server process keeps. */
const MOVED_CODE_CACHE_SNAPSHOTS = 64;

const movedCodeBySnapshot = new Map<string, Promise<MovedCodeFileRanges[]>>();

/** Reads immutable file contexts with bounded source concurrency and returns only ranges. */
async function computeSnapshotMovedCode(
  db: typeof database,
  snapshotId: string,
) {
  const [contexts, files] = await Promise.all([
    loadSnapshotUnits(
      db,
      { snapshotId },
      {
        columns: {
          path: true,
          changeType: true,
          currentBlobId: true,
          previousBlobId: true,
          startByte: true,
          endByte: true,
          previousStartByte: true,
          previousEndByte: true,
        },
        include: "fileContexts",
        order: "none",
      },
    ),
    db.query.snapshotFiles.findMany({
      where: eq(snapshotFiles.snapshotId, snapshotId),
      columns: {
        path: true,
        previousPath: true,
        isBinary: true,
        skipReason: true,
        changeType: true,
      },
    }),
  ]);
  const byPath = new Map(files.map((file) => [file.path, file]));
  const available = contexts.filter((context) => {
    const file = byPath.get(context.path);
    return (
      file &&
      !file.isBinary &&
      !file.skipReason &&
      (context.currentBlobId || context.previousBlobId)
    );
  });
  const blobs = await reviewUnitSourceBlobs(db, available);
  // Each file is decoded as soon as its objects arrive, so only the files in
  // flight hold raw bytes while the rest of the pull request is still read.
  const sources = await mapWithLimit(
    available,
    MOVED_CODE_FILE_CONCURRENCY,
    async (context) => {
      const [hydrated] = await hydrateReviewUnitsFromBlobs(blobs, [context]);
      const file = byPath.get(context.path);
      const source = hydrated?.source ?? "";
      return {
        path: context.path,
        previousPath: file?.previousPath,
        previousSource:
          hydrated?.previousSource ??
          (context.changeType === "deleted" ? source : ""),
        currentSource: file?.changeType === "deleted" ? "" : source,
      };
    },
  );
  return movedCodeRanges(sources);
}

/**
 * Returns the moved-code ranges of one snapshot.
 *
 * A snapshot's files and sources never change once it is written, so its
 * ranges are computed once per process and shared by every later request,
 * including ones that arrive while the first computation is still running.
 * Callers authorize the snapshot before asking for it.
 */
export function snapshotMovedCode(db: typeof database, snapshotId: string) {
  const cached = movedCodeBySnapshot.get(snapshotId);
  if (cached) {
    movedCodeBySnapshot.delete(snapshotId);
    movedCodeBySnapshot.set(snapshotId, cached);
    return cached;
  }
  const pending = computeSnapshotMovedCode(db, snapshotId);
  movedCodeBySnapshot.set(snapshotId, pending);
  // A failed read, such as a briefly unavailable object store, is retried by
  // the next request instead of being remembered.
  pending.catch(() => {
    if (movedCodeBySnapshot.get(snapshotId) === pending)
      movedCodeBySnapshot.delete(snapshotId);
  });
  for (const oldest of movedCodeBySnapshot.keys()) {
    if (movedCodeBySnapshot.size <= MOVED_CODE_CACHE_SNAPSHOTS) break;
    movedCodeBySnapshot.delete(oldest);
  }
  return pending;
}
