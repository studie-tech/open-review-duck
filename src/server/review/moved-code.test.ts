import { beforeEach, describe, expect, it, vi } from "vitest";
import type { db as database } from "~/server/db";

const mocks = vi.hoisted(() => ({
  hydrate: vi.fn(),
  blobs: vi.fn(),
}));

vi.mock("~/server/storage/review-units", () => ({
  hydrateReviewUnitsFromBlobs: mocks.hydrate,
  reviewUnitSourceBlobs: mocks.blobs,
}));

// Each stub database answers the snapshot unit read with its own units.
vi.mock("~/server/review/snapshot-units", () => ({
  loadSnapshotUnits: (database: { units: () => Promise<unknown> }) =>
    database.units(),
}));

const { snapshotMovedCode } = await import("./moved-code");

const moved = [
  "export function shippingCost(subtotal: number) {",
  "  if (subtotal >= 50) return 0;",
  "  return 5;",
  "}",
].join("\n");

/** Builds a snapshot whose first file moves code into its second file. */
function snapshotFiles(count: number) {
  const paths = Array.from({ length: count }, (_, index) => `src/f${index}.ts`);
  const contexts = paths.map((path, index) => ({
    path,
    changeType: index === 0 ? "deleted" : index === 1 ? "added" : "modified",
    currentBlobId: `current-${index}`,
    previousBlobId: index === 1 ? null : `previous-${index}`,
    startByte: 0,
    endByte: 0,
    previousStartByte: 0,
    previousEndByte: 0,
  }));
  const files = contexts.map(({ path, changeType }) => ({
    path,
    changeType,
    previousPath: null,
    isBinary: false,
    skipReason: null,
  }));
  return { contexts, files };
}

/** Returns a database double serving one snapshot's contexts and files. */
function fakeDatabase(count: number) {
  const { contexts, files } = snapshotFiles(count);
  const reads = { contexts: 0, files: 0 };
  const db = {
    units: async () => {
      reads.contexts += 1;
      return contexts;
    },
    query: {
      snapshotFiles: {
        findMany: async () => {
          reads.files += 1;
          return files;
        },
      },
    },
  } as unknown as typeof database;
  return { db, reads };
}

let inFlight = 0;
let peak = 0;

beforeEach(() => {
  inFlight = 0;
  peak = 0;
  mocks.blobs.mockReset().mockResolvedValue(new Map());
  mocks.hydrate
    .mockReset()
    .mockImplementation(
      async (
        _rows: unknown,
        [context]: Array<{ path: string; changeType: string }>,
      ) => {
        inFlight += 1;
        peak = Math.max(peak, inFlight);
        await new Promise((resolve) => setTimeout(resolve, 2));
        inFlight -= 1;
        const index = Number(context?.path.match(/\d+/)?.[0]);
        return [
          {
            ...context,
            source: index === 1 ? moved : `const kept${index} = ${index};`,
            previousSource:
              index === 0
                ? moved
                : index === 1
                  ? null
                  : `const kept${index} = ${index};`,
          },
        ];
      },
    );
});

describe("snapshotMovedCode", () => {
  it("reads a large snapshot's files in one bounded pool and finds the move", async () => {
    const { db } = fakeDatabase(40);
    const result = await snapshotMovedCode(db, crypto.randomUUID());
    expect(mocks.blobs).toHaveBeenCalledTimes(1);
    expect(mocks.hydrate).toHaveBeenCalledTimes(40);
    expect(peak).toBe(16);
    expect(result).toEqual([
      {
        path: "src/f0.ts",
        previous: [{ startLine: 1, endLine: 4 }],
        current: [],
      },
      {
        path: "src/f1.ts",
        previous: [],
        current: [{ startLine: 1, endLine: 4 }],
      },
    ]);
  });

  it("computes each snapshot once for sequential and concurrent requests", async () => {
    const { db, reads } = fakeDatabase(3);
    const snapshotId = crypto.randomUUID();
    const [first, concurrent] = await Promise.all([
      snapshotMovedCode(db, snapshotId),
      snapshotMovedCode(db, snapshotId),
    ]);
    const later = await snapshotMovedCode(db, snapshotId);
    expect(concurrent).toBe(first);
    expect(later).toBe(first);
    expect(reads).toEqual({ contexts: 1, files: 1 });
    expect(mocks.hydrate).toHaveBeenCalledTimes(3);
  });

  it("retries a snapshot whose sources could not be read", async () => {
    const { db, reads } = fakeDatabase(2);
    const snapshotId = crypto.randomUUID();
    mocks.blobs.mockRejectedValueOnce(new Error("store unavailable"));
    await expect(snapshotMovedCode(db, snapshotId)).rejects.toThrow(
      "store unavailable",
    );
    await expect(snapshotMovedCode(db, snapshotId)).resolves.toHaveLength(2);
    expect(reads.contexts).toBe(2);
  });

  it("keeps a bounded number of snapshots", async () => {
    const { db, reads } = fakeDatabase(1);
    const first = crypto.randomUUID();
    await snapshotMovedCode(db, first);
    for (let index = 0; index < 64; index++) {
      await snapshotMovedCode(db, crypto.randomUUID());
    }
    expect(reads.contexts).toBe(65);
    await snapshotMovedCode(db, first);
    expect(reads.contexts).toBe(66);
  });
});
