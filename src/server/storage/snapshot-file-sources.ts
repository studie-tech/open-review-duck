import "server-only";

import { and, eq } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { snapshotFiles, sourceBlobs } from "@/drizzle/schema";
import type { db as database } from "~/server/db";
import { readSourceText } from "./source-blobs";

/** A changed file's text on both sides of the pull request. */
interface SnapshotFileSources {
  currentSource: string;
  previousSource: string;
}

/**
 * Reads both revisions of one changed file from the snapshot's stored sources.
 *
 * A side the file does not exist on reads as empty. Returns undefined when the
 * file is not part of the snapshot or has no text to compare.
 */
export async function snapshotFileSources(
  db: typeof database,
  snapshotId: string,
  path: string,
): Promise<SnapshotFileSources | undefined> {
  const previousBlobs = alias(sourceBlobs, "previous_blob");
  const [file] = await db
    .select({
      isBinary: snapshotFiles.isBinary,
      currentBlob: sourceBlobs,
      previousBlob: previousBlobs,
    })
    .from(snapshotFiles)
    .leftJoin(sourceBlobs, eq(snapshotFiles.currentBlobId, sourceBlobs.id))
    .leftJoin(previousBlobs, eq(snapshotFiles.previousBlobId, previousBlobs.id))
    .where(
      and(
        eq(snapshotFiles.snapshotId, snapshotId),
        eq(snapshotFiles.path, path),
      ),
    )
    .limit(1);
  if (!file?.currentBlob || file.isBinary) return undefined;
  const [currentSource, previousSource] = await Promise.all([
    readSourceText(file.currentBlob),
    file.previousBlob ? readSourceText(file.previousBlob) : "",
  ]);
  return { currentSource, previousSource };
}
