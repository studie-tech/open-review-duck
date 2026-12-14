import { describe, expect, it, vi } from "vitest";
import { CURRENT_ANALYSIS_VERSION } from "~/server/analysis/engine";
import type { db as database } from "~/server/db";
import type { PullRequestProvider } from "~/server/providers/types";
import { readSourceText, sourceDigest } from "~/server/storage/source-blobs";
import {
  downloadRepositoryFiles,
  ensureTimeRemaining,
  MAX_REPOSITORY_FILE_BYTES,
  REPOSITORY_SOURCE_BUDGET_BYTES,
  RepositorySyncTimeBudgetError,
  repositoryChangedFileCount,
  snapshotReadsHead,
} from "./sync";

vi.mock("~/server/storage/source-blobs", async (importOriginal) => {
  const original =
    await importOriginal<typeof import("~/server/storage/source-blobs")>();
  return { ...original, readSourceText: vi.fn(original.readSourceText) };
});

describe("repository branch source download", () => {
  it("counts a newly readable prior source without recounting unknown files", () => {
    expect(
      repositoryChangedFileCount([
        {
          path: "src/readable.ts",
          content: "export const ready = true;",
          changeType: "modified",
          previousSourceUnavailable: true,
        },
        {
          path: "src/still-skipped.ts",
          content: "",
          changeType: "modified",
          previousSourceUnavailable: true,
          skipReason: "too_large",
        },
        {
          path: "assets/logo.png",
          content: "",
          changeType: "modified",
          previousSourceUnavailable: true,
          isBinary: true,
        },
        {
          path: "src/unknown.ts",
          content: "export const unknown = true;",
          changeType: "modified",
        },
      ]),
    ).toBe(1);
  });

  it("keeps a previously skipped text file distinct from binary content", async () => {
    const db = {
      query: {
        snapshotFiles: {
          findMany: vi.fn(async () => [
            {
              path: "src/large.ts",
              changeType: "modified",
              currentBlobId: "blob-1",
              isBinary: false,
              skipReason: "too_large",
            },
          ]),
        },
        sourceBlobs: {
          findMany: vi.fn(async () => [{ id: "blob-1", state: "ready" }]),
        },
      },
    } as unknown as typeof database;
    const provider = {
      listRepositoryFiles: vi.fn(async () => ["src/large.ts"]),
      getFileContent: vi.fn(async () => "export const readable = true;"),
    } as unknown as PullRequestProvider;

    const files = await downloadRepositoryFiles(
      db,
      {
        monitorId: "monitor",
        repositoryExternalId: "repository",
        ref: "revision",
        previousSnapshotId: "snapshot-1",
      },
      provider,
    );

    expect(files).toEqual([
      expect.objectContaining({
        path: "src/large.ts",
        previousSourceUnavailable: true,
      }),
    ]);
    expect(files[0]?.isBinary).toBeUndefined();
    expect(files[0]?.skipReason).toBeUndefined();
    expect(files[0]?.previousContent).toBeUndefined();
  });

  it("reads only changed and deleted preceding sources from storage", async () => {
    const unchanged = "export const unchanged = true;\n";
    /** Describes a stored object holding the given text. */
    const blob = (id: string, content: string) => ({
      id,
      state: "ready",
      objectKey: `objects/${id}`,
      digest: sourceDigest(Buffer.from(content)),
      encoding: "utf-8",
    });
    const db = {
      query: {
        snapshotFiles: {
          findMany: vi.fn(async () =>
            ["src/changed.ts", "src/removed.ts", "src/unchanged.ts"].map(
              (path, index) => ({
                path,
                changeType: "modified",
                currentBlobId: `blob-${index}`,
                isBinary: false,
                skipReason: null,
              }),
            ),
          ),
        },
        sourceBlobs: {
          findMany: vi.fn(async () => [
            blob("blob-0", "export const changed = 1;\n"),
            blob("blob-1", "export const removed = true;\n"),
            blob("blob-2", unchanged),
          ]),
        },
      },
    } as unknown as typeof database;
    const stored = new Map([
      ["objects/blob-0", "export const changed = 1;\n"],
      ["objects/blob-1", "export const removed = true;\n"],
    ]);
    vi.mocked(readSourceText).mockImplementation(async ({ objectKey }) => {
      const text = objectKey ? stored.get(objectKey) : undefined;
      if (text === undefined) throw new Error("unexpected storage read");
      return text;
    });
    const current = new Map([
      ["src/changed.ts", "export const changed = 2;\n"],
      ["src/unchanged.ts", unchanged],
    ]);
    const provider = {
      listRepositoryFiles: vi.fn(async () => [...current.keys()]),
      getFileContent: vi.fn(async (_repository: string, path: string) =>
        current.get(path),
      ),
    } as unknown as PullRequestProvider;

    try {
      const files = await downloadRepositoryFiles(
        db,
        {
          monitorId: "monitor",
          repositoryExternalId: "repository",
          ref: "revision",
          previousSnapshotId: "snapshot-1",
        },
        provider,
      );

      expect(
        vi.mocked(readSourceText).mock.calls.map(([read]) => read.objectKey),
      ).toEqual(expect.arrayContaining(["objects/blob-0", "objects/blob-1"]));
      expect(readSourceText).toHaveBeenCalledTimes(2);
      const byPath = new Map(files.map((file) => [file.path, file]));
      expect(byPath.get("src/unchanged.ts")).toMatchObject({
        content: unchanged,
        previousContent: unchanged,
        changeType: "modified",
      });
      expect(byPath.get("src/changed.ts")).toMatchObject({
        previousContent: "export const changed = 1;\n",
        previousSourceUnavailable: false,
      });
      expect(byPath.get("src/removed.ts")).toMatchObject({
        content: "export const removed = true;\n",
        changeType: "deleted",
      });
    } finally {
      vi.mocked(readSourceText).mockReset();
    }
  });

  it("stops provider reads in bounded batches once the source budget is full", async () => {
    const pathCount = 24;
    const paths = Array.from(
      { length: pathCount },
      (_value, index) =>
        `src/file-${String(pathCount - 1 - index).padStart(2, "0")}.ts`,
    );
    const source = "x".repeat(MAX_REPOSITORY_FILE_BYTES);
    const getFileContent = vi.fn(
      async (
        _repositoryExternalId: string,
        _path: string,
        _ref: string,
        _maximumBytes?: number,
      ) => source,
    );
    const provider = {
      listRepositoryFiles: vi.fn(async () => paths),
      getFileContent,
    } as unknown as PullRequestProvider;

    const files = await downloadRepositoryFiles(
      {} as typeof database,
      {
        monitorId: "monitor",
        repositoryExternalId: "repository",
        ref: "revision",
      },
      provider,
    );

    expect(files).toHaveLength(paths.length);
    expect(files.map(({ path }) => path)).toEqual([...paths].sort());
    const retained = Math.floor(
      REPOSITORY_SOURCE_BUDGET_BYTES / MAX_REPOSITORY_FILE_BYTES,
    );
    expect(files.filter(({ skipReason }) => !skipReason)).toHaveLength(
      retained,
    );
    expect(
      files.filter(({ skipReason }) => skipReason === "too_large"),
    ).toHaveLength(paths.length - retained);
    const batchSize = 4;
    const expectedReadCalls = Math.min(
      paths.length,
      Math.max(batchSize, Math.ceil(retained / batchSize) * batchSize),
    );
    expect(getFileContent).toHaveBeenCalledTimes(expectedReadCalls);
    for (const call of getFileContent.mock.calls) {
      expect(call[3]).toBe(MAX_REPOSITORY_FILE_BYTES);
    }
  });

  it("uses provider bulk reads and reports live download progress", async () => {
    const paths = Array.from(
      { length: 120 },
      (_value, index) => `src/file-${String(index).padStart(3, "0")}.ts`,
    );
    const getFileContents = vi.fn(
      async (_repositoryExternalId: string, batchPaths: readonly string[]) =>
        batchPaths.map((path) => ({ path, content: "export {};" })),
    );
    const getFileContent = vi.fn();
    const provider = {
      listRepositoryFiles: vi.fn(async () => paths),
      getFileContents,
      getFileContent,
    } as unknown as PullRequestProvider;
    const progress: number[] = [];

    const files = await downloadRepositoryFiles(
      {} as typeof database,
      {
        monitorId: "monitor",
        repositoryExternalId: "repository",
        ref: "revision",
        onProgress: async (value) => {
          progress.push(value);
        },
      },
      provider,
    );

    expect(files).toHaveLength(paths.length);
    expect(getFileContents).toHaveBeenCalledTimes(3);
    expect(getFileContent).not.toHaveBeenCalled();
    expect(progress[0]).toBe(28);
    expect(progress.at(-1)).toBe(54);
    expect(progress).toEqual([...progress].sort((left, right) => left - right));
  });
});

describe("repository snapshot reuse", () => {
  it("keeps a snapshot of the same head read with the current analysis", () => {
    expect(
      snapshotReadsHead(
        { headSha: "abc", analysisVersion: CURRENT_ANALYSIS_VERSION },
        "abc",
      ),
    ).toBe(true);
  });

  it("reads the branch again after the head moves", () => {
    expect(
      snapshotReadsHead(
        { headSha: "abc", analysisVersion: CURRENT_ANALYSIS_VERSION },
        "def",
      ),
    ).toBe(false);
  });

  it("reads an unchanged head again when its snapshot used an older analysis", () => {
    expect(
      snapshotReadsHead(
        { headSha: "abc", analysisVersion: CURRENT_ANALYSIS_VERSION - 1 },
        "abc",
      ),
    ).toBe(false);
  });

  it("reads a branch that has no snapshot yet", () => {
    expect(snapshotReadsHead(undefined, "abc")).toBe(false);
  });
});

describe("repository sync time budget", () => {
  it("fails a stage it cannot finish before the invocation is stopped", () => {
    const deadline = Date.now() + 60_000;
    expect(() =>
      ensureTimeRemaining(undefined, "saving", 100_000),
    ).not.toThrow();
    expect(() => ensureTimeRemaining(deadline, "analyzing", 100)).not.toThrow();
    let thrown: unknown;
    try {
      ensureTimeRemaining(deadline, "saving", 12_000);
    } catch (cause) {
      thrown = cause;
    }
    expect(thrown).toBeInstanceOf(RepositorySyncTimeBudgetError);
    expect(thrown).toMatchObject({
      exceedsRun: true,
      message:
        "This repository is too large to synchronize in one run: its 12,000 review units could not be saved within the run's time limit.",
    });
  });

  it("reports a stage left short by earlier stages as a time shortfall", () => {
    const now = Date.now();
    let thrown: unknown;
    try {
      ensureTimeRemaining(now + 25_000, "analyzing", 100, now - 270_000);
    } catch (cause) {
      thrown = cause;
    }
    expect(thrown).toBeInstanceOf(RepositorySyncTimeBudgetError);
    expect(thrown).toMatchObject({
      exceedsRun: false,
      message:
        "Synchronization ran out of time: its 100 files could not be analyzed before this run's time limit.",
    });
  });
});
