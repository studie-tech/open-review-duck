import { randomUUID } from "node:crypto";
import { and, eq, inArray } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { sourceBlobs, users, workspaces } from "@/drizzle/schema";
import { db } from "~/server/db";
import { sourceObjectStore } from "./index";
import {
  persistSourceBlob,
  pruneAllOrphanSourceBlobs,
  pruneOrphanSourceBlobs,
  readSourceBlob,
  sourceDigest,
} from "./source-blobs";

const fixture = {
  userId: `source-blob-integration-${randomUUID()}`,
  workspaceId: randomUUID(),
};

beforeAll(async () => {
  await db.insert(users).values({ id: fixture.userId });
  await db.insert(workspaces).values({
    id: fixture.workspaceId,
    ownerId: fixture.userId,
    name: "Source blob integration workspace",
    slug: `source-blob-${randomUUID()}`,
  });
});

afterAll(async () => {
  await db.delete(users).where(eq(users.id, fixture.userId));
});

describe("source blob persistence", () => {
  it("rejects a second row for the same workspace digest", async () => {
    const bytes = new TextEncoder().encode(`unique-${randomUUID()}`);
    const digest = sourceDigest(bytes);
    await persistSourceBlob(db, { workspaceId: fixture.workspaceId, bytes });

    await expect(
      db.insert(sourceBlobs).values({
        workspaceId: fixture.workspaceId,
        digest,
        storage: "local",
        state: "uploading",
        byteLength: bytes.byteLength,
      }),
    ).rejects.toMatchObject({ cause: { code: "23505" } });

    const rows = await db.query.sourceBlobs.findMany({
      where: and(
        eq(sourceBlobs.workspaceId, fixture.workspaceId),
        eq(sourceBlobs.digest, digest),
      ),
    });
    expect(rows).toHaveLength(1);
    expect(rows[0]?.state).toBe("ready");
  });

  it("deduplicates concurrent uploads of identical content", async () => {
    const bytes = new TextEncoder().encode(`concurrent-${randomUUID()}`);
    const digest = sourceDigest(bytes);

    const [first, second] = await Promise.all([
      persistSourceBlob(db, {
        workspaceId: fixture.workspaceId,
        bytes,
        digest,
      }),
      persistSourceBlob(db, {
        workspaceId: fixture.workspaceId,
        bytes,
        digest,
      }),
    ]);

    expect(first.id).toBe(second.id);
    expect(first.state).toBe("ready");
    expect(first.objectKey).toBeTruthy();
    const rows = await db.query.sourceBlobs.findMany({
      where: and(
        eq(sourceBlobs.workspaceId, fixture.workspaceId),
        eq(sourceBlobs.digest, digest),
      ),
    });
    expect(rows).toHaveLength(1);
    expect(await readSourceBlob(first)).toEqual(bytes);
  });

  it("reclaims an uploading row whose lease expired", async () => {
    const bytes = new TextEncoder().encode(`expired-lease-${randomUUID()}`);
    const digest = sourceDigest(bytes);
    const [stale] = await db
      .insert(sourceBlobs)
      .values({
        workspaceId: fixture.workspaceId,
        digest,
        storage: "local",
        state: "uploading",
        byteLength: bytes.byteLength,
        uploadLeaseToken: randomUUID(),
        uploadLeaseExpiresAt: new Date(Date.now() - 60_000),
      })
      .returning();

    const ready = await persistSourceBlob(db, {
      workspaceId: fixture.workspaceId,
      bytes,
      digest,
    });
    expect(ready.id).toBe(stale?.id);
    expect(ready.state).toBe("ready");
    expect(ready.uploadLeaseToken).toBeNull();
    expect(await readSourceBlob(ready)).toEqual(bytes);
  });

  it("reclaims a failed row on the next persist attempt", async () => {
    const bytes = new TextEncoder().encode(`failed-retry-${randomUUID()}`);
    const digest = sourceDigest(bytes);
    const [failed] = await db
      .insert(sourceBlobs)
      .values({
        workspaceId: fixture.workspaceId,
        digest,
        storage: "local",
        state: "failed",
        byteLength: bytes.byteLength,
        error: "simulated upload failure",
      })
      .returning();

    const ready = await persistSourceBlob(db, {
      workspaceId: fixture.workspaceId,
      bytes,
      digest,
    });
    expect(ready.id).toBe(failed?.id);
    expect(ready.state).toBe("ready");
    expect(ready.error).toBeNull();
    expect(await readSourceBlob(ready)).toEqual(bytes);
  });
});

describe("orphan source blob pruning", () => {
  it("deletes unreferenced blobs past the grace period with their objects", async () => {
    /** Stores one distinct blob in the fixture workspace. */
    const persist = (label: string) =>
      persistSourceBlob(db, {
        workspaceId: fixture.workspaceId,
        bytes: new TextEncoder().encode(`${label}-${randomUUID()}`),
      });
    const orphans = await Promise.all([persist("orphan"), persist("orphan")]);
    const recent = await persist("recent");
    await db
      .update(sourceBlobs)
      // Collection walks the oldest blobs first, so these lead the batch.
      .set({ updatedAt: new Date(0) })
      .where(
        inArray(
          sourceBlobs.id,
          orphans.map(({ id }) => id),
        ),
      );

    expect(await pruneOrphanSourceBlobs(db, 2)).toBe(2);

    const remaining = await db.query.sourceBlobs.findMany({
      columns: { id: true },
      where: inArray(
        sourceBlobs.id,
        [...orphans, recent].map(({ id }) => id),
      ),
    });
    expect(remaining.map(({ id }) => id)).toEqual([recent.id]);
    const store = await sourceObjectStore();
    for (const orphan of orphans) {
      expect(await store.exists?.(orphan.objectKey ?? "")).toBe(false);
    }
    expect(await readSourceBlob(recent)).toBeTruthy();
  });

  /** The object store as one that deletes in batches, as both stores do. */
  type BatchDeletingStore = {
    deleteMany(objectKeys: string[]): Promise<void>;
  };

  /** Stores distinct orphans whose age puts them at the head of collection. */
  async function oldOrphans(count: number) {
    const orphans = await Promise.all(
      Array.from({ length: count }, (_, index) =>
        persistSourceBlob(db, {
          workspaceId: fixture.workspaceId,
          bytes: new TextEncoder().encode(
            `old-orphan-${index}-${randomUUID()}`,
          ),
        }),
      ),
    );
    await db
      .update(sourceBlobs)
      .set({ updatedAt: new Date(0) })
      .where(
        inArray(
          sourceBlobs.id,
          orphans.map(({ id }) => id),
        ),
      );
    return orphans;
  }

  /** Reads which of these blobs still have a row. */
  async function surviving(blobs: { id: string }[]) {
    const rows = await db.query.sourceBlobs.findMany({
      columns: { id: true },
      where: inArray(
        sourceBlobs.id,
        blobs.map(({ id }) => id),
      ),
    });
    return rows.map(({ id }) => id);
  }

  it("deletes a claimed batch with one store request", async () => {
    const orphans = await oldOrphans(5);
    const store = await sourceObjectStore();
    const deleteMany = vi.spyOn(store as BatchDeletingStore, "deleteMany");

    try {
      expect(await pruneOrphanSourceBlobs(db, 5)).toBe(5);
      expect(deleteMany).toHaveBeenCalledOnce();
      expect(new Set(deleteMany.mock.calls[0]?.[0])).toEqual(
        new Set(orphans.map(({ objectKey }) => objectKey)),
      );
    } finally {
      deleteMany.mockRestore();
    }
    expect(await surviving(orphans)).toEqual([]);
    for (const orphan of orphans) {
      expect(await store.exists?.(orphan.objectKey ?? "")).toBe(false);
    }
  });

  it("counts every batch the workers delete at once", async () => {
    const orphans = await oldOrphans(101);

    expect(await pruneOrphanSourceBlobs(db, 101)).toBe(101);
    expect(await surviving(orphans)).toEqual([]);
  });

  it("deletes each object on its own when the batch request fails", async () => {
    const orphans = await oldOrphans(3);
    const store = await sourceObjectStore();
    const deleteMany = vi
      .spyOn(store as BatchDeletingStore, "deleteMany")
      .mockRejectedValue(new Error("simulated batch failure"));

    try {
      expect(await pruneOrphanSourceBlobs(db, 3)).toBe(3);
    } finally {
      deleteMany.mockRestore();
    }
    expect(await surviving(orphans)).toEqual([]);
  });

  it("keeps sweeping batches until none is full", async () => {
    const orphans = await oldOrphans(7);

    const sweep = await pruneAllOrphanSourceBlobs(db, 3);

    expect(sweep.deleted).toBeGreaterThanOrEqual(7);
    expect(sweep.more).toBe(false);
    expect(await surviving(orphans)).toEqual([]);
  });

  it("keeps sweeping past an object the store refuses", async () => {
    const orphans = await oldOrphans(7);
    const [refused, ...others] = orphans;
    // The refused orphan is the oldest, so the first batch claims it.
    await db
      .update(sourceBlobs)
      .set({ updatedAt: new Date(-60_000) })
      .where(eq(sourceBlobs.id, refused?.id ?? ""));
    const store = await sourceObjectStore();
    const deleteMany = vi
      .spyOn(store as BatchDeletingStore, "deleteMany")
      .mockRejectedValue(new Error("simulated batch failure"));
    const remove = store.delete.bind(store);
    const deleteOne = vi
      .spyOn(store, "delete")
      .mockImplementation(async (objectKey) => {
        if (objectKey === refused?.objectKey) {
          throw new Error("simulated refusal");
        }
        await remove(objectKey);
      });

    try {
      const sweep = await pruneAllOrphanSourceBlobs(db, 3);
      expect(sweep.more).toBe(false);
    } finally {
      deleteMany.mockRestore();
      deleteOne.mockRestore();
    }
    expect(await surviving(others)).toEqual([]);
    const [kept] = await db
      .select({ state: sourceBlobs.state })
      .from(sourceBlobs)
      .where(eq(sourceBlobs.id, refused?.id ?? ""));
    expect(kept?.state).toBe("failed");
  });

  it("pauses when the store refuses a whole batch", async () => {
    const orphans = await oldOrphans(4);
    const store = await sourceObjectStore();
    const deleteMany = vi
      .spyOn(store as BatchDeletingStore, "deleteMany")
      .mockRejectedValue(new Error("simulated outage"));
    const deleteOne = vi
      .spyOn(store, "delete")
      .mockRejectedValue(new Error("simulated outage"));

    try {
      const sweep = await pruneAllOrphanSourceBlobs(db, 3);
      expect(sweep).toEqual({ deleted: 0, more: true });
      expect(deleteMany).toHaveBeenCalledOnce();
    } finally {
      deleteMany.mockRestore();
      deleteOne.mockRestore();
    }
    expect(await surviving(orphans)).toHaveLength(4);
    await db
      .update(sourceBlobs)
      .set({ updatedAt: new Date(0) })
      .where(
        inArray(
          sourceBlobs.id,
          orphans.map(({ id }) => id),
        ),
      );
    await pruneAllOrphanSourceBlobs(db, 10);
    expect(await surviving(orphans)).toEqual([]);
  });

  it("reports orphans left behind once its time runs out", async () => {
    await oldOrphans(2);

    await expect(pruneAllOrphanSourceBlobs(db, 1, 0)).resolves.toEqual({
      deleted: 0,
      more: true,
    });
    await pruneAllOrphanSourceBlobs(db, 10);
  });
});
