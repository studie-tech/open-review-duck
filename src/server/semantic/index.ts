import "server-only";

import { and, eq } from "drizzle-orm";
import { semanticArtifacts, sourceBlobs } from "@/drizzle/schema";
import type { db as database } from "~/server/db";
import { readSourceBlob } from "~/server/storage/source-blobs";
import { parseScipIndex, type ScipIndex, searchScipIndex } from "./scip";

type Database = typeof database;

const indexCache = new Map<string, ScipIndex>();

/** Whether a semantic index was uploaded for exactly this revision. */
export async function hasExactScipIndex(
  db: Database,
  input: { commitSha: string; repositoryId: string },
) {
  const [artifact] = await db
    .select({ id: semanticArtifacts.id })
    .from(semanticArtifacts)
    .where(
      and(
        eq(semanticArtifacts.repositoryId, input.repositoryId),
        eq(semanticArtifacts.commitSha, input.commitSha),
        eq(semanticArtifacts.status, "ready"),
      ),
    )
    .limit(1);
  return artifact !== undefined;
}

/**
 * Reads the semantic index uploaded for exactly this revision, or returns
 * undefined when there is none.
 */
export async function readExactScipIndex(
  db: Database,
  input: { commitSha: string; repositoryId: string },
) {
  const [artifact] = await db
    .select({ artifact: semanticArtifacts, blob: sourceBlobs })
    .from(semanticArtifacts)
    .innerJoin(sourceBlobs, eq(semanticArtifacts.sourceBlobId, sourceBlobs.id))
    .where(
      and(
        eq(semanticArtifacts.repositoryId, input.repositoryId),
        eq(semanticArtifacts.commitSha, input.commitSha),
        eq(semanticArtifacts.status, "ready"),
      ),
    )
    .limit(1);
  if (!artifact) return undefined;
  let index = indexCache.get(artifact.artifact.digest);
  if (!index) {
    index = parseScipIndex(await readSourceBlob(artifact.blob));
    if (indexCache.size >= 8) {
      indexCache.delete(indexCache.keys().next().value ?? "");
    }
    indexCache.set(artifact.artifact.digest, index);
  }
  return index;
}

/** Searches semantic data only when it exactly matches the requested revision. */
export async function searchExactScipArtifact(
  db: Database,
  input: { commitSha: string; query: string; repositoryId: string },
) {
  const index = await readExactScipIndex(db, input);
  if (!index) return { available: false as const, matches: [] };
  return {
    available: true as const,
    matches: searchScipIndex(index, input.query),
  };
}
