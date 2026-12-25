import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  providerConnections,
  repositories,
  sourceBlobs,
  syncArtifacts,
  users,
  workspaces,
} from "@/drizzle/schema";
import { analyzeFiles } from "~/server/analysis/engine";
import { withPreparedTreeSitterLanguages } from "~/server/analysis/tree-sitter";
import type { SourceFile } from "~/server/analysis/types";
import { db } from "~/server/db";
import { sourceObjectStore } from "~/server/storage";
import { createSyncArtifactCache, syncArtifactKey } from "./artifact-cache";
import { analyzeFilesIncrementally } from "./incremental-analysis";

const userId = `sync-cache-${randomUUID()}`;
const workspaceId = randomUUID();
const repositoryId = randomUUID();
const connectionId = randomUUID();

beforeAll(async () => {
  await db.insert(users).values({ id: userId });
  await db.insert(workspaces).values({
    id: workspaceId,
    ownerId: userId,
    name: "Sync cache integration",
    slug: randomUUID(),
  });
  await db.insert(providerConnections).values({
    id: connectionId,
    workspaceId,
    provider: "github",
    externalAccountId: "cache-test",
    displayName: "Cache integration",
  });
  await db.insert(repositories).values({
    id: repositoryId,
    workspaceId,
    connectionId,
    externalId: "123",
    owner: "integration",
    name: "cache",
    defaultBranch: "main",
    webUrl: "https://github.com/integration/cache",
  });
});
afterAll(async () => {
  await db.delete(workspaces).where(eq(workspaces.id, workspaceId));
  await db.delete(users).where(eq(users.id, userId));
});

/** Opens a new process-equivalent cache using only durable database and private objects. */
const openCache = () =>
  createSyncArtifactCache(db, repositoryId, workspaceId, 7);

describe("durable synchronization checkpoints", () => {
  it("downloads only the changed immutable content across a 117-file PR update", async () => {
    const initial = await openCache();
    const download = vi.fn(async () => "export const value = '🦆';\n");
    for (let index = 0; index < 117; index++)
      await initial.loadSource(`blob:${index}`, download);
    expect(download).toHaveBeenCalledTimes(117);
    const next = await openCache();
    download.mockClear();
    for (let index = 0; index < 117; index++)
      await next.loadSource(
        index === 0 ? "blob:changed" : `blob:${index}`,
        download,
      );
    expect(download).toHaveBeenCalledOnce();
    expect(next.metrics).toMatchObject({
      sourceReused: 116,
      sourceDownloaded: 1,
    });
  });

  it("looks up the checkpoints a run reads together in one query", async () => {
    const initial = await openCache();
    for (let index = 0; index < 40; index++)
      await initial.loadSource(`batched:${index}`, async () => `${index}`);
    const next = await openCache();
    const select = vi.spyOn(db, "select");
    const download = vi.fn(async () => "fresh");
    try {
      const texts = await Promise.all(
        Array.from({ length: 40 }, (_, index) =>
          next.loadSource(`batched:${index}`, download),
        ),
      );
      expect(texts).toEqual(
        Array.from({ length: 40 }, (_, index) => `${index}`),
      );
      expect(select).toHaveBeenCalledOnce();
      expect(download).not.toHaveBeenCalled();
    } finally {
      select.mockRestore();
    }
  });

  it("deduplicates concurrent loads and resumes work completed before a later failure", async () => {
    const initial = await openCache();
    const load = vi.fn(async () => "completed source");
    await Promise.all([
      initial.loadSource("concurrent", load),
      initial.loadSource("concurrent", load),
    ]);
    expect(load).toHaveBeenCalledOnce();
    await expect(
      initial.loadSource("failed", async () => {
        throw new Error("provider unavailable");
      }),
    ).rejects.toThrow("provider unavailable");
    const retry = await openCache();
    await expect(retry.loadSource("concurrent", load)).resolves.toBe(
      "completed source",
    );
    expect(load).toHaveBeenCalledOnce();
  });

  it("repairs a missing recent private object instead of trusting its ready row", async () => {
    const identity = "repairable";
    const text = "private repair fixture";
    const initial = await openCache();
    await initial.loadSource(identity, async () => text);
    const entry = await db.query.syncArtifacts.findFirst({
      where: eq(
        syncArtifacts.cacheKey,
        syncArtifactKey("provider-source-v1", identity),
      ),
    });
    const blob = await db.query.sourceBlobs.findFirst({
      where: eq(sourceBlobs.id, entry?.sourceBlobId ?? randomUUID()),
    });
    if (!blob?.objectKey) throw new Error("Fixture object missing");
    await (await sourceObjectStore()).delete(blob.objectKey);
    const fallback = vi.fn(async () => text);
    await expect(
      (await openCache()).loadSource(identity, fallback),
    ).resolves.toBe(text);
    expect(fallback).toHaveBeenCalledOnce();
    fallback.mockClear();
    await expect(
      (await openCache()).loadSource(identity, fallback),
    ).resolves.toBe(text);
    expect(fallback).not.toHaveBeenCalled();
  });

  it("respects expiration and a shortened repository retention policy", async () => {
    const initial = await openCache();
    await initial.loadSource("expired", async () => "old");
    await db
      .update(syncArtifacts)
      .set({ createdAt: new Date(Date.now() - 2 * 86_400_000) })
      .where(
        eq(
          syncArtifacts.cacheKey,
          syncArtifactKey("provider-source-v1", "expired"),
        ),
      );
    const shortened = await createSyncArtifactCache(
      db,
      repositoryId,
      workspaceId,
      1,
    );
    const load = vi.fn(async () => "new");
    await expect(shortened.loadSource("expired", load)).resolves.toBe("new");
    expect(load).toHaveBeenCalledOnce();
    const fresh = await createSyncArtifactCache(
      db,
      repositoryId,
      workspaceId,
      1,
    );
    await expect(fresh.loadSource("expired", load)).resolves.toBe("new");
    expect(load).toHaveBeenCalledOnce();
  });
});

describe("checkpoint expiry", () => {
  /** Reads when one source checkpoint expires. */
  async function expiry(identity: string) {
    const entry = await db.query.syncArtifacts.findFirst({
      columns: { expiresAt: true },
      where: eq(
        syncArtifacts.cacheKey,
        syncArtifactKey("provider-source-v1", identity),
      ),
    });
    return entry?.expiresAt.getTime() ?? 0;
  }

  /** Moves one source checkpoint's expiry to this many days from now. */
  async function expireIn(identity: string, days: number) {
    await db
      .update(syncArtifacts)
      .set({ expiresAt: new Date(Date.now() + days * 86_400_000) })
      .where(
        eq(
          syncArtifacts.cacheKey,
          syncArtifactKey("provider-source-v1", identity),
        ),
      );
  }

  it("keeps a checkpoint nobody reads for two days", async () => {
    await (await openCache()).loadSource("idle", async () => "idle");

    const days = ((await expiry("idle")) - Date.now()) / 86_400_000;
    expect(days).toBeGreaterThan(1.9);
    expect(days).toBeLessThanOrEqual(2);
  });

  it("extends a checkpoint each synchronization reads", async () => {
    await (await openCache()).loadSource("busy", async () => "busy");
    await expireIn("busy", 0.5);

    const load = vi.fn(async () => "fresh");
    await expect((await openCache()).loadSource("busy", load)).resolves.toBe(
      "busy",
    );

    expect(load).not.toHaveBeenCalled();
    expect((await expiry("busy")) - Date.now()).toBeGreaterThan(
      1.9 * 86_400_000,
    );
  });

  it("leaves a checkpoint renewed within the last day as it is", async () => {
    await (await openCache()).loadSource("recent", async () => "recent");
    await expireIn("recent", 1.5);
    const before = await expiry("recent");
    const update = vi.spyOn(db, "update");

    try {
      await (await openCache()).loadSource("recent", async () => "fresh");
      expect(update).not.toHaveBeenCalled();
    } finally {
      update.mockRestore();
    }
    expect(await expiry("recent")).toBe(before);
  });

  it("stops reusing a checkpoint once the repository's retention has passed", async () => {
    await (await openCache()).loadSource("retained", async () => "old");
    await db
      .update(syncArtifacts)
      .set({ createdAt: new Date(Date.now() - 8 * 86_400_000) })
      .where(
        eq(
          syncArtifacts.cacheKey,
          syncArtifactKey("provider-source-v1", "retained"),
        ),
      );

    const load = vi.fn(async () => "new");
    // A week of retention: the checkpoint was written eight days ago.
    await expect(
      (await openCache()).loadSource("retained", load),
    ).resolves.toBe("new");
    expect(load).toHaveBeenCalledOnce();
  });
});

describe("durable incremental analysis", () => {
  it("reuses 116 file extractions and produces the same graph as full analysis after one update", async () => {
    const files: SourceFile[] = Array.from({ length: 117 }, (_, index) => ({
      path: `src/file-${index}.ts`,
      changeType: "added",
      content: `export function value${index}() { return 1; }\n`,
    }));
    const first = await openCache();
    await analyzeFilesIncrementally(files, first);
    expect(first.metrics.analysisExtracted).toBe(117);
    files[0] = {
      path: "src/file-0.ts",
      changeType: "added",
      content: "export function value0() { return 2; }\n",
    };
    const next = await openCache();
    const result = await analyzeFilesIncrementally(files, next);
    expect(next.metrics).toMatchObject({
      analysisExtracted: 1,
      analysisReused: 116,
    });
    const full = await withPreparedTreeSitterLanguages(["typescript"], () =>
      analyzeFiles(files),
    );
    expect(result).toEqual(full);
  });

  it("invalidates extraction when the comparison side or path changes", async () => {
    const original: SourceFile = {
      path: "src/renamed.ts",
      previousPath: "src/old.ts",
      changeType: "renamed",
      previousContent: "export const oldValue = 1;\n",
      content: "export const newValue = 2;\n",
    };
    await analyzeFilesIncrementally([original], await openCache());
    for (const file of [
      { ...original, previousContent: "export const oldValue = 3;\n" },
      { ...original, previousPath: "src/another.ts" },
      { ...original, path: "src/moved.ts" },
    ]) {
      const next = await openCache();
      await analyzeFilesIncrementally([file], next);
      expect(next.metrics.analysisExtracted).toBe(1);
      expect(next.metrics.analysisReused).toBe(0);
    }
  });
});

describe("manifest and source revision races", () => {
  it("never persists content under a provider blob identity it cannot verify", async () => {
    /** Accepts only bytes belonging to the manifest revision being cached. */
    const valid = (text: string) => text === "revision B";
    const raced = await openCache();
    await expect(
      raced.loadSource("manifest-B", async () => "revision A", valid),
    ).resolves.toBe("revision A");
    const next = await openCache();
    const correct = vi.fn(async () => "revision B");
    await expect(next.loadSource("manifest-B", correct, valid)).resolves.toBe(
      "revision B",
    );
    expect(correct).toHaveBeenCalledOnce();
    const verified = await openCache();
    correct.mockClear();
    await expect(
      verified.loadSource("manifest-B", correct, valid),
    ).resolves.toBe("revision B");
    expect(correct).not.toHaveBeenCalled();
  });

  it("does not share an unverified source result between different path loaders", async () => {
    const cache = await openCache();
    /** Accepts only bytes belonging to the manifest revision being cached. */
    const valid = (text: string) => text === "expected";
    const first = vi.fn(async () => "old first file");
    const second = vi.fn(async () => "old second file");
    await expect(
      Promise.all([
        cache.loadSource("raced-shared-blob", first, valid),
        cache.loadSource("raced-shared-blob", second, valid),
      ]),
    ).resolves.toEqual(["old first file", "old second file"]);
    expect(first).toHaveBeenCalledOnce();
    expect(second).toHaveBeenCalledOnce();
  });
});

it("bounds checkpoint uploads even when provider candidates exceed the review source budget", async () => {
  const cache = await openCache();
  const source = "x".repeat(2_000_000);
  for (let index = 0; index < 11; index++)
    await cache.loadSource(`budget-${index}`, async () => source);
  const next = await openCache();
  const fallback = vi.fn(async () => source);
  await expect(next.loadSource("budget-10", fallback)).resolves.toBe(source);
  expect(fallback).toHaveBeenCalledOnce();
  await expect(next.loadSource("budget-0", fallback)).resolves.toBe(source);
  expect(fallback).toHaveBeenCalledOnce();
});

it("rebuilds imports correctly from durable facts after all analysis modules reload", async () => {
  const files: SourceFile[] = [
    {
      path: "cold/a.ts",
      changeType: "added",
      content: "export function work() { return 1; }\n",
    },
    {
      path: "cold/b.ts",
      changeType: "added",
      content: "export function work() { return 2; }\n",
    },
    {
      path: "cold/caller.ts",
      changeType: "added",
      content:
        "import { work } from './a';\nexport function caller() { return work(); }\n",
    },
  ];
  const original = await analyzeFilesIncrementally(files, await openCache());
  // All parser language caches are module-local. A fresh module graph models
  // a new serverless worker, while checkpoints still live in the DB/store.
  vi.resetModules();
  const { analyzeFilesIncrementally: coldAnalyze } = await import(
    "./incremental-analysis"
  );
  const cache = await openCache();
  const restored = await coldAnalyze(files, cache);
  expect(cache.metrics).toMatchObject({
    analysisExtracted: 0,
    analysisReused: 3,
  });
  expect(restored).toEqual(original);
  const caller = restored.units.find((unit) => unit.name === "caller");
  const target = restored.units.find(
    (unit) => unit.path === "cold/a.ts" && unit.name === "work",
  );
  expect(caller?.dependencies).toContain(target?.stableKey);
});
