import { getTableColumns } from "drizzle-orm";
import { describe, expect, expectTypeOf, it } from "vitest";
import { reviewUnitVersions } from "@/drizzle/schema";
import { CURRENT_ANALYSIS_VERSION } from "~/server/analysis/engine";
import type { AnalyzedUnit } from "~/server/analysis/types";
import {
  UNIT_VERSION_PAYLOAD_COLUMNS,
  type UnitVersionPayload,
  type UnitVersionPayloadColumn,
  type UnitVersionSource,
  unitVersionDigest,
  unitVersionPayload,
} from "./unit-version";

const unit: AnalyzedUnit = {
  stableKey: "src/a.ts:function:alpha",
  path: "src/a.ts",
  language: "typescript",
  kind: "function",
  name: "alpha",
  signature: "alpha(value: number): number",
  startLine: 3,
  endLine: 9,
  source: "export function alpha(value: number) {\n  return value;\n}",
  previousSource: "export function alpha(value) {\n  return value;\n}",
  previousStartLine: 2,
  previousEndLine: 8,
  contentHash: "c".repeat(64),
  semanticHash: "s".repeat(64),
  changeType: "modified",
  complexity: 2,
  changedLineCount: 4,
  dependencies: ["src/b.ts:function:beta"],
  relatedRanges: [{ startLine: 12, endLine: 14, previousStartLine: 11 }],
  depth: 1,
  reviewOrder: 7,
};

const source: UnitVersionSource = {
  objectSide: "current",
  startByte: 40,
  endByte: 120,
  previousStartByte: 30,
  previousEndByte: 100,
};

const storedFile = {
  currentBlob: { id: "00000000-0000-4000-8000-000000000001" },
  previousBlob: { id: "00000000-0000-4000-8000-000000000002" },
};

const payload = unitVersionPayload(unit, source, storedFile);

/** A value for every payload column that differs from the one in `payload`. */
const otherValues = {
  analysisVersion: payload.analysisVersion + 1,
  stableKey: "src/a.ts:function:gamma",
  path: "src/c.ts",
  language: "javascript",
  kind: "method",
  name: "gamma",
  signature: null,
  startLine: 4,
  endLine: 10,
  startByte: 41,
  endByte: 121,
  previousStartByte: null,
  previousEndByte: 101,
  relatedRanges: [{ startLine: 12, endLine: 15, previousStartLine: 11 }],
  contentHash: "d".repeat(64),
  semanticHash: "t".repeat(64),
  changeType: "renamed",
  complexity: 3,
  changedLineCount: 5,
  currentBlobId: "00000000-0000-4000-8000-000000000003",
  previousBlobId: null,
} satisfies {
  [Column in UnitVersionPayloadColumn]: UnitVersionPayload[Column];
};

describe("review unit version payload", () => {
  it("covers every version column except identity, digest and creation time", () => {
    expectTypeOf<keyof UnitVersionPayload>().toEqualTypeOf<
      Exclude<
        keyof typeof reviewUnitVersions.$inferInsert,
        "id" | "pullRequestId" | "payloadDigest" | "createdAt"
      >
    >();
    const columns = Object.keys(getTableColumns(reviewUnitVersions)).filter(
      (column) =>
        !["id", "pullRequestId", "payloadDigest", "createdAt"].includes(column),
    );
    expect([...UNIT_VERSION_PAYLOAD_COLUMNS].sort()).toEqual(columns.sort());
    expect(Object.keys(payload).sort()).toEqual(columns.sort());
  });

  it("builds the version from the unit, its source range and its file's blobs", () => {
    expect(payload).toEqual({
      analysisVersion: CURRENT_ANALYSIS_VERSION,
      stableKey: unit.stableKey,
      path: unit.path,
      language: unit.language,
      kind: unit.kind,
      name: unit.name,
      signature: unit.signature,
      startLine: 3,
      endLine: 9,
      startByte: 40,
      endByte: 120,
      previousStartByte: 30,
      previousEndByte: 100,
      relatedRanges: unit.relatedRanges,
      contentHash: unit.contentHash,
      semanticHash: unit.semanticHash,
      changeType: "modified",
      complexity: 2,
      changedLineCount: 4,
      currentBlobId: storedFile.currentBlob.id,
      previousBlobId: storedFile.previousBlob.id,
    });
  });

  it("writes absent optional values as null", () => {
    const added = unitVersionPayload(
      {
        ...unit,
        signature: undefined,
        relatedRanges: undefined,
        changeType: "added",
      },
      { objectSide: "current", startByte: 0, endByte: 10 },
      { currentBlob: { id: storedFile.currentBlob.id } },
    );
    expect(added).toMatchObject({
      signature: null,
      relatedRanges: null,
      previousStartByte: null,
      previousEndByte: null,
      previousBlobId: null,
    });
  });

  it("reads a deleted unit from the previous blob", () => {
    const deleted = unitVersionPayload(
      { ...unit, changeType: "deleted" },
      { ...source, objectSide: "previous" },
      storedFile,
    );
    expect(deleted.currentBlobId).toBe(storedFile.previousBlob.id);
    expect(deleted.previousBlobId).toBe(storedFile.previousBlob.id);
  });

  it("records the analysis version it is given", () => {
    expect(
      unitVersionPayload(unit, source, storedFile, 3).analysisVersion,
    ).toBe(3);
  });

  it("leaves out what each snapshot decides for itself", () => {
    const reordered = unitVersionPayload(
      { ...unit, depth: 9, reviewOrder: 900, dependencies: [] },
      source,
      storedFile,
    );
    expect(reordered).toEqual(payload);
    expect(unitVersionDigest(reordered)).toEqual(unitVersionDigest(payload));
    for (const column of [
      "snapshotId",
      "snapshotFileId",
      "depth",
      "reviewOrder",
      "requiresReReview",
      "existedBefore",
    ]) {
      expect(UNIT_VERSION_PAYLOAD_COLUMNS).not.toContain(column);
      expect(payload).not.toHaveProperty(column);
    }
  });
});

describe("review unit version digest", () => {
  it("is a 32-byte SHA-256 that repeats for the same payload", () => {
    const digest = unitVersionDigest(payload);
    expect(digest).toBeInstanceOf(Buffer);
    expect(digest).toHaveLength(32);
    expect(unitVersionDigest(structuredClone(payload))).toEqual(digest);
    expect(
      unitVersionDigest(unitVersionPayload(unit, source, storedFile)),
    ).toEqual(digest);
  });

  it("keeps the encoding of digest format 1", () => {
    // The expected value is the SHA-256 of this payload's encoding written
    // out by hand, so a change to the encoding that keeps DIGEST_FORMAT fails.
    const fixed: UnitVersionPayload = {
      analysisVersion: 49,
      stableKey: "src/a.ts:function:alpha",
      path: "src/a.ts",
      language: "typescript",
      kind: "function",
      name: "alpha",
      signature: null,
      startLine: 3,
      endLine: 9,
      startByte: 40,
      endByte: 120,
      previousStartByte: null,
      previousEndByte: null,
      relatedRanges: [{ startLine: 12, endLine: 14 }],
      contentHash: "c",
      semanticHash: "s",
      changeType: "added",
      complexity: 2,
      changedLineCount: 4,
      currentBlobId: "00000000-0000-4000-8000-000000000001",
      previousBlobId: null,
    };
    expect(unitVersionDigest(fixed).toString("hex")).toBe(
      "daea898ca4a1956a0dbb79102283b3a1d72b2406ad12b8d214048aa6149f55c8",
    );
  });

  it("encodes a hole in related ranges as null, as JSON does", () => {
    const sparse = { ...payload, relatedRanges: new Array(1) };
    expect(unitVersionDigest(sparse)).not.toEqual(
      unitVersionDigest({ ...payload, relatedRanges: [] }),
    );
    expect(unitVersionDigest(sparse)).toEqual(
      unitVersionDigest({ ...payload, relatedRanges: JSON.parse("[null]") }),
    );
  });

  it("ignores the order of the payload's keys and of keys inside related ranges", () => {
    const reversed = Object.fromEntries(
      Object.entries(payload).reverse(),
    ) as UnitVersionPayload;
    expect(unitVersionDigest(reversed)).toEqual(unitVersionDigest(payload));
    const rangesReordered = {
      ...payload,
      relatedRanges: [{ previousStartLine: 11, endLine: 14, startLine: 12 }],
    };
    expect(unitVersionDigest(rangesReordered)).toEqual(
      unitVersionDigest(payload),
    );
  });

  it("treats a key holding undefined like a missing key, as jsonb does", () => {
    const withUndefined = {
      ...payload,
      relatedRanges: [
        {
          startLine: 12,
          endLine: 14,
          previousStartLine: 11,
          previousEndLine: undefined,
        },
      ],
    };
    expect(unitVersionDigest(withUndefined)).toEqual(
      unitVersionDigest(payload),
    );
  });

  it("changes when any single column changes", () => {
    const original = unitVersionDigest(payload);
    const digests = new Set([original.toString("hex")]);
    for (const column of UNIT_VERSION_PAYLOAD_COLUMNS) {
      const changed = unitVersionDigest({
        ...payload,
        [column]: otherValues[column],
      });
      expect(changed, column).not.toEqual(original);
      digests.add(changed.toString("hex"));
    }
    expect(digests.size).toBe(UNIT_VERSION_PAYLOAD_COLUMNS.length + 1);
  });

  it("tells an empty related range list apart from none", () => {
    expect(unitVersionDigest({ ...payload, relatedRanges: [] })).not.toEqual(
      unitVersionDigest({ ...payload, relatedRanges: null }),
    );
  });

  it("depends on the order of related ranges", () => {
    const [range] = payload.relatedRanges ?? [];
    const second = { startLine: 20, endLine: 22 };
    expect(
      unitVersionDigest({ ...payload, relatedRanges: [range ?? {}, second] }),
    ).not.toEqual(
      unitVersionDigest({ ...payload, relatedRanges: [second, range ?? {}] }),
    );
  });
});
