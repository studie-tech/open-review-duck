import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  providerConnections,
  pullRequests,
  repositories,
  reviewSnapshots,
  reviewUnits,
  reviewWaits,
  signOffs,
  snapshotFiles,
  users,
  workspaceMembers,
  workspaces,
} from "@/drizzle/schema";
import { db } from "~/server/db";
import {
  describeEachUnitStorageMode,
  onRowSignOffs,
  onRowWaits,
  storeUnitsAsVersions,
} from "~/test/unit-storage";
import {
  hasSignOffSinceSnapshot,
  latestMembersByStableKey,
  loadFileReviewFacts,
  loadFileUnitsWithReviewFacts,
  loadReviewerSnapshotState,
  loadSnapshotMembers,
  loadSnapshotUnits,
  memberReviewState,
  resolveUnitsForMember,
  resolveUnitsWithProviderForMember,
  reviewStateForMembers,
  signedOffSinceSnapshot,
  snapshotReviewCounts,
  unitsWithStableKeys,
} from "./snapshot-units";

const fixture = {
  userId: `snapshot-units-${randomUUID()}`,
  outsiderId: `snapshot-units-outsider-${randomUUID()}`,
  workspaceId: randomUUID(),
  connectionId: randomUUID(),
  repositoryId: randomUUID(),
  pullRequestId: randomUUID(),
  firstSnapshotId: randomUUID(),
  secondSnapshotId: randomUUID(),
};
const firstPublished = new Date("2026-01-01T00:00:00Z");
const secondPublished = new Date("2026-02-01T00:00:00Z");
const HEAD = "b".repeat(40);
const BASE = "0".repeat(40);

/** Unit ids by snapshot and stable key, filled as the fixture is written. */
const unitIds = new Map<string, string>();
const fileIds = new Map<string, string>();

/** Names one unit of one snapshot of the fixture. */
function unitId(snapshot: "first" | "second", stableKey: string) {
  const id = unitIds.get(`${snapshot}:${stableKey}`);
  if (!id) throw new Error(`no unit ${snapshot}:${stableKey}`);
  return id;
}

interface SeedUnit {
  stableKey: string;
  path: string;
  kind?: "file" | "function";
  name?: string;
  semanticHash?: string;
  requiresReReview?: boolean;
}

/** Writes one snapshot with its files and units in the given review order. */
async function seedSnapshot(
  label: "first" | "second",
  snapshot: { id: string; version: number; headSha: string; createdAt: Date },
  units: readonly SeedUnit[],
) {
  await db.insert(reviewSnapshots).values({
    ...snapshot,
    pullRequestId: fixture.pullRequestId,
    baseSha: BASE,
  });
  const paths = [...new Set(units.map(({ path }) => path))];
  const files = await db
    .insert(snapshotFiles)
    .values(
      paths.map((path) => ({
        snapshotId: snapshot.id,
        path,
        language: "typescript",
        changeType: "modified" as const,
      })),
    )
    .returning({ id: snapshotFiles.id, path: snapshotFiles.path });
  for (const file of files) fileIds.set(`${label}:${file.path}`, file.id);
  const inserted = await db
    .insert(reviewUnits)
    .values(
      units.map((unit, reviewOrder) => ({
        snapshotId: snapshot.id,
        snapshotFileId: fileIds.get(`${label}:${unit.path}`),
        stableKey: unit.stableKey,
        path: unit.path,
        language: "typescript",
        kind: unit.kind ?? "function",
        name: unit.name ?? unit.stableKey,
        startLine: reviewOrder + 1,
        endLine: reviewOrder + 2,
        contentHash: `content-${unit.semanticHash ?? unit.stableKey}`,
        semanticHash: unit.semanticHash ?? `semantic-${unit.stableKey}`,
        reviewOrder,
        requiresReReview: unit.requiresReReview ?? false,
        createdAt: snapshot.createdAt,
      })),
    )
    .returning({ id: reviewUnits.id, stableKey: reviewUnits.stableKey });
  for (const unit of inserted) {
    unitIds.set(`${label}:${unit.stableKey}`, unit.id);
  }
}

beforeAll(async () => {
  await db
    .insert(users)
    .values([{ id: fixture.userId }, { id: fixture.outsiderId }]);
  await db.insert(workspaces).values({
    id: fixture.workspaceId,
    ownerId: fixture.userId,
    name: "Snapshot units workspace",
    slug: `snapshot-units-${randomUUID()}`,
  });
  await db.insert(workspaceMembers).values({
    workspaceId: fixture.workspaceId,
    userId: fixture.userId,
    role: "owner",
  });
  await db.insert(providerConnections).values({
    id: fixture.connectionId,
    workspaceId: fixture.workspaceId,
    provider: "github",
    externalAccountId: `snapshot-units-${randomUUID()}`,
    displayName: "Snapshot units connection",
  });
  await db.insert(repositories).values({
    id: fixture.repositoryId,
    workspaceId: fixture.workspaceId,
    connectionId: fixture.connectionId,
    externalId: `snapshot-units-${randomUUID()}`,
    owner: "reviewduck",
    name: "snapshot-units",
    defaultBranch: "main",
    webUrl: "https://github.com/reviewduck/snapshot-units",
  });
  await db.insert(pullRequests).values({
    id: fixture.pullRequestId,
    repositoryId: fixture.repositoryId,
    externalId: `snapshot-units-${randomUUID()}`,
    number: 7,
    title: "Snapshot units",
    authorLogin: "reviewduck",
    sourceBranch: "feature",
    targetBranch: "main",
    headSha: HEAD,
    baseSha: BASE,
    webUrl: "https://github.com/reviewduck/snapshot-units/pull/7",
  });
  await seedSnapshot(
    "first",
    {
      id: fixture.firstSnapshotId,
      version: 1,
      headSha: "a".repeat(40),
      createdAt: firstPublished,
    },
    [
      { stableKey: "file:x", path: "src/x.ts", kind: "file" },
      { stableKey: "carried", path: "src/x.ts" },
      { stableKey: "changed", path: "src/x.ts" },
      { stableKey: "current", path: "src/y.ts" },
      { stableKey: "waiting", path: "src/y.ts" },
    ],
  );
  await seedSnapshot(
    "second",
    {
      id: fixture.secondSnapshotId,
      version: 2,
      headSha: HEAD,
      createdAt: secondPublished,
    },
    [
      { stableKey: "file:x", path: "src/x.ts", kind: "file" },
      { stableKey: "carried", path: "src/x.ts" },
      {
        stableKey: "changed",
        path: "src/x.ts",
        semanticHash: "semantic-changed-again",
        requiresReReview: true,
      },
      { stableKey: "current", path: "src/y.ts", name: "shared" },
      { stableKey: "waiting", path: "src/y.ts", name: "shared" },
      { stableKey: "added", path: "src/z.ts" },
    ],
  );
  await db.insert(signOffs).values(
    onRowSignOffs([
      // Reviewed on the first revision. A reviewer holds one sign-off on any
      // code, which sits on the newest row that has it.
      {
        unitId: unitId("second", "carried"),
        userId: fixture.userId,
        semanticHash: "semantic-carried",
        signedOffAt: new Date("2026-01-15T00:00:00Z"),
      },
      // Reviewed on the first revision, then changed by the second.
      {
        unitId: unitId("first", "changed"),
        userId: fixture.userId,
        semanticHash: "semantic-changed",
        signedOffAt: new Date("2026-01-10T00:00:00Z"),
      },
      // Reviewed on the second revision itself.
      {
        unitId: unitId("second", "current"),
        userId: fixture.userId,
        semanticHash: "semantic-current",
        signedOffAt: new Date("2026-02-02T00:00:00Z"),
      },
    ]),
  );
  await db
    .insert(reviewWaits)
    .values(
      onRowWaits([
        { unitId: unitId("second", "waiting"), userId: fixture.userId },
      ]),
    );
});

afterAll(async () => {
  await db
    .delete(pullRequests)
    .where(eq(pullRequests.id, fixture.pullRequestId));
  await db.delete(workspaces).where(eq(workspaces.id, fixture.workspaceId));
  await db.delete(users).where(eq(users.id, fixture.userId));
  await db.delete(users).where(eq(users.id, fixture.outsiderId));
});

describeEachUnitStorageMode("snapshot units", (mode) => {
  const versioned = mode === "versioned";
  const unitStorage = versioned ? 2 : 1;
  const secondSnapshot = {
    id: fixture.secondSnapshotId,
    pullRequestId: fixture.pullRequestId,
    version: 2,
    createdAt: secondPublished,
    unitStorage,
  };

  beforeAll(async () => {
    // The fixture is written as rows; reading versions needs them stored as
    // versions too, as the unit storage backfill stores them.
    if (versioned) await storeUnitsAsVersions([fixture.pullRequestId]);
  });

  describe("snapshot members and units", () => {
    it("lists a snapshot's members in review order with their file contexts", async () => {
      const members = await loadSnapshotMembers(db, fixture.secondSnapshotId);
      expect(members.map(({ stableKey }) => stableKey)).toEqual([
        "file:x",
        "carried",
        "changed",
        "current",
        "waiting",
        "added",
      ]);
      expect(members.filter(({ fileContext }) => fileContext)).toEqual([
        expect.objectContaining({ stableKey: "file:x", reviewOrder: 0 }),
      ]);
      expect(
        (
          await loadSnapshotMembers(db, fixture.secondSnapshotId, {
            paths: ["src/x.ts"],
            includeFileContexts: false,
          })
        ).map(({ stableKey, requiresReReview }) => [
          stableKey,
          requiresReReview,
        ]),
      ).toEqual([
        ["carried", false],
        ["changed", true],
      ]);
    });

    it("narrows units by scope, path, name, kind and id", async () => {
      const scope = { snapshotId: fixture.secondSnapshotId };
      /** Lists the stable keys of some units in the order they came back. */
      const keys = (rows: { stableKey: string }[]) =>
        rows.map(({ stableKey }) => stableKey);

      expect(
        keys(
          await loadSnapshotUnits(db, scope, {
            columns: { stableKey: true },
            include: "reviewable",
          }),
        ),
      ).toEqual(["carried", "changed", "current", "waiting", "added"]);
      expect(
        keys(await loadSnapshotUnits(db, scope, { include: "fileContexts" })),
      ).toEqual(["file:x"]);
      expect(
        keys(
          await loadSnapshotUnits(db, scope, {
            names: ["shared"],
            paths: ["src/y.ts", "src/z.ts"],
          }),
        ),
      ).toEqual(["current", "waiting"]);
      expect(
        keys(
          await loadSnapshotUnits(db, scope, {
            excludeKinds: ["file"],
            limit: 2,
          }),
        ),
      ).toEqual(["carried", "changed"]);
      expect(
        keys(
          await loadSnapshotUnits(
            db,
            { snapshotFileId: fileIds.get("second:src/y.ts") ?? "" },
            { include: "reviewable" },
          ),
        ),
      ).toEqual(["current", "waiting"]);
      expect(
        keys(
          await loadSnapshotUnits(db, scope, {
            ids: [unitId("second", "added"), unitId("first", "carried")],
          }),
        ),
      ).toEqual(["added"]);
      expect(
        (
          await loadSnapshotUnits(
            db,
            {
              snapshotIds: [fixture.firstSnapshotId, fixture.secondSnapshotId],
            },
            { columns: { snapshotId: true }, order: "none" },
          )
        ).length,
      ).toBe(11);
      const [byId] = await loadSnapshotUnits(db, {
        unitIds: [unitId("first", "changed")],
      });
      expect(byId).toMatchObject({
        snapshotId: fixture.firstSnapshotId,
        stableKey: "changed",
        semanticHash: "semantic-changed",
      });
    });
  });

  describe("units a client names", () => {
    it("resolves only the units the reviewer's workspaces reach", async () => {
      const named = [unitId("first", "carried"), unitId("second", "added")];
      /** Picks the unit, its revision and its pull request. */
      const select = ({
        unit,
        snapshot,
        pullRequest,
      }: Parameters<Parameters<typeof resolveUnitsForMember>[3]>[0]) => ({
        id: unit.id,
        version: snapshot.version,
        pullRequestId: pullRequest.id,
      });

      // Read from versions, the first revision's row names the version of the
      // same code, which the newest revision still holds under the id of its
      // own row.
      const carried = versioned
        ? { id: unitId("second", "carried"), version: 2 }
        : { id: unitId("first", "carried"), version: 1 };
      expect(
        (await resolveUnitsForMember(db, fixture.userId, named, select)).sort(
          (left, right) =>
            left.version - right.version || left.id.localeCompare(right.id),
        ),
      ).toEqual(
        [
          { ...carried, pullRequestId: fixture.pullRequestId },
          {
            id: unitId("second", "added"),
            version: 2,
            pullRequestId: fixture.pullRequestId,
          },
        ].sort(
          (left, right) =>
            left.version - right.version || left.id.localeCompare(right.id),
        ),
      );
      expect(
        await resolveUnitsForMember(db, fixture.outsiderId, named, select),
      ).toEqual([]);
      expect(
        (
          await resolveUnitsForMember(db, fixture.userId, named, select, {
            currentRevision: true,
          })
        )
          .map(({ id }) => id)
          .sort(),
      ).toEqual(
        (versioned
          ? [carried.id, unitId("second", "added")]
          : [unitId("second", "added")]
        ).sort(),
      );
    });

    it("resolves the repository's provider connection with the unit", async () => {
      const [scope] = await resolveUnitsWithProviderForMember(
        db,
        fixture.userId,
        [unitId("second", "added")],
        ({ unit, connection }) => ({ path: unit.path, connection }),
        { limit: 1 },
      );
      expect(scope?.path).toBe("src/z.ts");
      expect(scope?.connection?.id).toBe(fixture.connectionId);
    });

    it("finds the newest member of each stable key and every earlier one", async () => {
      const latest = await latestMembersByStableKey(
        db,
        new Map([
          [fixture.pullRequestId, new Set(["changed", "carried", "missing"])],
        ]),
      );
      expect(
        latest
          .map(({ stableKey, id, snapshotId, requiresReReview }) => ({
            stableKey,
            id,
            snapshotId,
            requiresReReview,
          }))
          .sort((left, right) => left.stableKey.localeCompare(right.stableKey)),
      ).toEqual([
        {
          stableKey: "carried",
          id: unitId("second", "carried"),
          snapshotId: fixture.secondSnapshotId,
          requiresReReview: false,
        },
        {
          stableKey: "changed",
          id: unitId("second", "changed"),
          snapshotId: fixture.secondSnapshotId,
          requiresReReview: true,
        },
      ]);
      const lineage = await unitsWithStableKeys(db, [
        { pullRequestId: fixture.pullRequestId, stableKeys: ["changed"] },
      ]);
      expect(lineage.map(({ id }) => id).sort()).toEqual(
        [unitId("first", "changed"), unitId("second", "changed")].sort(),
      );
    });
  });

  describe("one reviewer's state on a snapshot", () => {
    const expected = {
      carried: {
        status: "signed_off",
        signOffOrigin: "preserved",
        revisionState: "unchanged",
        changedSinceSignOff: false,
      },
      changed: {
        status: "changed",
        signOffOrigin: "none",
        revisionState: "updated",
        changedSinceSignOff: true,
      },
      current: {
        status: "signed_off",
        signOffOrigin: "current",
        revisionState: "unchanged",
        changedSinceSignOff: false,
      },
      waiting: {
        status: "waiting",
        signOffOrigin: "none",
        revisionState: "unchanged",
        changedSinceSignOff: false,
      },
      added: {
        status: "pending",
        signOffOrigin: "none",
        revisionState: "new",
        changedSinceSignOff: false,
      },
    };

    it("derives the same state from the whole snapshot and from each file", async () => {
      const members = await loadSnapshotMembers(db, fixture.secondSnapshotId, {
        includeFileContexts: false,
      });
      const reviewer = await loadReviewerSnapshotState(
        db,
        fixture.userId,
        secondSnapshot,
        { id: fixture.firstSnapshotId },
      );
      const states = reviewStateForMembers(members, reviewer, secondSnapshot);
      const byKey = Object.fromEntries(
        members.map(({ stableKey }, index) => {
          const { waitingSince, ...state } = states[index] ?? {};
          return [stableKey, state];
        }),
      );
      expect(byKey).toEqual(expected);
      expect(signedOffSinceSnapshot(reviewer, secondSnapshot)).toBe(true);

      const files = await loadFileReviewFacts(
        db,
        fixture.userId,
        secondSnapshot,
        fixture.firstSnapshotId,
      );
      const perFile = Object.fromEntries(
        files.map(({ path, unitFacts }) => [
          path,
          unitFacts.map((facts) => memberReviewState(facts, 2)),
        ]),
      );
      expect(perFile).toEqual({
        "src/x.ts": [expected.carried, expected.changed],
        "src/y.ts": [expected.current, expected.waiting],
        "src/z.ts": [expected.added],
      });

      const units = await loadFileUnitsWithReviewFacts(
        db,
        fixture.userId,
        secondSnapshot,
        fixture.firstSnapshotId,
        "src/x.ts",
        { id: true, stableKey: true },
      );
      expect(
        units.map(({ unit, fileContext, facts }) => ({
          stableKey: unit.stableKey,
          fileContext,
          state: fileContext ? null : memberReviewState(facts, 2),
        })),
      ).toEqual([
        { stableKey: "file:x", fileContext: true, state: null },
        { stableKey: "carried", fileContext: false, state: expected.carried },
        { stableKey: "changed", fileContext: false, state: expected.changed },
      ]);
    });

    it("counts progress and reports a sign-off on this revision", async () => {
      const counts = await snapshotReviewCounts(db, fixture.userId, [
        fixture.firstSnapshotId,
        fixture.secondSnapshotId,
      ]);
      expect(
        [fixture.firstSnapshotId, fixture.secondSnapshotId].map((id) =>
          counts.find(({ snapshotId }) => snapshotId === id),
        ),
      ).toEqual([
        {
          snapshotId: fixture.firstSnapshotId,
          total: 4,
          // A sign-off names code, so the sign-offs on the second revision's
          // unchanged `carried` and `current` count on the first revision
          // too. Read from rows, only the sign-off on its own row does.
          signed: versioned ? 3 : 1,
          carried: 0,
          changed: 0,
          reviewableFiles: 2,
        },
        {
          snapshotId: fixture.secondSnapshotId,
          total: 5,
          signed: 2,
          carried: 1,
          changed: 1,
          reviewableFiles: 3,
        },
      ]);
      expect(
        await hasSignOffSinceSnapshot(db, fixture.userId, secondSnapshot),
      ).toBe(true);
      expect(
        await hasSignOffSinceSnapshot(db, fixture.userId, {
          id: fixture.firstSnapshotId,
          createdAt: firstPublished,
          pullRequestId: fixture.pullRequestId,
          unitStorage,
        }),
      ).toBe(true);
      expect(
        await hasSignOffSinceSnapshot(db, fixture.outsiderId, secondSnapshot),
      ).toBe(false);
    });
  });
});
