import { randomUUID } from "node:crypto";
import {
  and,
  asc,
  desc,
  eq,
  getTableName,
  inArray,
  like,
  sql,
} from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  aiJobs,
  aiReviewFindings,
  aiReviewItems,
  providerConnections,
  pullRequests,
  rateLimits,
  repositories,
  repositoryBranchMonitors,
  reviewComments,
  reviewConceptLayouts,
  reviewConcepts,
  reviewSnapshotDependencyGraphs,
  reviewSnapshots,
  reviewUnitDependencies,
  reviewUnits,
  reviewUnitVersions,
  reviewWaits,
  signOffs,
  snapshotFiles,
  users,
  workspaceMembers,
  workspaces,
} from "@/drizzle/schema";
import { db } from "~/server/db";
import { unitVersionIdOfUnit } from "~/server/review/snapshot-units";
import {
  decodeUnitDependencyGraph,
  snapshotUnitDependencies,
  snapshotUnitOrder,
} from "~/server/review/unit-dependency-graph";
import { drainLease } from "~/server/sync/drain-lease";
import { digestKey } from "~/server/sync/persist-snapshot-analysis";
import {
  backfillUnitStorage,
  forgetUnitStorageBackfillBatchSizes,
  UNIT_STORAGE_GRAPH_SWEEP_MILLISECONDS,
  type UnitStorageBackfillOptions,
  unitStorageBackfillLease,
} from "~/server/sync/unit-storage-backfill";
import { verifyUnitStorage } from "~/server/sync/unit-storage-verification";
import {
  unitVersionDigest,
  unitVersionPayloadOfRow,
} from "~/server/sync/unit-version";

const branch = vi.hoisted(() => ({
  sha: "",
  files: new Map<string, string>(),
  threads: [] as unknown[],
}));

vi.mock("~/server/providers/credentials", () => ({
  providerForConnection: async () => ({
    getBranch: async () => ({
      sha: branch.sha,
      webUrl: "https://github.com/reviewduck/unit-storage/tree/main",
    }),
    listRepositoryFiles: async () => [...branch.files.keys()],
    getFileContent: async (_repository: string, path: string) =>
      branch.files.get(path),
    listInlineCommentThreads: async () => branch.threads,
    publishInlineComment: async () => ({
      externalId: `thread-${randomUUID()}`,
    }),
  }),
}));
vi.mock("~/server/deployment", () => ({ isLocalDeployment: () => true }));

const { syncRepositoryBranch } = await import("./sync");
const { createCallerFactory } = await import("~/server/api/trpc");
const { reviewRouter } = await import("~/server/api/routers/review");
const { beginReviewWaits } = await import("~/server/review/sign-off");
const { publishReviewComment } = await import(
  "~/server/review/publish-comment"
);

const fixture = {
  userId: `unit-storage-${randomUUID()}`,
  workspaceId: randomUUID(),
  connectionId: randomUUID(),
  repositoryId: randomUUID(),
  pullRequestId: randomUUID(),
  monitorId: randomUUID(),
};
const MODULES = 12;

/** Writes one module with a few declarations that depend on its neighbour. */
function moduleSource(index: number, revision = 0) {
  const previous = Math.max(0, index - 1);
  return [
    `import { read${previous} } from "../m${previous}/module";`,
    "",
    `export function read${index}(value: number) {`,
    `  return value + ${revision};`,
    "}",
    "",
    `export class Store${index} {`,
    "  get(key: string) {",
    `    return read${previous}(key.length);`,
    "  }",
    "}",
    "",
  ].join("\n");
}

/** Points the provider at a new head and publishes it as the newest snapshot. */
async function publish(sha: string, revisions = new Map<number, number>()) {
  branch.sha = sha.padEnd(40, "0");
  branch.files = new Map(
    Array.from({ length: MODULES }, (_value, index) => [
      `src/m${index}/module.ts`,
      moduleSource(index, revisions.get(index)),
    ]),
  );
  const result = await syncRepositoryBranch(db, fixture.monitorId);
  return result.snapshotId;
}

/** Calls the review router as the fixture's reviewer. */
function caller() {
  return createCallerFactory(reviewRouter)({
    db,
    auth: { userId: fixture.userId, has: () => true },
    headers: new Headers(),
  });
}

/** Finds a unit of a snapshot by name. */
async function unitNamed(snapshotId: string, name: string) {
  const unit = await db.query.reviewUnits.findFirst({
    where: and(
      eq(reviewUnits.snapshotId, snapshotId),
      eq(reviewUnits.name, name),
    ),
  });
  if (!unit) throw new Error(`expected a unit named ${name}`);
  return unit;
}

/** The fixture's snapshots, newest first. */
async function snapshotsNewestFirst() {
  return db
    .select({ id: reviewSnapshots.id, version: reviewSnapshots.version })
    .from(reviewSnapshots)
    .where(eq(reviewSnapshots.pullRequestId, fixture.pullRequestId))
    .orderBy(desc(reviewSnapshots.version));
}

/** Every version of the fixture's pull request, by id. */
async function versionsOfSubject() {
  const rows = await db
    .select()
    .from(reviewUnitVersions)
    .where(eq(reviewUnitVersions.pullRequestId, fixture.pullRequestId));
  return new Map(rows.map((row) => [row.id, row]));
}

/** Names a version by its payload, which is the same whatever its id. */
function versionName(
  versions: ReadonlyMap<string, typeof reviewUnitVersions.$inferSelect>,
  id: string | null,
) {
  if (id === null) return null;
  const version = versions.get(id);
  return version
    ? `${version.stableKey}@${digestKey(version.payloadDigest)}`
    : `missing ${id}`;
}

/**
 * Describes everything a snapshot stores about its units as versions, with
 * each version named by its payload rather than its id.
 */
async function describeSnapshot(snapshotId: string) {
  const versions = await versionsOfSubject();
  const snapshot = await db.query.reviewSnapshots.findFirst({
    where: eq(reviewSnapshots.id, snapshotId),
  });
  const files = await db
    .select()
    .from(snapshotFiles)
    .where(eq(snapshotFiles.snapshotId, snapshotId))
    .orderBy(asc(snapshotFiles.path));
  const layouts = await db
    .select({
      id: reviewConceptLayouts.id,
      userId: reviewConceptLayouts.userId,
    })
    .from(reviewConceptLayouts)
    .where(eq(reviewConceptLayouts.snapshotId, snapshotId));
  const concepts: Record<string, unknown[]> = {};
  for (const layout of layouts) {
    const rows = await db
      .select({
        stableKey: reviewConcepts.stableKey,
        memberUnitIds: reviewConcepts.memberUnitIds,
      })
      .from(reviewConcepts)
      .where(eq(reviewConcepts.layoutId, layout.id))
      .orderBy(asc(reviewConcepts.reviewOrder));
    concepts[layout.userId ?? "baseline"] = rows.map((concept) => ({
      stableKey: concept.stableKey,
      members:
        concept.memberUnitIds?.map((id) => versionName(versions, id)) ?? null,
    }));
  }
  return {
    unitStorage: snapshot?.unitStorage,
    counts: [
      snapshot?.reviewableUnitCount,
      snapshot?.changedUnitCount,
      snapshot?.reviewableFileCount,
    ],
    files: files.map((file) => ({
      path: file.path,
      units:
        file.unitIds?.map((id, index) => ({
          version: versionName(versions, id),
          reviewOrder: file.unitReviewOrders?.[index],
          depth: file.unitDepths?.[index],
          flags: file.unitFlags?.[index],
        })) ?? null,
    })),
    concepts,
  };
}

/** The fixture's units, for review state lookups. */
function subjectUnits() {
  return db
    .select({ id: reviewUnits.id })
    .from(reviewUnits)
    .innerJoin(reviewSnapshots, eq(reviewSnapshots.id, reviewUnits.snapshotId))
    .where(eq(reviewSnapshots.pullRequestId, fixture.pullRequestId));
}

/** Describes the review state on the fixture's units, versions named by payload. */
async function describeUnitState() {
  const versions = await versionsOfSubject();
  /** Names a version by its payload. */
  const name = (id: string | null) => versionName(versions, id);
  const units = subjectUnits();
  /** Sorts rows by their unit. */
  const byUnit = <Row extends { unitId: string | null }>(rows: Row[]) =>
    rows.sort((left, right) =>
      (left.unitId ?? "").localeCompare(right.unitId ?? ""),
    );
  return {
    signOffs: byUnit(
      await db
        .select({
          unitId: signOffs.unitId,
          version: signOffs.unitVersionId,
          pullRequestId: signOffs.pullRequestId,
          stableKey: signOffs.stableKey,
        })
        .from(signOffs)
        .where(inArray(signOffs.unitId, units)),
    ).map((row) => ({ ...row, version: name(row.version) })),
    waits: byUnit(
      await db
        .select({
          unitId: reviewWaits.unitId,
          pullRequestId: reviewWaits.pullRequestId,
          stableKey: reviewWaits.stableKey,
          contentHash: reviewWaits.contentHash,
        })
        .from(reviewWaits)
        .where(inArray(reviewWaits.unitId, units)),
    ),
    comments: byUnit(
      await db
        .select({
          unitId: reviewComments.unitId,
          version: reviewComments.unitVersionId,
          pullRequestId: reviewComments.pullRequestId,
          path: reviewComments.path,
        })
        .from(reviewComments)
        .where(inArray(reviewComments.unitId, units)),
    ).map((row) => ({ ...row, version: name(row.version) })),
    jobs: byUnit(
      await db
        .select({ unitId: aiJobs.unitId, version: aiJobs.unitVersionId })
        .from(aiJobs)
        .where(inArray(aiJobs.unitId, units)),
    ).map((row) => ({ ...row, version: name(row.version) })),
    findings: byUnit(
      await db
        .select({
          unitId: aiReviewFindings.unitId,
          version: aiReviewFindings.unitVersionId,
        })
        .from(aiReviewFindings)
        .where(inArray(aiReviewFindings.unitId, units)),
    ).map((row) => ({ ...row, version: name(row.version) })),
  };
}

/** Describes every snapshot of the fixture and the review state on its units. */
async function describeSubject() {
  const snapshots = await snapshotsNewestFirst();
  return {
    snapshots: await Promise.all(
      snapshots.map(({ id }) => describeSnapshot(id)),
    ),
    unitState: await describeUnitState(),
  };
}

/**
 * Takes the fixture's snapshots back to unit rows only: no versions, no unit
 * or member arrays, no counts, and review state without subject keys or
 * versions.
 */
async function storeAsRowsOnly() {
  const units = subjectUnits();
  const snapshotIds = (await snapshotsNewestFirst()).map(({ id }) => id);
  await db
    .update(signOffs)
    .set({ unitVersionId: null, pullRequestId: null, stableKey: null })
    .where(inArray(signOffs.unitId, units));
  await db
    .update(reviewWaits)
    .set({ pullRequestId: null, stableKey: null, contentHash: null })
    .where(inArray(reviewWaits.unitId, units));
  await db
    .update(reviewComments)
    .set({ unitVersionId: null, pullRequestId: null, path: null })
    .where(inArray(reviewComments.unitId, units));
  await db
    .update(aiJobs)
    .set({ unitVersionId: null })
    .where(eq(aiJobs.pullRequestId, fixture.pullRequestId));
  await db
    .update(aiReviewFindings)
    .set({ unitVersionId: null })
    .where(inArray(aiReviewFindings.unitId, units));
  await db
    .update(reviewConcepts)
    .set({ memberUnitIds: null })
    .where(
      inArray(
        reviewConcepts.layoutId,
        db
          .select({ id: reviewConceptLayouts.id })
          .from(reviewConceptLayouts)
          .where(inArray(reviewConceptLayouts.snapshotId, snapshotIds)),
      ),
    );
  await db
    .update(snapshotFiles)
    .set({
      unitIds: null,
      unitReviewOrders: null,
      unitDepths: null,
      unitFlags: null,
    })
    .where(inArray(snapshotFiles.snapshotId, snapshotIds));
  await db
    .update(reviewSnapshots)
    .set({
      unitStorage: 1,
      reviewableUnitCount: null,
      changedUnitCount: null,
      reviewableFileCount: null,
    })
    .where(eq(reviewSnapshots.pullRequestId, fixture.pullRequestId));
  await db
    .delete(reviewUnitVersions)
    .where(eq(reviewUnitVersions.pullRequestId, fixture.pullRequestId));
}

/** Backfill options that leave no pauses and convert a few units at a time. */
const quick: UnitStorageBackfillOptions = {
  idleRatio: 0,
  unitsPerSlice: 7,
  pullRequestIds: [fixture.pullRequestId],
};

/** Runs the backfill until it reports nothing left, and returns its sweeps. */
async function backfillToTheEnd(options: UnitStorageBackfillOptions = quick) {
  const sweeps = [];
  for (let run = 0; run < 500; run++) {
    const sweep = await backfillUnitStorage(db, Date.now() + 60_000, options);
    sweeps.push(sweep);
    if (!sweep.more) return sweeps;
  }
  throw new Error("the backfill did not finish");
}

/**
 * The id each version should have: the id of the newest unit row whose
 * payload it is.
 */
async function newestRowIdByDigest() {
  const expected = new Map<string, string>();
  for (const snapshot of await snapshotsNewestFirst()) {
    const { analysisVersion } =
      (await db.query.reviewSnapshots.findFirst({
        where: eq(reviewSnapshots.id, snapshot.id),
      })) ?? {};
    const rows = await db
      .select()
      .from(reviewUnits)
      .where(eq(reviewUnits.snapshotId, snapshot.id));
    for (const row of rows) {
      const key = digestKey(
        unitVersionDigest(unitVersionPayloadOfRow(row, analysisVersion ?? 1)),
      );
      if (!expected.has(key)) expected.set(key, row.id);
    }
  }
  return expected;
}

beforeAll(async () => {
  await db.insert(users).values({ id: fixture.userId });
  await db.insert(workspaces).values({
    id: fixture.workspaceId,
    ownerId: fixture.userId,
    name: "Unit storage integration workspace",
    slug: `unit-storage-${randomUUID()}`,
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
    externalAccountId: `unit-storage-${randomUUID()}`,
    displayName: "Unit storage integration connection",
  });
  await db.insert(repositories).values({
    id: fixture.repositoryId,
    workspaceId: fixture.workspaceId,
    connectionId: fixture.connectionId,
    externalId: `unit-storage-${randomUUID()}`,
    owner: "reviewduck",
    name: "unit-storage",
    defaultBranch: "main",
    webUrl: "https://github.com/reviewduck/unit-storage",
  });
  await db.insert(pullRequests).values({
    id: fixture.pullRequestId,
    repositoryId: fixture.repositoryId,
    externalId: `repository-branch:${fixture.monitorId}`,
    number: 0,
    title: "Unit storage branch",
    authorLogin: "reviewduck",
    sourceBranch: "main",
    targetBranch: "main",
    headSha: "0".repeat(40),
    baseSha: "0".repeat(40),
    webUrl: "https://github.com/reviewduck/unit-storage/tree/main",
  });
  await db.insert(repositoryBranchMonitors).values({
    id: fixture.monitorId,
    workspaceId: fixture.workspaceId,
    repositoryId: fixture.repositoryId,
    pullRequestId: fixture.pullRequestId,
    branch: "main",
    createdBy: fixture.userId,
  });
});

afterAll(async () => {
  await db
    .delete(rateLimits)
    .where(like(rateLimits.key, "unit-storage-backfill%"));
  await db
    .delete(pullRequests)
    .where(eq(pullRequests.id, fixture.pullRequestId));
  await db.delete(users).where(eq(users.id, fixture.userId));
});

describe("unit storage backfill", () => {
  /** What publication stored for every snapshot, before the backfill ran. */
  let published: Awaited<ReturnType<typeof describeSubject>>;
  /** The versions the first complete backfill created, by id. */
  let backfilledIds: string[];
  /** A snapshot whose dependencies were stored as rows only. */
  let rowGraph: { snapshotId: string; graph: Buffer; edges: number };
  const changed = new Map([[3, 1]]);
  const heads: string[] = [];

  it("stores snapshots kept as unit rows exactly as publication stores them", async () => {
    heads.push(await publish("a1"));
    heads.push(await publish("b1"));
    const [, second] = heads as [string, string];
    // Review state written on the second snapshot is carried onto later ones.
    await caller().signOff({
      unitId: (await unitNamed(second, "read5")).id,
      durationSeconds: 1,
    });
    const waited = await unitNamed(second, "read7");
    branch.threads = [
      {
        externalId: "thread-waited",
        path: waited.path,
        line: waited.startLine,
        side: "right",
        status: "open",
        comments: [{ externalId: "comment-1", body: "Why?", authorLogin: "x" }],
      },
    ];
    await beginReviewWaits(db, fixture.userId, [waited.id]);
    heads.push(await publish("c1", changed));
    heads.push(await publish("d1"));
    const [, , third, newest] = heads as [string, string, string, string];
    await publishReviewComment(db, fixture.userId, {
      unitId: (await unitNamed(newest, "read9")).id,
      line: (await unitNamed(newest, "read9")).startLine,
      body: "Looks off by one.",
    });
    const asked = await unitNamed(third, "Store3");
    await db.insert(aiJobs).values({
      workspaceId: fixture.workspaceId,
      pullRequestId: fixture.pullRequestId,
      snapshotId: third,
      unitId: asked.id,
      unitVersionId: unitVersionIdOfUnit(asked.id),
      userId: fixture.userId,
      kind: "explain",
    });
    // A file review's agent reports a finding anchored to the same unit.
    const [review] = await db
      .insert(aiJobs)
      .values({
        workspaceId: fixture.workspaceId,
        pullRequestId: fixture.pullRequestId,
        snapshotId: third,
        userId: fixture.userId,
        kind: "review",
      })
      .returning({ id: aiJobs.id });
    const [agent] = await db
      .insert(aiJobs)
      .values({
        workspaceId: fixture.workspaceId,
        pullRequestId: fixture.pullRequestId,
        snapshotId: third,
        userId: fixture.userId,
        kind: "review_file",
        parentJobId: review?.id,
      })
      .returning({ id: aiJobs.id });
    const [item] = await db
      .insert(aiReviewItems)
      .values({
        parentJobId: review?.id ?? "",
        childJobId: agent?.id,
        workspaceId: fixture.workspaceId,
        path: asked.path,
        changeType: "modified",
        fingerprint: "f".repeat(64),
      })
      .returning({ id: aiReviewItems.id });
    await db.insert(aiReviewFindings).values({
      id: `finding-${randomUUID()}`,
      itemId: item?.id ?? "",
      jobId: agent?.id ?? "",
      workspaceId: fixture.workspaceId,
      path: asked.path,
      severity: "low",
      category: "bug",
      encryptedContent: "sealed",
      unitId: asked.id,
      unitVersionId: unitVersionIdOfUnit(asked.id),
    });
    // A reviewer's own grouping of the newest snapshot.
    const reviewable = (
      await db
        .select({
          id: reviewUnits.id,
          path: reviewUnits.path,
          kind: reviewUnits.kind,
        })
        .from(reviewUnits)
        .where(eq(reviewUnits.snapshotId, newest))
    ).filter(({ kind }) => kind !== "file");
    const byPath = new Map<string, string[]>();
    for (const unit of reviewable) {
      byPath.set(unit.path, [...(byPath.get(unit.path) ?? []), unit.id]);
    }
    await caller().replacePersonalConceptLayout({
      pullRequestId: fixture.pullRequestId,
      snapshotId: newest,
      expectedVersion: 1,
      source: "manual",
      concepts: [...byPath].map(([path, memberUnitIds]) => ({
        title: path,
        memberUnitIds,
      })),
    });

    // The second snapshot's dependencies become rows only.
    const [stored] = await db
      .select()
      .from(reviewSnapshotDependencyGraphs)
      .where(eq(reviewSnapshotDependencyGraphs.snapshotId, second));
    if (!stored) throw new Error("expected a stored graph");
    const order = snapshotUnitOrder(
      await db
        .select({
          id: reviewUnits.id,
          reviewOrder: reviewUnits.reviewOrder,
          stableKey: reviewUnits.stableKey,
        })
        .from(reviewUnits)
        .where(eq(reviewUnits.snapshotId, second)),
    );
    const edges = [
      ...snapshotUnitDependencies(
        order,
        decodeUnitDependencyGraph(stored.graph),
      ).edges(),
    ];
    expect(edges.length).toBeGreaterThan(0);
    await db.insert(reviewUnitDependencies).values(edges);
    await db
      .delete(reviewSnapshotDependencyGraphs)
      .where(eq(reviewSnapshotDependencyGraphs.snapshotId, second));
    rowGraph = {
      snapshotId: second,
      graph: Buffer.from(stored.graph),
      edges: edges.length,
    };

    published = await describeSubject();
    expect(published.snapshots.map(({ unitStorage }) => unitStorage)).toEqual([
      2, 2, 2, 2,
    ]);
    expect(published.unitState.signOffs.length).toBeGreaterThan(1);
    expect(published.unitState.waits.length).toBeGreaterThan(1);
    expect(published.unitState.comments).toHaveLength(1);
    expect(published.unitState.jobs).toHaveLength(1);
    expect(published.unitState.findings).toHaveLength(1);
    expect(Object.keys(published.snapshots[0]?.concepts ?? {})).toContain(
      fixture.userId,
    );

    await storeAsRowsOnly();
    expect((await describeSubject()).snapshots[0]?.unitStorage).toBe(1);
    const sweeps = await backfillToTheEnd();
    expect(sweeps).toHaveLength(1);
    expect(sweeps[0]).toMatchObject({
      snapshots: 4,
      graphs: 1,
      setAside: 0,
      more: false,
    });
    expect(await describeSubject()).toEqual(published);

    const versions = await versionsOfSubject();
    backfilledIds = [...versions.keys()].sort();
    expect(sweeps[0]?.versions).toBe(versions.size);
  });

  it("names each new version after the newest unit row it stands for", async () => {
    const expected = await newestRowIdByDigest();
    const versions = await versionsOfSubject();
    expect(versions.size).toBe(expected.size);
    for (const version of versions.values()) {
      expect(version.id).toBe(expected.get(digestKey(version.payloadDigest)));
    }
    // The newest snapshot's units keep their ids as version ids.
    const [newest] = await snapshotsNewestFirst();
    const rows = await db
      .select({ id: reviewUnits.id })
      .from(reviewUnits)
      .where(eq(reviewUnits.snapshotId, newest?.id ?? ""));
    for (const { id } of rows) expect(versions.has(id)).toBe(true);
  });

  it("stores a dependency graph for a snapshot that only had edge rows", async () => {
    const [graph] = await db
      .select()
      .from(reviewSnapshotDependencyGraphs)
      .where(
        eq(reviewSnapshotDependencyGraphs.snapshotId, rowGraph.snapshotId),
      );
    expect(graph?.edgeCount).toBe(rowGraph.edges);
    expect(Buffer.from(graph?.graph ?? [])).toEqual(rowGraph.graph);
    const [{ count } = { count: 0 }] = await db
      .select({ count: sql<number>`count(*)::int` })
      .from(reviewUnitDependencies)
      .innerJoin(reviewUnits, eq(reviewUnits.id, reviewUnitDependencies.unitId))
      .where(eq(reviewUnits.snapshotId, rowGraph.snapshotId));
    expect(count).toBe(rowGraph.edges);
  });

  it("counts a graph the deadline cuts off only when it had a whole graph sweep", async () => {
    const { snapshotId } = rowGraph;
    await db
      .delete(reviewSnapshotDependencyGraphs)
      .where(eq(reviewSnapshotDependencyGraphs.snapshotId, snapshotId));
    /** The attempts counted for the snapshot's graph. */
    const attempts = async () => {
      const [row] = await db
        .select({ count: rateLimits.count })
        .from(rateLimits)
        .where(
          eq(
            rateLimits.key,
            `unit-storage-backfill:graphs:stalls:${snapshotId}`,
          ),
        );
      return row?.count ?? 0;
    };
    const graphs: UnitStorageBackfillOptions = {
      idleRatio: 0,
      pullRequestIds: [fixture.pullRequestId],
      phases: ["graphs"],
    };
    // A sweep shorter than a graph sweep is cut off after reading the units.
    const short = await backfillUnitStorage(db, Date.now() + 60_000, {
      ...graphs,
      maxSlices: 2,
    });
    expect(short.more).toBe(true);
    expect(await attempts()).toBe(0);
    // A graph sweep counts the attempt before it starts.
    const whole = await backfillUnitStorage(
      db,
      Date.now() + UNIT_STORAGE_GRAPH_SWEEP_MILLISECONDS,
      { ...graphs, maxSlices: 3 },
    );
    expect(whole.more).toBe(true);
    expect(await attempts()).toBe(1);
    // Storing the graph forgets its attempts.
    await backfillToTheEnd(graphs);
    expect(await attempts()).toBe(0);
    const [graph] = await db
      .select()
      .from(reviewSnapshotDependencyGraphs)
      .where(eq(reviewSnapshotDependencyGraphs.snapshotId, snapshotId));
    expect(Buffer.from(graph?.graph ?? [])).toEqual(rowGraph.graph);
  });

  it("finds nothing to correct once every snapshot is stored both ways", async () => {
    const report = await verifyUnitStorage(db, {
      snapshotIds: (await snapshotsNewestFirst()).map(({ id }) => id),
    });
    expect(report).toMatchObject({
      snapshots: 4,
      mismatches: {},
      examples: [],
      complete: true,
    });
    expect(report.units).toBeGreaterThan(4 * MODULES);
  });

  it("resumes an interrupted backfill and ends where an uninterrupted one does", async () => {
    await storeAsRowsOnly();
    await db
      .delete(reviewSnapshotDependencyGraphs)
      .where(
        eq(reviewSnapshotDependencyGraphs.snapshotId, rowGraph.snapshotId),
      );
    // Each sweep stops after ten transactions, between any two steps.
    const sweeps = await backfillToTheEnd({ ...quick, maxSlices: 10 });
    expect(sweeps.length).toBeGreaterThan(10);
    expect(sweeps.slice(0, -1).every(({ more }) => more)).toBe(true);
    expect(await describeSubject()).toEqual(published);
    const versions = await versionsOfSubject();
    expect([...versions.keys()].sort()).toEqual(backfilledIds);
    expect(sweeps.reduce((sum, sweep) => sum + sweep.versions, 0)).toBe(
      versions.size,
    );
    const [graph] = await db
      .select()
      .from(reviewSnapshotDependencyGraphs)
      .where(
        eq(reviewSnapshotDependencyGraphs.snapshotId, rowGraph.snapshotId),
      );
    expect(Buffer.from(graph?.graph ?? [])).toEqual(rowGraph.graph);
  });

  it("gives review state its subject keys in the separate pass", async () => {
    const units = subjectUnits();
    await db
      .update(signOffs)
      .set({ pullRequestId: null, stableKey: null })
      .where(inArray(signOffs.unitId, units));
    await db
      .update(reviewWaits)
      .set({ pullRequestId: null, stableKey: null, contentHash: null })
      .where(inArray(reviewWaits.unitId, units));
    await db
      .update(reviewComments)
      .set({ pullRequestId: null, path: null })
      .where(inArray(reviewComments.unitId, units));
    const [sweep] = await backfillToTheEnd({
      ...quick,
      phases: ["reviewKeys"],
    });
    expect(sweep?.reviewKeys).toBe(
      published.unitState.signOffs.length +
        published.unitState.waits.length +
        published.unitState.comments.length,
    );
    expect(await describeUnitState()).toEqual(published.unitState);
  });

  it("lets the next synchronization reuse the backfilled versions", async () => {
    const [newest] = await snapshotsNewestFirst();
    const before = await versionsOfSubject();
    /** The versions a snapshot lists, by stable key. */
    const listedBy = async (snapshotId: string) => {
      const versions = await versionsOfSubject();
      const files = await db
        .select({ unitIds: snapshotFiles.unitIds })
        .from(snapshotFiles)
        .where(eq(snapshotFiles.snapshotId, snapshotId));
      return new Map(
        files
          .flatMap(({ unitIds }) => unitIds ?? [])
          .map((id) => [versions.get(id)?.stableKey ?? "", id]),
      );
    };
    const previous = await listedBy(newest?.id ?? "");
    const next = await publish("e1");
    const current = await listedBy(next);
    let reused = 0;
    for (const [stableKey, id] of current) {
      if (stableKey.startsWith("src/m3/")) continue;
      expect(id).toBe(previous.get(stableKey));
      expect(before.has(id)).toBe(true);
      reused += 1;
    }
    expect(reused).toBeGreaterThan(current.size / 2);
    const created = [...(await versionsOfSubject()).keys()].filter(
      (id) => !before.has(id),
    );
    expect(created.length).toBeLessThan(current.size / 2);
    const report = await verifyUnitStorage(db, { snapshotIds: [next] });
    expect(report.mismatches).toEqual({});
  });

  it("reports a snapshot whose arrays no longer match its unit rows", async () => {
    const [newest] = await snapshotsNewestFirst();
    const snapshotId = newest?.id ?? "";
    const [file] = await db
      .select()
      .from(snapshotFiles)
      .where(
        and(
          eq(snapshotFiles.snapshotId, snapshotId),
          sql`cardinality(${snapshotFiles.unitIds}) > 2`,
        ),
      )
      .limit(1);
    if (!file?.unitIds) throw new Error("expected a file with units");
    const [firstId, secondId, ...rest] = file.unitIds;
    // The first two units trade places but keep their review orders, and
    // the last one claims the opposite of whether it existed before.
    const flags = [...(file.unitFlags ?? [])];
    flags[flags.length - 1] = (flags.at(-1) ?? 0) ^ 2;
    await db
      .update(snapshotFiles)
      .set({
        unitIds: [secondId, firstId, ...rest] as string[],
        unitFlags: flags,
      })
      .where(eq(snapshotFiles.id, file.id));
    const [concept] = await db
      .select({
        id: reviewConcepts.id,
        memberUnitIds: reviewConcepts.memberUnitIds,
      })
      .from(reviewConcepts)
      .innerJoin(
        reviewConceptLayouts,
        eq(reviewConceptLayouts.id, reviewConcepts.layoutId),
      )
      .where(
        and(
          eq(reviewConceptLayouts.snapshotId, snapshotId),
          sql`cardinality(${reviewConcepts.memberUnitIds}) > 0`,
        ),
      )
      .limit(1);
    await db
      .update(reviewConcepts)
      .set({ memberUnitIds: [] })
      .where(eq(reviewConcepts.id, concept?.id ?? ""));
    try {
      const report = await verifyUnitStorage(db, { snapshotIds: [snapshotId] });
      expect(report.snapshots).toBe(1);
      expect(report.mismatches.reviewOrder).toBeGreaterThanOrEqual(2);
      expect(report.mismatches.conceptMembers).toBe(1);
      expect(report.mismatches.existedBefore).toBe(1);
      expect(
        report.examples.find(({ kind }) => kind === "reviewOrder"),
      ).toMatchObject({ snapshotId });
    } finally {
      await db
        .update(snapshotFiles)
        .set({ unitIds: file.unitIds, unitFlags: file.unitFlags })
        .where(eq(snapshotFiles.id, file.id));
      await db
        .update(reviewConcepts)
        .set({ memberUnitIds: concept?.memberUnitIds ?? null })
        .where(eq(reviewConcepts.id, concept?.id ?? ""));
    }
    expect(
      (await verifyUnitStorage(db, { snapshotIds: [snapshotId] })).mismatches,
    ).toEqual({});
  });

  it("sets aside a snapshot whose units have no file, and moves on", async () => {
    await storeAsRowsOnly();
    const [newest, older] = await snapshotsNewestFirst();
    const template = await unitNamed(older?.id ?? "", "read2");
    const { id: _id, ...unit } = template;
    const [ghost] = await db
      .insert(reviewUnits)
      .values({
        ...unit,
        snapshotFileId: null,
        path: "ghost.ts",
        stableKey: "ghost.ts#ghost",
      })
      .returning({ id: reviewUnits.id });
    try {
      const sweeps = await backfillToTheEnd({ ...quick, phases: ["units"] });
      expect(sweeps.reduce((sum, sweep) => sum + sweep.setAside, 0)).toBe(1);
      const storage = new Map(
        (
          await db
            .select({
              id: reviewSnapshots.id,
              unitStorage: reviewSnapshots.unitStorage,
            })
            .from(reviewSnapshots)
            .where(eq(reviewSnapshots.pullRequestId, fixture.pullRequestId))
        ).map(({ id, unitStorage }) => [id, unitStorage]),
      );
      expect(storage.get(older?.id ?? "")).toBe(1);
      expect(storage.get(newest?.id ?? "")).toBe(2);
      expect([...storage.values()].filter((value) => value === 1)).toHaveLength(
        1,
      );
      // A later sweep does not try it again.
      const [again] = await backfillToTheEnd({ ...quick, phases: ["units"] });
      expect(again).toMatchObject({ snapshots: 0, setAside: 0, more: false });
    } finally {
      await db.delete(reviewUnits).where(eq(reviewUnits.id, ghost?.id ?? ""));
      await db
        .delete(rateLimits)
        .where(like(rateLimits.key, "unit-storage-backfill%"));
    }
    await backfillToTheEnd(quick);
    const report = await verifyUnitStorage(db, {
      snapshotIds: (await snapshotsNewestFirst()).map(({ id }) => id),
    });
    expect(report).toMatchObject({ snapshots: 5, mismatches: {} });
  });

  /** The storage of each of the fixture's snapshots, by id. */
  async function storageById() {
    const rows = await db
      .select({
        id: reviewSnapshots.id,
        unitStorage: reviewSnapshots.unitStorage,
      })
      .from(reviewSnapshots)
      .where(eq(reviewSnapshots.pullRequestId, fixture.pullRequestId));
    return new Map(rows.map(({ id, unitStorage }) => [id, unitStorage]));
  }

  /**
   * Makes every update of a snapshot's files fail, with a statement timeout
   * when `code` is 57014, until the returned function is called.
   */
  async function failFileWrites(snapshotId: string, code: string) {
    const name = `unit_storage_fail_${randomUUID().replaceAll("-", "")}`;
    const fileTable = sql.identifier(getTableName(snapshotFiles));
    await db.execute(
      sql.raw(`
        create function ${name}() returns trigger language plpgsql as $$
        begin
          raise exception 'file writes refused' using errcode = '${code}';
        end $$`),
    );
    await db.execute(sql`
      create trigger ${sql.identifier(name)} before update on ${fileTable}
      for each row when (new."snapshotId" = ${sql.raw(`'${snapshotId}'`)}::uuid)
      execute function ${sql.identifier(name)}()`);
    return async () => {
      await db.execute(
        sql`drop trigger ${sql.identifier(name)} on ${fileTable}`,
      );
      await db.execute(sql`drop function ${sql.identifier(name)}()`);
    };
  }

  /** Forgets what the backfill kept about the fixture between sweeps. */
  async function forgetBackfillState() {
    await db
      .delete(rateLimits)
      .where(like(rateLimits.key, "unit-storage-backfill:%"));
    forgetUnitStorageBackfillBatchSizes();
  }

  it("sets a snapshot that keeps timing out aside after three sweeps", async () => {
    await storeAsRowsOnly();
    const [newest] = await snapshotsNewestFirst();
    const newestId = newest?.id ?? "";
    const restore = await failFileWrites(newestId, "57014");
    try {
      const options = {
        idleRatio: 0,
        pullRequestIds: [fixture.pullRequestId],
        phases: ["units" as const],
      };
      const sweeps = await backfillToTheEnd(options);
      // Two sweeps leave the subject waiting, the third sets the snapshot
      // aside, and the fourth converts the older snapshots.
      expect(sweeps.map(({ setAside }) => setAside)).toEqual([0, 0, 1, 0]);
      expect(sweeps.map(({ snapshots }) => snapshots)).toEqual([0, 0, 0, 4]);
      const storage = await storageById();
      expect(storage.get(newestId)).toBe(1);
      expect([...storage.values()].filter((value) => value === 2)).toHaveLength(
        4,
      );
      // The batch size it learned by timing out outlives the process.
      const [kept] = await db
        .select({ count: rateLimits.count })
        .from(rateLimits)
        .where(eq(rateLimits.key, "unit-storage-backfill:batch:units"));
      expect(kept?.count).toBe(100);
    } finally {
      await restore();
      await forgetBackfillState();
    }
    await backfillToTheEnd(quick);
    expect((await storageById()).get(newestId)).toBe(2);
  });

  it("sets a snapshot that fails aside at once and converts the others", async () => {
    await storeAsRowsOnly();
    const [, , middle] = await snapshotsNewestFirst();
    const middleId = middle?.id ?? "";
    const restore = await failFileWrites(middleId, "P0001");
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const sweeps = await backfillToTheEnd({ ...quick, phases: ["units"] });
      expect(sweeps.reduce((sum, sweep) => sum + sweep.setAside, 0)).toBe(1);
      expect(sweeps.reduce((sum, sweep) => sum + sweep.snapshots, 0)).toBe(4);
      const storage = await storageById();
      expect(storage.get(middleId)).toBe(1);
      expect(error).toHaveBeenCalled();
    } finally {
      error.mockRestore();
      await restore();
      await forgetBackfillState();
    }
    await backfillToTheEnd(quick);
    expect((await storageById()).get(middleId)).toBe(2);
  });

  it("leaves a snapshot that deadlocks for a later sweep and holds the older ones back", async () => {
    await storeAsRowsOnly();
    const [newest] = await snapshotsNewestFirst();
    const newestId = newest?.id ?? "";
    const restore = await failFileWrites(newestId, "40P01");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const sweep = await backfillUnitStorage(db, Date.now() + 60_000, {
        ...quick,
        phases: ["units"],
      });
      expect(sweep).toMatchObject({ snapshots: 0, setAside: 0, more: true });
      // The older snapshots wait, so their versions are not created first.
      expect(new Set((await storageById()).values())).toEqual(new Set([1]));
      const kept = await db
        .select({ key: rateLimits.key, count: rateLimits.count })
        .from(rateLimits)
        .where(
          like(rateLimits.key, `unit-storage-backfill:units:%${newestId}`),
        );
      expect(kept).toEqual([
        { key: `unit-storage-backfill:units:stalls:${newestId}`, count: 1 },
      ]);
    } finally {
      warn.mockRestore();
      await restore();
    }
    const sweeps = await backfillToTheEnd({ ...quick, phases: ["units"] });
    expect(sweeps.reduce((sum, sweep) => sum + sweep.setAside, 0)).toBe(0);
    expect(new Set((await storageById()).values())).toEqual(new Set([2]));
    await forgetBackfillState();
  });

  it("gives way to a reviewer's write that holds review state, without counting a stall", async () => {
    await storeAsRowsOnly();
    const [newest] = await snapshotsNewestFirst();
    const newestId = newest?.id ?? "";
    const signOffIds = (
      await db
        .select({ id: signOffs.id })
        .from(signOffs)
        .where(inArray(signOffs.unitId, subjectUnits()))
    ).map(({ id }) => id);
    expect(signOffIds.length).toBeGreaterThan(0);
    const released = Promise.withResolvers<void>();
    const holding = Promise.withResolvers<void>();
    // The writer locks only sign-off rows, so it holds up nothing but the
    // backfill's linking.
    const writer = db.transaction(async (tx) => {
      await tx
        .select({ id: signOffs.id })
        .from(signOffs)
        .where(inArray(signOffs.id, signOffIds))
        .for("update");
      holding.resolve();
      await released.promise;
    });
    try {
      await holding.promise;
      const sweep = await backfillUnitStorage(db, Date.now() + 60_000, {
        ...quick,
        phases: ["units"],
      });
      expect(sweep).toMatchObject({ snapshots: 0, setAside: 0, more: true });
      expect(new Set((await storageById()).values())).toEqual(new Set([1]));
      const kept = await db
        .select({ key: rateLimits.key })
        .from(rateLimits)
        .where(
          inArray(rateLimits.key, [
            `unit-storage-backfill:units:stalls:${newestId}`,
            `unit-storage-backfill:units:set-aside:${newestId}`,
          ]),
        );
      expect(kept).toEqual([]);
    } finally {
      released.resolve();
      await writer;
    }
    const sweeps = await backfillToTheEnd({ ...quick, phases: ["units"] });
    expect(sweeps.reduce((sum, sweep) => sum + sweep.setAside, 0)).toBe(0);
    expect(new Set((await storageById()).values())).toEqual(new Set([2]));
    await forgetBackfillState();
  });

  it("points review state written during a conversion at its version", async () => {
    await storeAsRowsOnly();
    const [newest, older] = await snapshotsNewestFirst();
    const asked = await unitNamed(newest?.id ?? "", "Store4");
    const [comment] = await db
      .select({ id: reviewComments.id, unitId: reviewComments.unitId })
      .from(reviewComments)
      .where(inArray(reviewComments.unitId, subjectUnits()))
      .limit(1);
    const commentSnapshot = (
      await db.query.reviewUnits.findFirst({
        where: eq(reviewUnits.id, comment?.unitId ?? ""),
      })
    )?.snapshotId;
    let jobId: string | undefined;
    const written = new Set<string>();
    await backfillToTheEnd({
      ...quick,
      phases: ["units"],
      // Once the snapshot's files list their versions, and before it is
      // marked converted, a writer that read the files earlier commits rows
      // without a version.
      observe: async ({ step, snapshotId }) => {
        if (step !== "concepts" || !snapshotId || written.has(snapshotId)) {
          return;
        }
        written.add(snapshotId);
        if (snapshotId === newest?.id) {
          const [job] = await db
            .insert(aiJobs)
            .values({
              workspaceId: fixture.workspaceId,
              pullRequestId: fixture.pullRequestId,
              snapshotId,
              unitId: asked.id,
              userId: fixture.userId,
              kind: "explain",
            })
            .returning({ id: aiJobs.id });
          jobId = job?.id;
        }
        if (snapshotId === commentSnapshot) {
          await db
            .update(reviewComments)
            .set({ unitVersionId: null })
            .where(eq(reviewComments.id, comment?.id ?? ""));
        }
      },
    });
    expect(written.has(newest?.id ?? "")).toBe(true);
    expect(older).toBeDefined();
    const job = await db.query.aiJobs.findFirst({
      where: eq(aiJobs.id, jobId ?? ""),
    });
    const [resolved] = await db
      .execute<{ id: string | null }>(
        sql`select ${unitVersionIdOfUnit(asked.id)} as id`,
      )
      .then(({ rows }) => rows);
    expect(job?.unitVersionId).toBe(resolved?.id);
    expect(job?.unitVersionId).not.toBeNull();
    const repaired = await db.query.reviewComments.findFirst({
      where: eq(reviewComments.id, comment?.id ?? ""),
    });
    expect(repaired?.unitVersionId).not.toBeNull();
    await db.delete(aiJobs).where(eq(aiJobs.id, jobId ?? ""));
    expect(
      (
        await verifyUnitStorage(db, {
          snapshotIds: (await snapshotsNewestFirst()).map(({ id }) => id),
        })
      ).mismatches,
    ).toEqual({});
  });

  it("fills concepts a stored snapshot still lacks the member arrays of", async () => {
    const [newest] = await snapshotsNewestFirst();
    const before = await describeSnapshot(newest?.id ?? "");
    await db
      .update(reviewConcepts)
      .set({ memberUnitIds: null })
      .where(
        inArray(
          reviewConcepts.layoutId,
          db
            .select({ id: reviewConceptLayouts.id })
            .from(reviewConceptLayouts)
            .where(eq(reviewConceptLayouts.snapshotId, newest?.id ?? "")),
        ),
      );
    // Sweeps of the other parts leave stored snapshots alone.
    await backfillToTheEnd(quick);
    expect(await describeSnapshot(newest?.id ?? "")).not.toEqual(before);
    // The check of stored snapshots goes on from where the last one stopped,
    // here just past the snapshot, so it is only filled in once the check
    // starts from the first snapshot again.
    /** The key keeping where the check of stored snapshots stopped. */
    const cursor = () =>
      db
        .select({ key: rateLimits.key })
        .from(rateLimits)
        .where(like(rateLimits.key, "unit-storage-backfill:concepts:after:%"));
    await db.insert(rateLimits).values({
      key: `unit-storage-backfill:concepts:after:${newest?.id}`,
      count: 0,
      expiresAt: new Date(Date.now() + 60_000),
    });
    // Only a check of every subject keeps its place.
    const concepts = { idleRatio: 0, phases: ["concepts" as const] };
    expect(
      await backfillUnitStorage(db, Date.now() + 60_000, concepts),
    ).toEqual(expect.objectContaining({ more: false }));
    expect(await describeSnapshot(newest?.id ?? "")).not.toEqual(before);
    expect(await cursor()).toEqual([]);
    await backfillUnitStorage(db, Date.now() + 60_000, concepts);
    expect(await describeSnapshot(newest?.id ?? "")).toEqual(before);
    expect(await cursor()).toEqual([]);
    // A check of named subjects leaves that place alone.
    const place = `unit-storage-backfill:concepts:after:${newest?.id}`;
    await db.insert(rateLimits).values({
      key: place,
      count: 0,
      expiresAt: new Date(Date.now() + 60_000),
    });
    await backfillUnitStorage(db, Date.now() + 60_000, {
      ...quick,
      phases: ["concepts"],
    });
    expect(await cursor()).toEqual([{ key: place }]);
    await forgetBackfillState();
  });

  it("compares every file with the same previous snapshot when the one it compared with is retired", async () => {
    await storeAsRowsOnly();
    const [newest, previous, before] = await snapshotsNewestFirst();
    if (!newest || !previous || !before) throw new Error("expected snapshots");
    // A unit the two newest snapshots have and the one before them lacks.
    const template = await unitNamed(newest.id, "read0");
    const extra = [];
    for (const snapshotId of [newest.id, previous.id]) {
      const {
        id: _id,
        createdAt: _createdAt,
        ...unit
      } = snapshotId === newest.id
        ? template
        : await unitNamed(previous.id, "read0");
      const [row] = await db
        .insert(reviewUnits)
        .values({
          ...unit,
          stableKey: `${unit.stableKey}#extra`,
          name: "extra",
          reviewOrder: unit.reviewOrder,
        })
        .returning({ id: reviewUnits.id });
      extra.push(row?.id ?? "");
    }
    const steps: string[] = [];
    let retired = false;
    try {
      await backfillToTheEnd({
        ...quick,
        phases: ["units"],
        observe: async ({ step, snapshotId }) => {
          if (snapshotId === newest.id) steps.push(step);
          if (
            step === "writeVersions" &&
            snapshotId === newest.id &&
            !retired
          ) {
            retired = true;
            await db
              .update(reviewSnapshots)
              .set({ version: -previous.version })
              .where(eq(reviewSnapshots.id, previous.id));
          }
        },
      });
      expect(steps).toContain("compare");
      const files = await db
        .select()
        .from(snapshotFiles)
        .where(eq(snapshotFiles.snapshotId, newest.id));
      const versions = await versionsOfSubject();
      const earlier = new Set(
        (
          await db
            .select({ stableKey: reviewUnits.stableKey })
            .from(reviewUnits)
            .where(eq(reviewUnits.snapshotId, before.id))
        ).map(({ stableKey }) => stableKey),
      );
      let checked = 0;
      for (const file of files) {
        file.unitIds?.forEach((id, index) => {
          const stableKey = versions.get(id)?.stableKey ?? "";
          const flag = file.unitFlags?.[index] ?? 0;
          expect([stableKey, (flag & 2) !== 0]).toEqual([
            stableKey,
            earlier.has(stableKey),
          ]);
          checked += 1;
        });
      }
      expect(checked).toBeGreaterThan(MODULES);
    } finally {
      await db
        .update(reviewSnapshots)
        .set({ version: previous.version })
        .where(eq(reviewSnapshots.id, previous.id));
      await db.delete(reviewUnits).where(inArray(reviewUnits.id, extra));
      await storeAsRowsOnly();
      await forgetBackfillState();
    }
    await backfillToTheEnd(quick);
    expect(
      (
        await verifyUnitStorage(db, {
          snapshotIds: (await snapshotsNewestFirst()).map(({ id }) => id),
        })
      ).mismatches,
    ).toEqual({});
  });

  it("lets a drain of a newer format take the lease from an older one", async () => {
    const key = `unit-storage-lease-${randomUUID()}`;
    const older = drainLease(key, { format: 1 });
    const newer = drainLease(key, { format: 2 });
    try {
      const first = await older.claim(db);
      expect(first).toBeDefined();
      expect(await older.claim(db)).toBeUndefined();
      const second = await newer.claim(db);
      expect(second).toBeDefined();
      expect(await older.renew(db, first ?? 0)).toBe(false);
      expect(await older.claim(db)).toBeUndefined();
      expect(await newer.renew(db, second ?? 0)).toBe(true);
    } finally {
      await db.delete(rateLimits).where(eq(rateLimits.key, key));
    }
  });

  it("commits nothing more once its lease has been taken", async () => {
    const { key } = unitStorageBackfillLease;
    await db.delete(rateLimits).where(eq(rateLimits.key, key));
    await storeAsRowsOnly();
    const generation = await unitStorageBackfillLease.claim(db);
    if (generation === undefined) throw new Error("expected the lease");
    try {
      const before = await storageById();
      const versions = (await versionsOfSubject()).size;
      // A newer backfill takes the lease.
      await db
        .update(rateLimits)
        .set({ count: generation + 1 })
        .where(eq(rateLimits.key, key));
      const sweep = await backfillUnitStorage(db, Date.now() + 60_000, {
        ...quick,
        leaseGeneration: generation,
      });
      expect(sweep).toMatchObject({ snapshots: 0, versions: 0, more: true });
      expect(await storageById()).toEqual(before);
      expect((await versionsOfSubject()).size).toBe(versions);

      await db
        .update(rateLimits)
        .set({ count: generation })
        .where(eq(rateLimits.key, key));
      const sweeps = await backfillToTheEnd({
        ...quick,
        leaseGeneration: generation,
      });
      expect(
        sweeps.reduce((sum, { snapshots }) => sum + snapshots, 0),
      ).toBeGreaterThan(0);
    } finally {
      await db.delete(rateLimits).where(eq(rateLimits.key, key));
    }
  });
});
