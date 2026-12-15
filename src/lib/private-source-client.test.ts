import { createHash } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  hydratePrivateReviewSources,
  prioritizePrivateReviewSources,
  VerifiedPrivateSourceCache,
} from "./private-source-client";

afterEach(() => vi.unstubAllGlobals());

describe("hydratePrivateReviewSources", () => {
  it("prefetches the visible concept before the remaining review path", () => {
    const sources = [
      { id: "later", path: "src/later.ts" },
      { id: "related", path: "src/related.ts" },
      { id: "active", path: "src/active.ts" },
      { id: "same-file", path: "src/active.ts" },
      { id: "other-related-file", path: "src/related.ts" },
    ];

    expect(
      prioritizePrivateReviewSources(sources, {
        activeId: "active",
        activePath: "src/active.ts",
        relatedIds: new Set(["active", "related"]),
        relatedPaths: new Set(["src/active.ts", "src/related.ts"]),
      }).map(({ id }) => id),
    ).toEqual([
      "active",
      "related",
      "same-file",
      "other-related-file",
      "later",
    ]);
  });

  it("keeps successfully hydrated files when another private object fails", async () => {
    const source = "export const ready = true;\n";
    const digest = createHash("sha256").update(source).digest("hex");
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request) => {
        const url = String(input);
        if (url.includes("failed-blob")) {
          return new Response(null, { status: 503 });
        }
        if (url.startsWith("/api/source/")) {
          return Response.json({
            digest,
            signedUrl: "https://private.example/source",
          });
        }
        return new Response(source);
      }),
    );
    const base = {
      previousBlobId: null,
      previousStartByte: null,
      previousEndByte: null,
      startByte: 0,
      endByte: Buffer.byteLength(source),
    };
    const result = await hydratePrivateReviewSources(
      [
        { ...base, currentBlobId: "ready-blob", path: "src/ready.ts" },
        {
          ...base,
          currentBlobId: "failed-blob",
          path: "src/unavailable.ts",
        },
      ],
      "snapshot",
      new Map(),
      1,
    );

    expect(result.units[0]).toMatchObject({ source });
    expect(result.units[1]).not.toHaveProperty("source");
    expect(result.failures).toHaveLength(1);
    expect(result.failures[0]?.path).toBe("src/unavailable.ts");
    expect(result.successfulIndexes).toEqual([0]);
  });

  it("reads the bytes a self-hosted installation serves for itself", async () => {
    const source = "export const local = true;\n";
    const digest = createHash("sha256").update(source).digest("base64");
    const fetchMock = vi.fn(
      async (_input: string | URL | Request) =>
        new Response(source, { headers: { Digest: `sha-256=${digest}` } }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const result = await hydratePrivateReviewSources(
      [
        {
          currentBlobId: "blob",
          previousBlobId: null,
          startByte: 0,
          endByte: Buffer.byteLength(source),
          previousStartByte: null,
          previousEndByte: null,
          path: "src/local.ts",
        },
      ],
      "snapshot",
      new Map(),
      1,
    );

    expect(result.units[0]).toMatchObject({ source });
    expect(result.failures).toEqual([]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(String(fetchMock.mock.calls[0]?.[0])).toContain("/api/source/blob");
  });

  it("asks again for an object whose download failed", async () => {
    const source = "export const retried = true;\n";
    const digest = createHash("sha256").update(source).digest("base64");
    const fetchMock = vi
      .fn(
        async (_input: string | URL | Request) =>
          new Response(source, { headers: { Digest: `sha-256=${digest}` } }),
      )
      .mockResolvedValueOnce(new Response("unavailable", { status: 503 }));
    vi.stubGlobal("fetch", fetchMock);
    const unit = {
      currentBlobId: "blob",
      previousBlobId: null,
      startByte: 0,
      endByte: Buffer.byteLength(source),
      previousStartByte: null,
      previousEndByte: null,
      path: "src/retried.ts",
    };
    const downloads = new Map<string, Promise<Uint8Array>>();

    const failed = await hydratePrivateReviewSources(
      [unit],
      "snapshot",
      downloads,
      1,
    );
    expect(failed.failures).toHaveLength(1);
    expect(downloads.has("blob")).toBe(false);

    const retried = await hydratePrivateReviewSources(
      [unit],
      "snapshot",
      downloads,
      1,
    );
    expect(retried.failures).toEqual([]);
    expect(retried.units[0]).toMatchObject({ source });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("publishes successful units incrementally and forwards cancellation", async () => {
    const source = "ready\n";
    const digest = createHash("sha256").update(source).digest("hex");
    const controller = new AbortController();
    const hydrated = vi.fn();
    const fetchMock = vi.fn(
      async (input: string | URL | Request, _init?: RequestInit) =>
        String(input).startsWith("/api/source/")
          ? Response.json({
              digest,
              signedUrl: "https://private.example/source",
            })
          : new Response(source),
    );
    vi.stubGlobal("fetch", fetchMock);

    await hydratePrivateReviewSources(
      [
        {
          currentBlobId: "blob",
          previousBlobId: null,
          startByte: 0,
          endByte: Buffer.byteLength(source),
          previousStartByte: null,
          previousEndByte: null,
          path: "src/ready.ts",
        },
      ],
      "snapshot",
      new Map(),
      1,
      controller.signal,
      hydrated,
    );

    expect(hydrated).toHaveBeenCalledWith(
      0,
      expect.objectContaining({ source }),
    );
    const authorizationSignal = fetchMock.mock.calls.find(([url]) =>
      String(url).startsWith("/api/source/"),
    )?.[1]?.signal;
    const downloadSignal = fetchMock.mock.calls.find(
      ([url]) => String(url) === "https://private.example/source",
    )?.[1]?.signal;
    expect(authorizationSignal).toBeInstanceOf(AbortSignal);
    expect(downloadSignal).toBeInstanceOf(AbortSignal);
    expect(authorizationSignal?.aborted).toBe(false);
    expect(downloadSignal?.aborted).toBe(false);
    controller.abort();
    expect(authorizationSignal?.aborted).toBe(true);
    expect(downloadSignal?.aborted).toBe(true);
  });
});

describe("verified bytes across revisions", () => {
  it("reauthorizes every snapshot while downloading unchanged bytes only once", async () => {
    const source = "private cached source";
    const digest = createHash("sha256").update(source).digest("hex");
    const fetchMock = vi.fn(async (input: string | URL | Request) =>
      String(input).startsWith("/api/source/")
        ? Response.json({ digest, signedUrl: "https://private.example/source" })
        : new Response(source),
    );
    vi.stubGlobal("fetch", fetchMock);
    const reusable = new VerifiedPrivateSourceCache();
    const unit = {
      path: "file.ts",
      source: "",
      previousSource: null,
      currentBlobId: "blob",
      previousBlobId: null,
      startByte: 0,
      endByte: source.length,
      previousStartByte: null,
      previousEndByte: null,
    };
    for (const snapshot of ["old", "new"]) {
      const result = await hydratePrivateReviewSources(
        [unit],
        snapshot,
        new Map(),
        1,
        undefined,
        undefined,
        undefined,
        reusable,
      );
      expect(result.units[0]?.source).toBe(source);
    }
    expect(
      fetchMock.mock.calls.filter(([url]) =>
        String(url).startsWith("/api/source/"),
      ),
    ).toHaveLength(2);
    expect(
      fetchMock.mock.calls.filter(([url]) =>
        String(url).startsWith("https://"),
      ),
    ).toHaveLength(1);
    fetchMock.mockImplementation(
      async () => new Response(null, { status: 403 }),
    );
    const denied = await hydratePrivateReviewSources(
      [unit],
      "unauthorized",
      new Map(),
      1,
      undefined,
      undefined,
      undefined,
      reusable,
    );
    expect(denied.failures).toHaveLength(1);
  });

  it("bounds retained bytes and invalidates reuse when the stated digest changes", () => {
    const cache = new VerifiedPrivateSourceCache(3);
    cache.set("first", "digest", new Uint8Array([1, 2]));
    cache.set("second", "digest", new Uint8Array([3, 4]));
    expect(cache.get("first", "digest")).toBeUndefined();
    expect(cache.get("second", "changed-digest")).toBeUndefined();
    expect(cache.get("second", "digest")).toEqual(new Uint8Array([3, 4]));
  });
});
