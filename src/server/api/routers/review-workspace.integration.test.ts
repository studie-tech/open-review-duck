import { eq } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { reviewSnapshots, users } from "@/drizzle/schema";
import { createCallerFactory } from "~/server/api/trpc";
import { db } from "~/server/db";
import { loadSnapshotUnits } from "~/server/review/snapshot-units";
import { hydrateReviewUnits } from "~/server/storage/review-units";
import { createMovedCodeFixture } from "~/test/moved-code-fixture";
import {
  describeEachUnitStorageMode,
  storeUnitsAsVersions,
} from "~/test/unit-storage";
import { reviewRouter } from "./review";

let fixture: Awaited<ReturnType<typeof createMovedCodeFixture>>;
const createCaller = createCallerFactory(reviewRouter);

beforeAll(async () => {
  fixture = await createMovedCodeFixture();
});
afterAll(async () => {
  if (!fixture) return;
  await db
    .delete(reviewSnapshots)
    .where(eq(reviewSnapshots.id, fixture.snapshotId));
  await db.delete(users).where(eq(users.id, fixture.ownerId));
});

/** Reads the review workspace as the fixture's owner. */
function readWorkspace() {
  return createCaller({
    db,
    auth: { userId: fixture.ownerId, has: () => true },
    headers: new Headers(),
  }).workspace({ pullRequestId: fixture.pullRequestId });
}

const SOURCE_RANGE_FIELDS = [
  "currentBlobId",
  "endByte",
  "previousBlobId",
  "previousEndByte",
  "previousStartByte",
  "startByte",
];

describeEachUnitStorageMode("review workspace payload", (mode) => {
  beforeAll(async () => {
    if (mode === "versioned") {
      await storeUnitsAsVersions([fixture.pullRequestId]);
    }
  });

  it("embeds only the unit fields the reader uses", async () => {
    const workspace = await readWorkspace();
    expect(workspace.units.length).toBeGreaterThan(0);
    for (const unit of workspace.units) {
      expect(Object.keys(unit).sort()).toEqual(
        [
          ...SOURCE_RANGE_FIELDS,
          "changeType",
          "changedLineCount",
          "changedSinceSignOff",
          "dependencies",
          "depth",
          "endLine",
          "id",
          "kind",
          "language",
          "name",
          "path",
          "previousSource",
          "relatedRanges",
          "revisionState",
          "signOffOrigin",
          "source",
          "stableKey",
          "startLine",
          "status",
          "waitingSince",
        ].sort(),
      );
      expect(unit.source).toBe("");
      expect(unit.previousSource).toBeNull();
    }
  });

  it("embeds file contexts as source locations only", async () => {
    const workspace = await readWorkspace();
    expect(workspace.fileContexts.map(({ path }) => path).sort()).toEqual([
      "src/checkout-helpers.ts",
      "src/checkout.ts",
      "src/pricing/shipping.ts",
      "src/pricing/subtotal.ts",
    ]);
    for (const context of workspace.fileContexts) {
      expect(Object.keys(context).sort()).toEqual(
        [
          ...SOURCE_RANGE_FIELDS,
          "changeType",
          "id",
          "language",
          "path",
          "previousSource",
          "source",
        ].sort(),
      );
    }
  });

  it("embeds concepts without their storage bookkeeping", async () => {
    const workspace = await readWorkspace();
    expect(workspace.concepts.length).toBeGreaterThan(0);
    for (const concept of workspace.concepts) {
      expect(Object.keys(concept).sort()).toEqual(
        [
          "changedLineCount",
          "dependencies",
          "fileCount",
          "id",
          "memberIds",
          "oversized",
          "rationale",
          "reviewOrder",
          "signedMemberCount",
          "stableKey",
          "status",
          "title",
        ].sort(),
      );
    }
  });

  it("keeps the ranges that locate each unit's private source", async () => {
    const workspace = await readWorkspace();
    const stored = await loadSnapshotUnits(db, {
      snapshotId: fixture.snapshotId,
    });
    const expected = new Map(
      (await hydrateReviewUnits(db, stored)).map((unit) => [unit.id, unit]),
    );
    const located = await hydrateReviewUnits(db, [
      ...workspace.units,
      ...workspace.fileContexts,
    ]);
    expect(located).toHaveLength(stored.length);
    for (const unit of located) {
      expect(unit.source).toBe(expected.get(unit.id)?.source);
      expect(unit.previousSource).toBe(expected.get(unit.id)?.previousSource);
    }
  });
});
