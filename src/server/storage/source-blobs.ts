import "server-only";

import { createHash, randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { and, eq, inArray, lt, or, sql } from "drizzle-orm";
import { sourceBlobs, syncArtifacts } from "@/drizzle/schema";
import type { db as database } from "~/server/db";
import { observeOperation } from "~/server/observability/sentry";
import { sourceObjectStore } from "./index";

type Database = typeof database;
const UPLOAD_LEASE_MILLISECONDS = 4 * 60_000;
const DELETION_LEASE_MILLISECONDS = 15 * 60_000;
const DELETION_CONCURRENCY = 8;
/** How many objects one provider delete request names. */
const DELETION_BATCH_SIZE = 100;
/** How many orphans one claiming transaction takes. */
const ORPHAN_BATCH_SIZE = 500;
const CONCURRENT_UPLOAD_POLL_MILLISECONDS = 250;
const CONCURRENT_UPLOAD_WAIT_MILLISECONDS = 30_000;
const READY_BLOB_REVALIDATE_MILLISECONDS = 24 * 60 * 60_000;
/**
 * Keeps one `inArray` under PostgreSQL's 65,535 bind-parameter ceiling.
 *
 * A full monorepo snapshot carries more digests than that in a single query,
 * which would fail the whole synchronization, so they are bound in chunks.
 */
const DIGEST_LOOKUP_CHUNK_SIZE = 10_000;

/** Returns the SHA-256 content identity used for source object deduplication. */
export function sourceDigest(bytes: Uint8Array) {
  return createHash("sha256").update(bytes).digest("hex");
}

/** Reports whether a ready row's object was verified recently enough to trust. */
export function readyBlobIsUsable(
  blob: typeof sourceBlobs.$inferSelect,
  storeKind: string,
) {
  return (
    blob.state === "ready" &&
    blob.storage === storeKind &&
    Boolean(blob.objectKey) &&
    Date.now() - blob.updatedAt.getTime() < READY_BLOB_REVALIDATE_MILLISECONDS
  );
}

/**
 * Loads the workspace rows already holding any of these content digests.
 *
 * A synchronization stores every file of the branch, and nearly all of them
 * are unchanged content the workspace already holds. One batched lookup lets
 * those calls skip the per-object dedup query and its round trip.
 */
export async function loadSourceBlobsByDigest(
  db: Database,
  workspaceId: string,
  digests: readonly string[],
) {
  const unique = [...new Set(digests)];
  const rows: (typeof sourceBlobs.$inferSelect)[] = [];
  for (
    let offset = 0;
    offset < unique.length;
    offset += DIGEST_LOOKUP_CHUNK_SIZE
  ) {
    rows.push(
      ...(await db.query.sourceBlobs.findMany({
        where: and(
          eq(sourceBlobs.workspaceId, workspaceId),
          inArray(
            sourceBlobs.digest,
            unique.slice(offset, offset + DIGEST_LOOKUP_CHUNK_SIZE),
          ),
        ),
      })),
    );
  }
  return new Map(rows.map((row) => [row.digest, row]));
}

/** Pairs one text with the content identity the store keys on. */
function materializeSourceContent(content: string) {
  return { content, digest: sourceDigest(Buffer.from(content)) };
}

/**
 * Hashes these files and loads the workspace rows already holding them.
 *
 * Both synchronization paths store every file's current text and, for changed
 * files, the text it replaced. Hashing that whole set up front lets each
 * `persistSourceBlob` call skip its own dedup query and round trip, and the
 * returned digests carry into those calls so no file is hashed a second time.
 * Only the digest is kept: the whole set encoded at once would duplicate the
 * synchronization's entire source budget, so each caller encodes a file inside
 * the bounded worker that stores it.
 */
export async function prepareSourceBlobs<
  File extends { content: string; previousContent?: string },
>(db: Database, workspaceId: string, files: readonly File[]) {
  const prepared = files.map((file) => ({
    file,
    current: materializeSourceContent(file.content),
    previous:
      file.previousContent === undefined
        ? undefined
        : materializeSourceContent(file.previousContent),
  }));
  const knownBlobs = await loadSourceBlobsByDigest(
    db,
    workspaceId,
    prepared.flatMap((entry) =>
      entry.previous === undefined
        ? [entry.current.digest]
        : [entry.current.digest, entry.previous.digest],
    ),
  );
  return { knownBlobs, prepared };
}

/** Persists one immutable workspace-scoped object exactly once. */
export async function persistSourceBlob(
  db: Database,
  input: {
    workspaceId: string;
    bytes: Uint8Array;
    encoding?: string;
    mediaType?: string;
    digest?: string;
    knownBlobs?: ReadonlyMap<string, typeof sourceBlobs.$inferSelect>;
  },
) {
  const digest = input.digest ?? sourceDigest(input.bytes);
  const store = await sourceObjectStore();
  const uploadLeaseToken = randomUUID();
  const putInput = {
    attemptId: uploadLeaseToken,
    bytes: input.bytes,
    digest,
    workspaceId: input.workspaceId,
  };
  /**
   * Describes this call's claim, dated where the claim lands.
   *
   * Reaching a claim costs a probe of the store and, when another writer holds
   * the digest, as much as the whole wait for it. A lease stamped on the way in
   * is already part spent by the time a row carries it, and the writer it
   * belongs to loses it that much sooner.
   */
  const uploadClaim = () => ({
    state: "uploading" as const,
    storage: store.kind,
    objectKey: null,
    byteLength: input.bytes.byteLength,
    encoding: input.encoding ?? "utf-8",
    mediaType: input.mediaType ?? "application/octet-stream",
    customId: store.customId?.(putInput),
    error: null,
    uploadLeaseToken,
    uploadLeaseExpiresAt: new Date(Date.now() + UPLOAD_LEASE_MILLISECONDS),
  });
  /** Reuses a ready row only when its immutable object still exists. */
  const reuseReadyBlob = async (blob: typeof sourceBlobs.$inferSelect) => {
    if (blob.storage !== store.kind || !blob.objectKey) return undefined;
    // The application is the only writer and deleter for source objects, and
    // pruning never removes a referenced ready row. Trust a recent successful
    // verification so a large repository sync does not make one provider
    // request and one database write for every unchanged file on every run.
    if (readyBlobIsUsable(blob, store.kind)) return blob;
    // Presence is the only thing in doubt here, and this runs for every
    // deduplicated file of every sync. readSourceBlob would transfer and
    // rehash the whole object; it still verifies the digest on real reads.
    //
    // A probe answers false only for a proven absence and throws otherwise, so
    // it is let through: an outage must not cost the row naming the object.
    // A store with no probe has to read the whole thing, and a transfer that
    // failed cannot be told apart from one with nothing to transfer, so the
    // two stay conflated there and nowhere else.
    const present = store.exists
      ? await store.exists(blob.objectKey)
      : await readSourceBlob(blob).then(
          () => true,
          () => false,
        );
    if (!present) return undefined;
    const [reused] = await db
      .update(sourceBlobs)
      .set({ updatedAt: new Date() })
      .where(and(eq(sourceBlobs.id, blob.id), eq(sourceBlobs.state, "ready")))
      .returning();
    return reused;
  };
  /** Claims a stale ready row so its immutable object can be restored. */
  const claimReadyBlob = async (id: string) => {
    const [claimed] = await db
      .update(sourceBlobs)
      .set(uploadClaim())
      .where(and(eq(sourceBlobs.id, id), eq(sourceBlobs.state, "ready")))
      .returning();
    return claimed;
  };
  /** Claims the digest for this call when no row holds it yet. */
  const insertUploadClaim = async () => {
    const [inserted] = await db
      .insert(sourceBlobs)
      .values({
        ...uploadClaim(),
        workspaceId: input.workspaceId,
        digest,
      })
      .onConflictDoNothing({
        target: [sourceBlobs.workspaceId, sourceBlobs.digest],
      })
      .returning();
    return inserted;
  };
  /** Claims a row whose upload failed or whose lease its writer let expire. */
  const claimAbandonedBlob = async (id: string) => {
    const [reclaimed] = await db
      .update(sourceBlobs)
      .set(uploadClaim())
      .where(
        and(
          eq(sourceBlobs.id, id),
          or(
            eq(sourceBlobs.state, "failed"),
            and(
              eq(sourceBlobs.state, "uploading"),
              lt(sourceBlobs.uploadLeaseExpiresAt, new Date()),
            ),
          ),
        ),
      )
      .returning();
    return reclaimed;
  };
  const prefetched = input.knownBlobs?.get(digest);
  // Only the branch that already trusts a recent verification reads a row it
  // did not just fetch. Every claim below still writes against the database's
  // own view, so a prefetched row cannot decide a race.
  if (prefetched && readyBlobIsUsable(prefetched, store.kind))
    return prefetched;
  const existing = await db.query.sourceBlobs.findFirst({
    where: and(
      eq(sourceBlobs.workspaceId, input.workspaceId),
      eq(sourceBlobs.digest, digest),
    ),
  });
  let claimed: typeof sourceBlobs.$inferSelect | undefined;
  if (existing?.state === "ready") {
    const reused = await reuseReadyBlob(existing);
    if (reused) return reused;
    claimed = await claimReadyBlob(existing.id);
  }

  if (!claimed) claimed = await insertUploadClaim();
  if (!claimed) {
    // Repeated content is ordinary rather than exceptional: one pull request
    // carries the same generated or empty file twice, and two pull requests of
    // one workspace share whole directories. Losing the race says only that
    // another call is already writing the very object this one would write, so
    // this waits for that object instead of refusing. Giving up here spends a
    // whole synchronization on a duplicate file.
    const deadline = Date.now() + CONCURRENT_UPLOAD_WAIT_MILLISECONDS;
    for (;;) {
      const raced = await db.query.sourceBlobs.findFirst({
        where: and(
          eq(sourceBlobs.workspaceId, input.workspaceId),
          eq(sourceBlobs.digest, digest),
        ),
      });
      if (raced?.state === "ready") {
        const reused = await reuseReadyBlob(raced);
        if (reused) return reused;
        claimed = await claimReadyBlob(raced.id);
      }
      if (!claimed) {
        // A row collected between the conflict and this read leaves the digest
        // unheld again, and the insert that lost is the way back to holding it.
        claimed = raced
          ? await claimAbandonedBlob(raced.id)
          : await insertUploadClaim();
      }
      if (claimed) break;
      if (Date.now() >= deadline) {
        throw new Error("A concurrent source upload is still in progress");
      }
      await delay(CONCURRENT_UPLOAD_POLL_MILLISECONDS);
    }
  }

  try {
    const stored = await observeOperation(
      "storage.ingest-source",
      "storage",
      () => store.put(putInput),
    );
    const [ready] = await db
      .update(sourceBlobs)
      .set({
        state: "ready",
        storage: stored.storage,
        objectKey: stored.objectKey,
        customId: stored.customId,
        error: null,
        uploadLeaseToken: null,
        uploadLeaseExpiresAt: null,
      })
      .where(
        and(
          eq(sourceBlobs.id, claimed.id),
          eq(sourceBlobs.state, "uploading"),
          eq(sourceBlobs.uploadLeaseToken, uploadLeaseToken),
        ),
      )
      .returning();
    if (!ready) {
      // The lease is gone, so someone else holds this digest now. A store that
      // can name a key before the write derives it from the content, and that
      // writer therefore stored the very object this call did: removing it
      // would leave a ready row naming nothing. Only an object no row can
      // reach is this call's to remove, and pruning collects whatever is left.
      const holder = await db.query.sourceBlobs.findFirst({
        where: and(
          eq(sourceBlobs.workspaceId, input.workspaceId),
          eq(sourceBlobs.digest, digest),
        ),
      });
      const reachable =
        holder &&
        (holder.objectKey === stored.objectKey ||
          store.customId?.(putInput) === stored.objectKey);
      if (!reachable) await store.delete(stored.objectKey);
      throw new Error("Source upload lease expired before completion");
    }
    return ready;
  } catch (cause) {
    await db
      .update(sourceBlobs)
      .set({
        state: "failed",
        error: cause instanceof Error ? cause.message : "Source upload failed",
        uploadLeaseToken: null,
        uploadLeaseExpiresAt: null,
      })
      .where(
        and(
          eq(sourceBlobs.id, claimed.id),
          eq(sourceBlobs.state, "uploading"),
          eq(sourceBlobs.uploadLeaseToken, uploadLeaseToken),
        ),
      );
    throw cause;
  }
}

/** The columns needed to read and verify one stored source object. */
type ReadableSourceBlob = Pick<
  typeof sourceBlobs.$inferSelect,
  "state" | "objectKey" | "digest" | "encoding"
>;

/** Reads a ready source object and verifies its digest before returning it. */
export async function readSourceBlob(blob: ReadableSourceBlob) {
  if (blob.state !== "ready" || !blob.objectKey) {
    throw new Error("Source blob is not ready");
  }
  const bytes = await (await sourceObjectStore()).read(blob.objectKey);
  if (sourceDigest(bytes) !== blob.digest) {
    throw new Error("Source object digest verification failed");
  }
  return bytes;
}

/** Decodes one ready source object as UTF-8 text. */
export async function readSourceText(blob: ReadableSourceBlob) {
  if (blob.encoding !== "utf-8") {
    throw new Error(`Unsupported source encoding: ${blob.encoding}`);
  }
  return new TextDecoder("utf-8", { fatal: true }).decode(
    await readSourceBlob(blob),
  );
}

/** Deletes only objects proven unreferenced in the same claiming transaction. */
export async function pruneOrphanSourceBlobs(
  db: Database,
  maximum = ORPHAN_BATCH_SIZE,
  deadline = Number.POSITIVE_INFINITY,
) {
  if (Date.now() >= deadline) return 0;
  return (await pruneOrphanBatch(db, maximum, deadline)).deleted;
}

/** What one orphan batch claimed, deleted and handed back at its deadline. */
interface OrphanBatch {
  claimed: number;
  deleted: number;
  released: number;
}

/**
 * Claims up to `maximum` orphans and deletes them until the deadline,
 * releasing the claims it had no time for.
 */
async function pruneOrphanBatch(
  db: Database,
  maximum: number,
  deadline: number,
): Promise<OrphanBatch> {
  await db.delete(syncArtifacts).where(sql`
    ${syncArtifacts.expiresAt} <= now() or exists (
      select 1 from open_review_duck_repository repository
      where repository.id = ${syncArtifacts.repositoryId}
        and ${syncArtifacts.createdAt} < now() - repository."sourceRetentionDays" * interval '24 hours'
    )
  `);
  const deletionLeaseToken = randomUUID();
  const claimed = await db.transaction(async (tx) => {
    const candidates = await tx.execute<{
      id: string;
      state: typeof sourceBlobs.$inferSelect.state;
      updated_at: Date;
    }>(sql`
      select blob.id, blob.state, blob."updatedAt" as updated_at
      from open_review_duck_source_blob blob
      where blob."updatedAt" < now() - interval '1 hour'
        and (
          blob.state in ('ready', 'failed')
          or (
            blob.state = 'uploading'
            and blob."uploadLeaseExpiresAt" <= now()
          )
          or (
            blob.state = 'deleting'
            and blob."deletionLeaseExpiresAt" <= now()
          )
        )
        and not exists (
          select 1 from open_review_duck_snapshot_file file
          where file."currentBlobId" = blob.id
        )
        and not exists (
          select 1 from open_review_duck_snapshot_file file
          where file."previousBlobId" = blob.id
        )
        and not exists (
          select 1 from open_review_duck_semantic_artifact artifact
          where artifact."sourceBlobId" = blob.id
        )
        and not exists (
          select 1 from open_review_duck_ai_job_evidence evidence
          where evidence."sourceBlobId" = blob.id
        )
        and not exists (
          select 1 from open_review_duck_sync_artifact artifact
          where artifact."sourceBlobId" = blob.id and artifact."expiresAt" > now()
        )
      order by blob."updatedAt"
      limit ${maximum}
      for update of blob skip locked
    `);
    if (candidates.rows.length === 0) return [];
    const ids = candidates.rows.map(({ id }) => id);
    const previous = new Map(
      candidates.rows.map(({ id, state, updated_at }) => [
        id,
        { state, updatedAt: new Date(updated_at) },
      ]),
    );
    const rows = await tx
      .update(sourceBlobs)
      .set({
        state: "deleting",
        error: null,
        uploadLeaseToken: null,
        uploadLeaseExpiresAt: null,
        deletionLeaseToken,
        deletionLeaseExpiresAt: new Date(
          Date.now() + DELETION_LEASE_MILLISECONDS,
        ),
      })
      .where(inArray(sourceBlobs.id, ids))
      .returning();
    return rows.map((blob) => ({
      ...blob,
      previousState: previous.get(blob.id)?.state ?? "failed",
      previousUpdatedAt: previous.get(blob.id)?.updatedAt ?? blob.updatedAt,
    }));
  });
  let released = 0;
  /**
   * Releases one unprocessed deletion claim without reviving an expired
   * upload. The row keeps the `updatedAt` it had, so the next sweep can claim
   * it again at once.
   */
  const release = async (
    blob: (typeof claimed)[number],
    { objectMayBeGone = false } = {},
  ) => {
    released += 1;
    await db
      .update(sourceBlobs)
      .set({
        // A row whose object a failed batch request may have deleted must not
        // be reused as ready without a store check.
        state:
          blob.previousState === "ready" && !objectMayBeGone
            ? "ready"
            : ("failed" as const),
        deletionLeaseToken: null,
        deletionLeaseExpiresAt: null,
        updatedAt: blob.previousUpdatedAt,
      })
      .where(
        and(
          eq(sourceBlobs.id, blob.id),
          eq(sourceBlobs.state, "deleting"),
          eq(sourceBlobs.deletionLeaseToken, deletionLeaseToken),
        ),
      );
  };
  /** Deletes one claimed object and then its row, unless the claim was lost. */
  const remove = async (blob: (typeof claimed)[number]) => {
    try {
      const owned = await db.query.sourceBlobs.findFirst({
        columns: { id: true },
        where: and(
          eq(sourceBlobs.id, blob.id),
          eq(sourceBlobs.state, "deleting"),
          eq(sourceBlobs.deletionLeaseToken, deletionLeaseToken),
        ),
      });
      if (!owned) return false;
      const store = await sourceObjectStore();
      if (blob.objectKey) {
        await store.delete(blob.objectKey);
      } else if (blob.customId && store.deleteByCustomId) {
        await store.deleteByCustomId(blob.customId);
      }
      const [removed] = await db
        .delete(sourceBlobs)
        .where(
          and(
            eq(sourceBlobs.id, blob.id),
            eq(sourceBlobs.state, "deleting"),
            eq(sourceBlobs.deletionLeaseToken, deletionLeaseToken),
          ),
        )
        .returning({ id: sourceBlobs.id });
      return Boolean(removed);
    } catch (cause) {
      await db
        .update(sourceBlobs)
        .set({
          state: "failed",
          error:
            cause instanceof Error ? cause.message : "Source deletion failed",
          deletionLeaseToken: null,
          deletionLeaseExpiresAt: null,
        })
        .where(
          and(
            eq(sourceBlobs.id, blob.id),
            eq(sourceBlobs.state, "deleting"),
            eq(sourceBlobs.deletionLeaseToken, deletionLeaseToken),
          ),
        );
      return false;
    }
  };
  /**
   * Deletes one batch of claimed objects with a single provider request and
   * then their rows. A failed request falls back to deleting each object on
   * its own, so one object the store refuses does not hold the others back.
   */
  const removeBatch = async (
    batch: (typeof claimed)[number][],
    deleteMany: (objectKeys: string[]) => Promise<void>,
  ) => {
    const owned = await db
      .select({ id: sourceBlobs.id, objectKey: sourceBlobs.objectKey })
      .from(sourceBlobs)
      .where(
        and(
          inArray(
            sourceBlobs.id,
            batch.map(({ id }) => id),
          ),
          eq(sourceBlobs.state, "deleting"),
          eq(sourceBlobs.deletionLeaseToken, deletionLeaseToken),
        ),
      );
    const keys = owned.flatMap(({ objectKey }) =>
      objectKey ? [objectKey] : [],
    );
    if (keys.length === 0) return 0;
    try {
      await deleteMany(keys);
    } catch {
      const ownedIds = new Set(owned.map(({ id }) => id));
      let removed = 0;
      for (const blob of batch) {
        if (!ownedIds.has(blob.id)) continue;
        if (Date.now() >= deadline) {
          await release(blob, { objectMayBeGone: true });
        } else if (await remove(blob)) removed += 1;
      }
      return removed;
    }
    const stillOwned = and(
      inArray(
        sourceBlobs.id,
        owned.map(({ id }) => id),
      ),
      eq(sourceBlobs.state, "deleting"),
      eq(sourceBlobs.deletionLeaseToken, deletionLeaseToken),
    );
    try {
      const removed = await db
        .delete(sourceBlobs)
        .where(stillOwned)
        .returning({ id: sourceBlobs.id });
      return removed.length;
    } catch (cause) {
      // The objects are gone; failed rows let a later upload restore them
      // and the next sweep delete the rows.
      await db
        .update(sourceBlobs)
        .set({
          state: "failed",
          error:
            cause instanceof Error ? cause.message : "Source deletion failed",
          deletionLeaseToken: null,
          deletionLeaseExpiresAt: null,
        })
        .where(stillOwned);
      return 0;
    }
  };
  const store = claimed.length > 0 ? await sourceObjectStore() : undefined;
  const deleteMany = store?.deleteMany?.bind(store);
  // Objects with a key go to the store in batches; a crashed upload known
  // only by its custom ID, or a store without batch deletes, goes one by one.
  const tasks: Array<
    | { kind: "batch"; blobs: (typeof claimed)[number][] }
    | { kind: "one"; blob: (typeof claimed)[number] }
  > = [];
  const keyed = deleteMany ? claimed.filter((blob) => blob.objectKey) : [];
  for (let start = 0; start < keyed.length; start += DELETION_BATCH_SIZE) {
    tasks.push({
      kind: "batch",
      blobs: keyed.slice(start, start + DELETION_BATCH_SIZE),
    });
  }
  for (const blob of claimed) {
    if (!deleteMany || !blob.objectKey) tasks.push({ kind: "one", blob });
  }
  // Object-store deletes are network round trips, so a few run at once to
  // drain a backlog within one maintenance invocation.
  let deleted = 0;
  let next = 0;
  /** Takes tasks in order until they or the deadline run out. */
  const worker = async () => {
    for (let task = tasks[next++]; task; task = tasks[next++]) {
      const blobs = task.kind === "batch" ? task.blobs : [task.blob];
      if (Date.now() >= deadline) {
        for (const blob of blobs) await release(blob);
      } else if (task.kind === "one") {
        if (await remove(task.blob)) deleted += 1;
      } else if (deleteMany) {
        // Read the result before adding: `deleted +=` would read the count
        // before the await and lose what other workers added meanwhile.
        const removed = await removeBatch(task.blobs, deleteMany);
        deleted += removed;
      }
    }
  };
  await Promise.all(
    Array.from(
      { length: Math.min(DELETION_CONCURRENCY, tasks.length) },
      worker,
    ),
  );
  return { claimed: claimed.length, deleted, released };
}

/** Whether a bounded orphan sweep left orphans behind. */
export interface OrphanSourceSweep {
  deleted: number;
  more: boolean;
}

/** Drains orphan batches without letting one maintenance invocation run indefinitely. */
export async function pruneAllOrphanSourceBlobs(
  db: Database,
  batchSize = ORPHAN_BATCH_SIZE,
  wallClockMilliseconds = 45_000,
): Promise<OrphanSourceSweep> {
  const deadline = Date.now() + wallClockMilliseconds;
  let deleted = 0;
  while (Date.now() < deadline) {
    // A batch that claimed fewer than it asked for found every orphan there
    // is; one the store refused, or one released at the deadline, does not
    // mean the backlog ran out.
    const batch = await pruneOrphanBatch(db, batchSize, deadline);
    deleted += batch.deleted;
    if (batch.claimed < batchSize) {
      return { deleted, more: batch.released > 0 };
    }
    // A full batch that deleted nothing points at a store outage; the drain
    // tries again after its pause rather than failing the whole backlog now.
    if (batch.deleted === 0) return { deleted, more: true };
  }
  return { deleted, more: true };
}
