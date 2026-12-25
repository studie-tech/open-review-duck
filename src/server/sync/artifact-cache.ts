import "server-only";

import { setImmediate as nextTurn } from "node:timers/promises";
import { and, eq, gt, inArray, lt } from "drizzle-orm";
import { sourceBlobs, syncArtifacts } from "@/drizzle/schema";
import type { db as database } from "~/server/db";
import {
  persistSourceBlob,
  readSourceText,
  sourceDigest,
} from "~/server/storage/source-blobs";

const DAY_MS = 86_400_000;
/**
 * How long a checkpoint no synchronization reads is kept. Every read extends
 * it again, so the files a branch keeps reading stay cached while files it
 * moved past expire, all within the repository's source retention.
 */
const IDLE_LIFETIME_MS = 2 * DAY_MS;
/**
 * How old a checkpoint's extension must be before a read renews it, so a busy
 * branch does not rewrite its checkpoints on every synchronization.
 */
const RENEW_AFTER_MS = DAY_MS;
/** Keeps one key lookup well under PostgreSQL's bind-parameter ceiling. */
const LOOKUP_CHUNK_SIZE = 5_000;
const CHECKPOINT_BYTE_BUDGET = {
  source: 20_000_000,
  analysis: 40_000_000,
} as const;

/** Hashes a versioned, repository-local identity without storing private paths in keys. */
export function syncArtifactKey(kind: string, identity: unknown) {
  return sourceDigest(Buffer.from(JSON.stringify([kind, identity])));
}

/** The source-blob columns a checkpoint read needs. */
const checkpointColumns = {
  id: sourceBlobs.id,
  state: sourceBlobs.state,
  objectKey: sourceBlobs.objectKey,
  digest: sourceBlobs.digest,
  encoding: sourceBlobs.encoding,
};
type Checkpoint = Pick<
  typeof sourceBlobs.$inferSelect,
  keyof typeof checkpointColumns
>;

/** Reads private checkpoints on demand; missing objects always fall back to fresh work. */
export async function createSyncArtifactCache(
  db: typeof database,
  repositoryId: string,
  workspaceId: string,
  retentionDays: number,
) {
  const retention = Math.max(0, retentionDays) * DAY_MS;
  const lifetime = Math.min(IDLE_LIFETIME_MS, retention);
  // Each key resolves once per run: to its checkpoint, or to null once it is
  // known to have none or its object proved unreadable.
  const known = new Map<string, Checkpoint | null>();
  let batch: { keys: Set<string>; loaded: Promise<void> } | undefined;
  const pending = new Map<string, Promise<string | undefined>>();
  const checkpointBytes = { source: 0, analysis: 0 };
  const metrics = {
    sourceReused: 0,
    sourceDownloaded: 0,
    analysisReused: 0,
    analysisExtracted: 0,
  };

  /** Loads the live checkpoints of one batch of keys. */
  async function loadCheckpoints(keys: string[]) {
    for (let start = 0; start < keys.length; start += LOOKUP_CHUNK_SIZE) {
      const chunk = keys.slice(start, start + LOOKUP_CHUNK_SIZE);
      const rows = await db
        .select({
          key: syncArtifacts.cacheKey,
          expiresAt: syncArtifacts.expiresAt,
          blob: checkpointColumns,
        })
        .from(syncArtifacts)
        .innerJoin(sourceBlobs, eq(syncArtifacts.sourceBlobId, sourceBlobs.id))
        .where(
          and(
            eq(syncArtifacts.repositoryId, repositoryId),
            inArray(syncArtifacts.cacheKey, chunk),
            eq(sourceBlobs.workspaceId, workspaceId),
            gt(syncArtifacts.expiresAt, new Date()),
            gt(syncArtifacts.createdAt, new Date(Date.now() - retention)),
          ),
        );
      const found = new Map(rows.map(({ key, blob }) => [key, blob]));
      await renew(
        rows.flatMap(({ key, expiresAt }) =>
          expiresAt.getTime() < Date.now() + lifetime - RENEW_AFTER_MS
            ? [key]
            : [],
        ),
      );
      for (const key of chunk) {
        if (!known.has(key)) known.set(key, found.get(key) ?? null);
      }
    }
  }

  /** Extends the checkpoints a run is about to read by another idle lifetime. */
  async function renew(keys: string[]) {
    if (keys.length === 0) return;
    await db
      .update(syncArtifacts)
      .set({ expiresAt: new Date(Date.now() + lifetime) })
      .where(
        and(
          eq(syncArtifacts.repositoryId, repositoryId),
          inArray(syncArtifacts.cacheKey, keys),
        ),
      );
  }

  /**
   * Resolves one key's checkpoint. Keys asked for in the same turn of the
   * event loop share one query, since a sync reads many files at once.
   */
  async function checkpoint(key: string) {
    if (!known.has(key)) {
      if (!batch) {
        const keys = new Set<string>();
        const loaded = nextTurn().then(() => {
          batch = undefined;
          return loadCheckpoints([...keys]);
        });
        batch = { keys, loaded };
      }
      batch.keys.add(key);
      await batch.loaded;
    }
    return known.get(key) ?? undefined;
  }

  /** Reads and verifies the private checkpoint, treating absent or corrupt data as a miss. */
  async function read(key: string) {
    const blob = await checkpoint(key);
    if (!blob) return undefined;
    try {
      return await readSourceText(blob);
    } catch {
      known.set(key, null);
      // A failed read must not let the recent-verification shortcut reuse a
      // missing object when fresh work is checkpointed. The normal writer
      // will probe it and distinguish absence from a storage outage.
      await db
        .update(sourceBlobs)
        .set({ updatedAt: new Date(0) })
        .where(
          and(
            eq(sourceBlobs.id, blob.id),
            eq(sourceBlobs.state, "ready"),
            lt(sourceBlobs.updatedAt, new Date()),
          ),
        );
      return undefined;
    }
  }

  /** Commits one checkpoint before proceeding, so workflow retries can reuse finished work. */
  async function write(
    key: string,
    text: string,
    kind: "source" | "analysis" = "analysis",
  ) {
    const bytes = Buffer.from(text);
    // The provider collector drops oversized candidates after downloading.
    // Its cache must not upload an unbounded set of those discarded files.
    if (checkpointBytes[kind] + bytes.byteLength > CHECKPOINT_BYTE_BUDGET[kind])
      return;
    checkpointBytes[kind] += bytes.byteLength;
    const blob = await persistSourceBlob(db, { workspaceId, bytes });
    await db
      .insert(syncArtifacts)
      .values({
        repositoryId,
        cacheKey: key,
        sourceBlobId: blob.id,
        expiresAt: new Date(Date.now() + lifetime),
      })
      .onConflictDoUpdate({
        target: [syncArtifacts.repositoryId, syncArtifacts.cacheKey],
        set: {
          sourceBlobId: blob.id,
          createdAt: new Date(),
          expiresAt: new Date(Date.now() + lifetime),
        },
      });
    known.set(key, blob);
  }

  /** Shares concurrent reads of the same immutable provider object within this run. */
  function loadSource(
    identity: string,
    load: () => Promise<string | undefined>,
    validate?: (content: string) => boolean,
  ) {
    const key = syncArtifactKey("provider-source-v1", identity);
    const existing = pending.get(key);
    if (existing)
      return existing.then(async (text) => {
        // An unverified result belongs only to the path/ref that downloaded it.
        // Another file reporting the same raced manifest ID needs its own read.
        if (text !== undefined && validate && !validate(text)) {
          metrics.sourceDownloaded++;
          return load();
        }
        return text;
      });
    const result = (async () => {
      const cached = await read(key);
      if (cached !== undefined && (!validate || validate(cached))) {
        metrics.sourceReused++;
        return cached;
      }
      metrics.sourceDownloaded++;
      const text = await load();
      // Normalized text (for example a stripped UTF-8 BOM) can still be
      // reviewed, but cannot prove the raw provider blob identity. Likewise,
      // a manifest/metadata race must not poison the next attempt's cache.
      if (text !== undefined && (!validate || validate(text)))
        await write(key, text, "source");
      return text;
    })().finally(() => pending.delete(key));
    // Keep only in-flight promises: retaining every downloaded candidate
    // would defeat the provider collector's source-byte budget.
    pending.set(key, result);
    return result;
  }
  return { read, write, loadSource, metrics };
}
