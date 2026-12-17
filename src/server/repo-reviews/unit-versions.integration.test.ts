import { randomBytes, randomUUID } from "node:crypto";
import { and, asc, desc, eq, inArray, isNull, like, sql } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  aiJobs,
  managedAiModels,
  providerConnections,
  pullRequests,
  rateLimits,
  repositories,
  repositoryBranchMonitors,
  reviewComments,
  reviewConceptLayouts,
  reviewConceptMembers,
  reviewConcepts,
  reviewSnapshots,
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
import { snapshotReviewCounts } from "~/server/review/snapshot-units";
import { UNIT_FLAGS } from "~/server/sync/persist-snapshot-analysis";
import { snapshotPublicationLockKey } from "~/server/sync/publication-lock";
import { pruneUnlistedUnitVersions } from "~/server/sync/retention";
import {
  deleteReviewSnapshot,
  type SnapshotDeletionStep,
} from "~/server/sync/snapshot-deletion";
import { UNIT_VERSION_PAYLOAD_COLUMNS } from "~/server/sync/unit-version";
import { materializeUnitRows, snapshotUnitRowCount } from "~/test/unit-storage";

const modelId = `unit-versions-${randomUUID()}`;

const branch = vi.hoisted(() => ({
  sha: "",
  files: new Map<string, string>(),
  threads: [] as unknown[],
}));

vi.mock("~/server/providers/credentials", () => ({
  providerForConnection: async () => ({
    getBranch: async () => ({
      sha: branch.sha,
      webUrl: "https://github.com/reviewduck/unit-versions/tree/main",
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

// Managed AI runs on the hosted deployment, with a model from its catalog;
// everything else here runs as the local deployment, which stores sources in
// the database.
const deployment = vi.hoisted(() => ({ local: true }));
vi.mock("~/server/deployment", () => ({
  isLocalDeployment: () => deployment.local,
}));
vi.mock("~/server/ai/plan", () => ({
  managedAiMonthlyTokenLimit: () => 1_000_000,
  managedAiMonthWindow: (now: Date) => ({
    startsAt: new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)),
    resetsAt: new Date(
      Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1),
    ),
  }),
  managedSaasModel: () => modelId,
}));

const { syncRepositoryBranch } = await import("./sync");
const { createCallerFactory } = await import("~/server/api/trpc");
const { reviewRouter } = await import("~/server/api/routers/review");
const { beginReviewWaits } = await import("~/server/review/sign-off");
const { publishReviewComment } = await import(
  "~/server/review/publish-comment"
);
const { createAiJob } = await import("~/server/ai/service");

const fixture = {
  userId: `unit-versions-${randomUUID()}`,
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

/**
 * Points the provider at a new head and publishes it as the newest snapshot,
 * which is stored as versions alone. A new snapshot is then given its unit
 * rows, so its versions can be compared with them and review state written
 * against both.
 */
async function publish(sha: string, revisions = new Map<number, number>()) {
  branch.sha = sha.padEnd(40, "0");
  branch.files = new Map(
    Array.from({ length: MODULES }, (_value, index) => [
      `src/m${index}/module.ts`,
      moduleSource(index, revisions.get(index)),
    ]),
  );
  const result = await syncRepositoryBranch(db, fixture.monitorId);
  const published = await db.query.reviewSnapshots.findFirst({
    where: eq(reviewSnapshots.id, result.snapshotId),
  });
  if (published?.unitStorage !== 2) {
    expect(published?.unitStorage).toBe(3);
    expect(await snapshotUnitRowCount(result.snapshotId)).toBe(0);
    await materializeUnitRows([result.snapshotId]);
  }
  const snapshot = await db.query.reviewSnapshots.findFirst({
    where: eq(reviewSnapshots.id, result.snapshotId),
  });
  if (!snapshot) throw new Error("expected a published snapshot");
  return snapshot;
}

/** The version columns a unit row also has, with the same values. */
const SHARED_COLUMNS = UNIT_VERSION_PAYLOAD_COLUMNS.filter(
  (column) => column !== "analysisVersion",
);

/** Picks the version payload columns a unit row also has. */
function sharedPayload(row: Record<string, unknown>) {
  return Object.fromEntries(
    SHARED_COLUMNS.map((column) => [column, row[column] ?? null]),
  );
}

/** Reads the versions with these ids, by id. */
async function versionsById(ids: readonly string[]) {
  const rows =
    ids.length === 0
      ? []
      : await db
          .select()
          .from(reviewUnitVersions)
          .where(inArray(reviewUnitVersions.id, [...ids]));
  return new Map(rows.map((row) => [row.id, row]));
}

/** Reads a snapshot's version ids, in file order and then array order. */
async function listedVersionIds(snapshotId: string) {
  const files = await db
    .select({ unitIds: snapshotFiles.unitIds })
    .from(snapshotFiles)
    .where(eq(snapshotFiles.snapshotId, snapshotId))
    .orderBy(asc(snapshotFiles.path));
  return files.flatMap(({ unitIds }) => unitIds ?? []);
}

/** Maps each stable key of a snapshot to the version its files list for it. */
async function versionIdByKey(snapshotId: string) {
  const ids = await listedVersionIds(snapshotId);
  const versions = await versionsById(ids);
  return new Map(
    ids.map((id) => [versions.get(id)?.stableKey ?? "", id] as const),
  );
}

/** Reads every version id of the fixture's pull request. */
async function allVersionIds() {
  const rows = await db
    .select({ id: reviewUnitVersions.id })
    .from(reviewUnitVersions)
    .where(eq(reviewUnitVersions.pullRequestId, fixture.pullRequestId));
  return new Set(rows.map(({ id }) => id));
}

/**
 * Checks that a snapshot's versions, arrays, counts and concept members say
 * what its unit rows say: the same units per file in the same order, with the
 * same payloads, review orders, depths and flags.
 */
async function expectVersionsMatchRows(
  snapshotId: string,
  previousSnapshotId?: string,
) {
  const snapshot = await db.query.reviewSnapshots.findFirst({
    where: eq(reviewSnapshots.id, snapshotId),
  });
  expect(snapshot?.unitStorage).toBe(2);
  const units = await db
    .select()
    .from(reviewUnits)
    .where(eq(reviewUnits.snapshotId, snapshotId));
  const previousKeys = new Set(
    previousSnapshotId
      ? (
          await db
            .select({ stableKey: reviewUnits.stableKey })
            .from(reviewUnits)
            .where(eq(reviewUnits.snapshotId, previousSnapshotId))
        ).map(({ stableKey }) => stableKey)
      : [],
  );
  const files = await db
    .select()
    .from(snapshotFiles)
    .where(eq(snapshotFiles.snapshotId, snapshotId));
  const ids = files.flatMap(({ unitIds }) => unitIds ?? []);
  expect(new Set(ids).size).toBe(ids.length);
  const versions = await versionsById(ids);
  expect(versions.size).toBe(ids.length);
  for (const version of versions.values()) {
    expect(version.pullRequestId).toBe(fixture.pullRequestId);
    expect(version.analysisVersion).toBe(snapshot?.analysisVersion);
  }
  for (const file of files) {
    const expected = units
      .filter((unit) => unit.path === file.path)
      .sort((left, right) => left.reviewOrder - right.reviewOrder)
      .map((unit) => ({
        payload: sharedPayload(unit),
        reviewOrder: unit.reviewOrder,
        depth: unit.depth,
        flags:
          (unit.requiresReReview ? UNIT_FLAGS.requiresReReview : 0) |
          (previousKeys.has(unit.stableKey) ? UNIT_FLAGS.existedBefore : 0) |
          (unit.kind === "file" ? UNIT_FLAGS.fileContext : 0),
      }));
    const actual = (file.unitIds ?? []).map((id, index) => ({
      payload: sharedPayload(versions.get(id) ?? {}),
      reviewOrder: file.unitReviewOrders?.[index],
      depth: file.unitDepths?.[index],
      flags: file.unitFlags?.[index],
    }));
    expect(actual).toEqual(expected);
  }
  const [counts] = await snapshotReviewCounts(db, fixture.userId, [snapshotId]);
  expect({
    reviewableUnitCount: snapshot?.reviewableUnitCount,
    changedUnitCount: snapshot?.changedUnitCount,
    reviewableFileCount: snapshot?.reviewableFileCount,
  }).toEqual({
    reviewableUnitCount: counts?.total,
    changedUnitCount: counts?.changed,
    reviewableFileCount: counts?.reviewableFiles,
  });
  const keyByUnitId = new Map(units.map((unit) => [unit.id, unit.stableKey]));
  const concepts = await db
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
        isNull(reviewConceptLayouts.userId),
      ),
    );
  expect(concepts.length).toBeGreaterThan(0);
  for (const concept of concepts) {
    const members = await db
      .select({ unitId: reviewConceptMembers.unitId })
      .from(reviewConceptMembers)
      .where(eq(reviewConceptMembers.conceptId, concept.id))
      .orderBy(asc(reviewConceptMembers.memberOrder));
    expect(
      (concept.memberUnitIds ?? []).map((id) => versions.get(id)?.stableKey),
    ).toEqual(members.map(({ unitId }) => keyByUnitId.get(unitId)));
  }
}

/** Calls the review router as the fixture's reviewer. */
function caller() {
  return createCallerFactory(reviewRouter)({
    db,
    auth: { userId: fixture.userId, has: () => true },
    headers: new Headers(),
  });
}

/** Finds a reviewable unit of a snapshot by name. */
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

beforeAll(async () => {
  await db.insert(managedAiModels).values({
    modelId,
    name: "Unit versions integration model",
    contextLength: 128_000,
    promptNanoUsdPerToken: 1,
    completionNanoUsdPerToken: 1,
    supportsTools: true,
    synchronizedAt: new Date(),
  });
  await db.insert(users).values({ id: fixture.userId });
  await db.insert(workspaces).values({
    id: fixture.workspaceId,
    ownerId: fixture.userId,
    name: "Unit versions integration workspace",
    slug: `unit-versions-${randomUUID()}`,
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
    externalAccountId: `unit-versions-${randomUUID()}`,
    displayName: "Unit versions integration connection",
  });
  await db.insert(repositories).values({
    id: fixture.repositoryId,
    workspaceId: fixture.workspaceId,
    connectionId: fixture.connectionId,
    externalId: `unit-versions-${randomUUID()}`,
    owner: "reviewduck",
    name: "unit-versions",
    defaultBranch: "main",
    webUrl: "https://github.com/reviewduck/unit-versions",
  });
  await db.insert(pullRequests).values({
    id: fixture.pullRequestId,
    repositoryId: fixture.repositoryId,
    externalId: `repository-branch:${fixture.monitorId}`,
    number: 0,
    title: "Unit versions branch",
    authorLogin: "reviewduck",
    sourceBranch: "main",
    targetBranch: "main",
    headSha: "0".repeat(40),
    baseSha: "0".repeat(40),
    webUrl: "https://github.com/reviewduck/unit-versions/tree/main",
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
    .delete(pullRequests)
    .where(eq(pullRequests.id, fixture.pullRequestId));
  await db.delete(users).where(eq(users.id, fixture.userId));
  await db.delete(managedAiModels).where(eq(managedAiModels.modelId, modelId));
});

describe("review unit versions", () => {
  // Each head is published once and read by the tests after it. A branch
  // compares each file with the previous snapshot, so a's files are added and
  // b's are unchanged. A module changes at c, changes back at d and changes
  // again at e, which makes e compare the same two revisions c did.
  const heads = {} as Record<"a" | "b" | "c" | "d" | "e", { id: string }>;
  const changed = new Map([[3, 1]]);

  it("writes each unit of a snapshot as a version its files list", async () => {
    heads.a = await publish("a1");
    await expectVersionsMatchRows(heads.a.id);
    const listed = await listedVersionIds(heads.a.id);
    expect(await allVersionIds()).toEqual(new Set(listed));
    heads.b = await publish("b1");
    await expectVersionsMatchRows(heads.b.id, heads.a.id);
  });

  it("reuses the versions of unchanged units and inserts only the changed ones", async () => {
    const before = await allVersionIds();
    const previousByKey = await versionIdByKey(heads.b.id);
    heads.c = await publish("c1", changed);
    await expectVersionsMatchRows(heads.c.id, heads.b.id);

    const previousRows = new Map(
      (
        await db
          .select()
          .from(reviewUnits)
          .where(eq(reviewUnits.snapshotId, heads.b.id))
      ).map((unit) => [unit.stableKey, unit]),
    );
    const rows = await db
      .select()
      .from(reviewUnits)
      .where(eq(reviewUnits.snapshotId, heads.c.id));
    const currentByKey = await versionIdByKey(heads.c.id);
    let changedUnits = 0;
    for (const unit of rows) {
      const previous = previousRows.get(unit.stableKey);
      const same =
        previous !== undefined &&
        JSON.stringify(sharedPayload(previous)) ===
          JSON.stringify(sharedPayload(unit));
      if (same) {
        expect(currentByKey.get(unit.stableKey)).toBe(
          previousByKey.get(unit.stableKey),
        );
      } else {
        changedUnits += 1;
        expect(before.has(currentByKey.get(unit.stableKey) ?? "")).toBe(false);
      }
    }
    expect(changedUnits).toBeGreaterThan(0);
    expect(changedUnits).toBeLessThan(rows.length / 2);
    const after = await allVersionIds();
    expect(after.size).toBe(before.size + changedUnits);
  });

  it("names an older version again when the code returns to it", async () => {
    heads.d = await publish("d1");
    await expectVersionsMatchRows(heads.d.id, heads.c.id);
    const before = await allVersionIds();
    heads.e = await publish("e1", changed);
    await expectVersionsMatchRows(heads.e.id, heads.d.id);

    // e compares the changed module with d exactly as c compared it with b,
    // so it lists the versions c created, which d does not list.
    const atC = await versionIdByKey(heads.c.id);
    const atD = new Set(await listedVersionIds(heads.d.id));
    const atE = await versionIdByKey(heads.e.id);
    const returned = [...atC].filter(
      ([key, id]) => key.startsWith("src/m3/") && !atD.has(id),
    );
    expect(returned.length).toBeGreaterThan(0);
    for (const [key, id] of returned) expect(atE.get(key)).toBe(id);
    const created = [...(await allVersionIds())].filter(
      (id) => !before.has(id),
    );
    expect(created.sort()).toEqual(
      [...atE.values()].filter((id) => !before.has(id)).sort(),
    );
  });

  it("deletes the versions only a deleted snapshot listed", async () => {
    /** Runs each deletion step in a transaction of its own. */
    const step: SnapshotDeletionStep = (work) => db.transaction(work);
    let deletedVersions = 0;
    for (const deleted of [heads.a, heads.d]) {
      const before = await allVersionIds();
      const own = new Set(await listedVersionIds(deleted.id));
      const remaining = await db
        .select({ id: reviewSnapshots.id })
        .from(reviewSnapshots)
        .where(eq(reviewSnapshots.pullRequestId, fixture.pullRequestId));
      const stillListed = new Set<string>();
      for (const { id } of remaining) {
        if (id === deleted.id) continue;
        for (const versionId of await listedVersionIds(id)) {
          stillListed.add(versionId);
        }
      }
      const unlisted = [...own].filter((id) => !stillListed.has(id));
      expect(await deleteReviewSnapshot(step, deleted.id)).toBe(true);
      const after = await allVersionIds();
      expect([...before].filter((id) => !after.has(id)).sort()).toEqual(
        unlisted.sort(),
      );
      deletedVersions += unlisted.length;
    }
    expect(deletedVersions).toBeGreaterThan(0);
    expect((await allVersionIds()).size).toBeGreaterThan(0);
  });

  it("sweeps versions no snapshot lists once they are a day old", async () => {
    const [template] = await db
      .select()
      .from(reviewUnitVersions)
      .where(eq(reviewUnitVersions.pullRequestId, fixture.pullRequestId))
      .limit(1);
    if (!template) throw new Error("expected a version");
    const { id: _id, createdAt: _createdAt, ...payload } = template;
    /** Builds a version no snapshot lists, created `age` milliseconds ago. */
    const orphan = (age: number) => ({
      ...payload,
      payloadDigest: Buffer.from(randomUUID().replaceAll("-", ""), "hex"),
      createdAt: new Date(Date.now() - age),
    });
    const [old, fresh] = await db
      .insert(reviewUnitVersions)
      .values([orphan(2 * 86_400_000), orphan(0)])
      .returning({ id: reviewUnitVersions.id });
    // Listed versions are kept however old they are.
    await db
      .update(reviewUnitVersions)
      .set({ createdAt: sql`now() - interval '3 days'` })
      .where(
        and(
          eq(reviewUnitVersions.pullRequestId, fixture.pullRequestId),
          inArray(reviewUnitVersions.id, await listedVersionIds(heads.e.id)),
        ),
      );
    const listed = new Set([
      ...(await listedVersionIds(heads.b.id)),
      ...(await listedVersionIds(heads.c.id)),
      ...(await listedVersionIds(heads.e.id)),
    ]);

    const sweep = await pruneUnlistedUnitVersions(db);

    expect(sweep.deleted).toBeGreaterThanOrEqual(1);
    const after = await allVersionIds();
    expect(after.has(old?.id ?? "")).toBe(false);
    expect(after.has(fresh?.id ?? "")).toBe(true);
    for (const id of listed) expect(after.has(id)).toBe(true);
    await db
      .delete(reviewUnitVersions)
      .where(eq(reviewUnitVersions.id, fresh?.id ?? ""));
  });

  it("goes on where the last sweep of a pull request's versions stopped", async () => {
    const [template] = await db
      .select()
      .from(reviewUnitVersions)
      .where(eq(reviewUnitVersions.pullRequestId, fixture.pullRequestId))
      .limit(1);
    if (!template) throw new Error("expected a version");
    const { id: _id, createdAt: _createdAt, ...payload } = template;
    /** Inserts a version no snapshot lists, whose digest starts with `lead`. */
    const orphan = async (lead: number) => {
      const [row] = await db
        .insert(reviewUnitVersions)
        .values({
          ...payload,
          payloadDigest: Buffer.concat([
            Buffer.alloc(4, lead),
            randomBytes(12),
          ]),
        })
        .returning({ id: reviewUnitVersions.id });
      if (!row) throw new Error("expected an inserted version");
      return row.id;
    };
    const listed = new Set<string>();
    for (const { id } of await db
      .select({ id: reviewSnapshots.id })
      .from(reviewSnapshots)
      .where(eq(reviewSnapshots.pullRequestId, fixture.pullRequestId))) {
      for (const versionId of await listedVersionIds(id)) listed.add(versionId);
    }
    const first = await orphan(0x00);
    const last = await orphan(0xff);
    const total = (await allVersionIds()).size;
    const batchSize = Math.ceil(total / 4);
    /** Runs one statement of the sweep on the fixture's pull request. */
    const sweepOnce = () =>
      pruneUnlistedUnitVersions(db, Date.now() + 60_000, {
        createdBefore: new Date(Date.now() + 60_000),
        pullRequestIds: [fixture.pullRequestId],
        batchSize,
        statementsPerPullRequest: 1,
      });
    /** The keys keeping where the sweep of the pull request stopped. */
    const cursors = () =>
      db
        .select({ key: rateLimits.key })
        .from(rateLimits)
        .where(
          like(rateLimits.key, `unit-version-sweep:${fixture.pullRequestId}:%`),
        );

    expect((await sweepOnce()).more).toBe(true);
    expect((await allVersionIds()).has(first)).toBe(false);
    expect(await cursors()).toHaveLength(1);
    // Each run goes on from where the last one stopped, so the last digest
    // is reached in as many runs as the batches it takes.
    let runs = 1;
    while ((await allVersionIds()).has(last) && runs < 6) {
      await sweepOnce();
      runs += 1;
    }
    expect((await allVersionIds()).has(last)).toBe(false);

    // A walk that began part way goes on, in the same run, from the first
    // digest up to where it began once it reaches the last digest.
    await db
      .delete(rateLimits)
      .where(
        like(rateLimits.key, `unit-version-sweep:${fixture.pullRequestId}:%`),
      );
    await db.insert(rateLimits).values({
      key: `unit-version-sweep:${fixture.pullRequestId}:${Buffer.concat([
        Buffer.from([0xf0]),
        Buffer.alloc(15),
      ]).toString("hex")}`,
      count: 0,
      expiresAt: new Date(Date.now() + 86_400_000),
    });
    const tail = await orphan(0xf8);
    const again = await orphan(0x00);
    const wrapped = await pruneUnlistedUnitVersions(db, Date.now() + 60_000, {
      createdBefore: new Date(Date.now() + 60_000),
      pullRequestIds: [fixture.pullRequestId],
      batchSize: total + 2,
      statementsPerPullRequest: 2,
    });
    expect(wrapped.deleted).toBeGreaterThanOrEqual(2);
    const after = await allVersionIds();
    expect(after.has(tail)).toBe(false);
    expect(after.has(again)).toBe(false);
    for (const id of listed) expect(after.has(id)).toBe(true);
    await db
      .delete(rateLimits)
      .where(
        like(rateLimits.key, `unit-version-sweep:${fixture.pullRequestId}:%`),
      );
  });

  it("finds unlisted versions while the pull request publishes and deletes them once it is done", async () => {
    const [template] = await db
      .select()
      .from(reviewUnitVersions)
      .where(eq(reviewUnitVersions.pullRequestId, fixture.pullRequestId))
      .limit(1);
    if (!template) throw new Error("expected a version");
    const { id: _id, createdAt: _createdAt, ...payload } = template;
    const [orphan] = await db
      .insert(reviewUnitVersions)
      .values({ ...payload, payloadDigest: randomBytes(16) })
      .returning({ id: reviewUnitVersions.id });
    if (!orphan) throw new Error("expected an inserted version");
    const [subject] = await db
      .select({
        repositoryId: pullRequests.repositoryId,
        number: pullRequests.number,
        externalId: pullRequests.externalId,
      })
      .from(pullRequests)
      .where(eq(pullRequests.id, fixture.pullRequestId));
    if (!subject) throw new Error("expected the pull request");
    const options = {
      createdBefore: new Date(Date.now() + 60_000),
      pullRequestIds: [fixture.pullRequestId],
      idleRatio: 0,
    };
    const released = Promise.withResolvers<void>();
    const holding = Promise.withResolvers<void>();
    const publication = db.transaction(async (tx) => {
      await tx.execute(
        sql`select pg_advisory_xact_lock(hashtext(${snapshotPublicationLockKey(subject)}))`,
      );
      holding.resolve();
      await released.promise;
    });
    try {
      await holding.promise;
      const busy = await pruneUnlistedUnitVersions(
        db,
        Date.now() + 60_000,
        options,
      );
      expect(busy).toEqual({ deleted: 0, more: true });
      expect((await allVersionIds()).has(orphan.id)).toBe(true);
    } finally {
      released.resolve();
      await publication;
    }
    const done = await pruneUnlistedUnitVersions(
      db,
      Date.now() + 60_000,
      options,
    );
    expect(done.deleted).toBeGreaterThanOrEqual(1);
    expect((await allVersionIds()).has(orphan.id)).toBe(false);
    await db
      .delete(rateLimits)
      .where(
        like(rateLimits.key, `unit-version-sweep:${fixture.pullRequestId}:%`),
      );
  });

  it("names the members' versions on a concept layout a reviewer writes", async () => {
    const snapshot = heads.e;
    const reviewable = (
      await db
        .select({
          id: reviewUnits.id,
          path: reviewUnits.path,
          kind: reviewUnits.kind,
        })
        .from(reviewUnits)
        .where(eq(reviewUnits.snapshotId, snapshot.id))
    ).filter(({ kind }) => kind !== "file");
    const byPath = new Map<string, string[]>();
    for (const unit of reviewable) {
      byPath.set(unit.path, [...(byPath.get(unit.path) ?? []), unit.id]);
    }
    const concepts = [...byPath].map(([path, memberUnitIds]) => ({
      title: path,
      memberUnitIds,
    }));
    expect(concepts.some(({ memberUnitIds }) => memberUnitIds.length > 1)).toBe(
      true,
    );
    const keyByUnitId = new Map(
      (
        await db
          .select({ id: reviewUnits.id, stableKey: reviewUnits.stableKey })
          .from(reviewUnits)
          .where(eq(reviewUnits.snapshotId, snapshot.id))
      ).map(({ id, stableKey }) => [id, stableKey]),
    );
    let expectedVersion = 1;
    /**
     * Writes the reviewer's layout and reads back each concept's stored
     * version ids beside its members' stable keys in member order.
     */
    const replace = async () => {
      const { layoutId, version } = await caller().replacePersonalConceptLayout(
        {
          pullRequestId: fixture.pullRequestId,
          snapshotId: snapshot.id,
          expectedVersion,
          source: "manual",
          concepts,
        },
      );
      expectedVersion = version;
      const written = await db
        .select({
          id: reviewConcepts.id,
          memberUnitIds: reviewConcepts.memberUnitIds,
        })
        .from(reviewConcepts)
        .where(eq(reviewConcepts.layoutId, layoutId));
      return Promise.all(
        written.map(async (concept) => ({
          memberUnitIds: concept.memberUnitIds,
          memberKeys: (
            await db
              .select({ unitId: reviewConceptMembers.unitId })
              .from(reviewConceptMembers)
              .where(eq(reviewConceptMembers.conceptId, concept.id))
              .orderBy(asc(reviewConceptMembers.memberOrder))
          ).map(({ unitId }) => keyByUnitId.get(unitId)),
        })),
      );
    };

    // A snapshot stored without versions has none to name.
    await db
      .update(reviewSnapshots)
      .set({ unitStorage: 1 })
      .where(eq(reviewSnapshots.id, snapshot.id));
    const unversioned = await replace().finally(() =>
      db
        .update(reviewSnapshots)
        .set({ unitStorage: 2 })
        .where(eq(reviewSnapshots.id, snapshot.id)),
    );
    expect(unversioned).toHaveLength(concepts.length);
    for (const concept of unversioned) expect(concept.memberUnitIds).toBeNull();

    const versioned = await replace();
    const versions = await versionsById(await listedVersionIds(snapshot.id));
    expect(versioned).toHaveLength(concepts.length);
    for (const concept of versioned) {
      expect(
        (concept.memberUnitIds ?? []).map((id) => versions.get(id)?.stableKey),
      ).toEqual(concept.memberKeys);
    }
    await db
      .delete(reviewConceptLayouts)
      .where(
        and(
          eq(reviewConceptLayouts.snapshotId, snapshot.id),
          eq(reviewConceptLayouts.userId, fixture.userId),
        ),
      );
  });

  it("stores the review subject and version on review state written after publication", async () => {
    const snapshot = heads.e;
    const versions = await versionIdByKey(snapshot.id);
    const signed = await unitNamed(snapshot.id, "read5");
    await caller().signOff({ unitId: signed.id, durationSeconds: 1 });
    const [signOff] = await db
      .select()
      .from(signOffs)
      .where(
        and(eq(signOffs.unitId, signed.id), isNull(signOffs.invalidatedAt)),
      );
    expect(signOff).toMatchObject({
      pullRequestId: fixture.pullRequestId,
      stableKey: signed.stableKey,
      unitVersionId: versions.get(signed.stableKey),
    });

    const waited = await unitNamed(snapshot.id, "read7");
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
    const [wait] = await db
      .select()
      .from(reviewWaits)
      .where(eq(reviewWaits.unitId, waited.id));
    expect(wait).toMatchObject({
      pullRequestId: fixture.pullRequestId,
      stableKey: waited.stableKey,
      contentHash: waited.contentHash,
    });

    const commented = await unitNamed(snapshot.id, "read9");
    const comment = await publishReviewComment(db, fixture.userId, {
      unitId: commented.id,
      line: commented.startLine,
      body: "Looks off by one.",
    });
    expect(comment).toMatchObject({
      pullRequestId: fixture.pullRequestId,
      path: commented.path,
      unitVersionId: versions.get(commented.stableKey),
    });
    await db.delete(reviewComments).where(eq(reviewComments.id, comment.id));

    const asked = await unitNamed(snapshot.id, "read10");
    deployment.local = false;
    const job = await createAiJob(db, {
      pullRequestId: fixture.pullRequestId,
      unitId: asked.id,
      kind: "explain",
      question: "What does this read?",
      focusLine: asked.startLine,
      threadId: randomUUID(),
      clientRequestId: randomUUID(),
      userId: fixture.userId,
      subscribed: false,
    }).finally(() => {
      deployment.local = true;
    });
    expect(job.unitVersionId).toBe(versions.get(asked.stableKey));
    await db.delete(aiJobs).where(eq(aiJobs.id, job.id));

    // Giving the next snapshot its rows moves the sign-off and the wait on
    // its unchanged code onto them, with the same columns, and the next
    // snapshot lists the same version.
    const next = await publish("f1", changed);
    const nextVersions = await versionIdByKey(next.id);
    const carried = await unitNamed(next.id, "read5");
    const [carriedSignOff] = await db
      .select()
      .from(signOffs)
      .where(eq(signOffs.unitId, carried.id));
    expect(carriedSignOff).toMatchObject({
      pullRequestId: fixture.pullRequestId,
      stableKey: carried.stableKey,
      unitVersionId: nextVersions.get(carried.stableKey),
    });
    const carriedWaitUnit = await unitNamed(next.id, "read7");
    const [carriedWait] = await db
      .select()
      .from(reviewWaits)
      .where(eq(reviewWaits.unitId, carriedWaitUnit.id));
    expect(carriedWait).toMatchObject({
      pullRequestId: fixture.pullRequestId,
      stableKey: carriedWaitUnit.stableKey,
      contentHash: carriedWaitUnit.contentHash,
    });
  });

  it("stores each unit's version on sign-offs written together", async () => {
    const [newest] = await db
      .select({ id: reviewSnapshots.id })
      .from(reviewSnapshots)
      .where(eq(reviewSnapshots.pullRequestId, fixture.pullRequestId))
      .orderBy(desc(reviewSnapshots.version))
      .limit(1);
    if (!newest) throw new Error("expected a snapshot");
    const versions = await versionIdByKey(newest.id);
    // Two units of one file and units of other files, so one file lists
    // several of them.
    const units = await Promise.all(
      ["read0", "Store0", "read1", "Store3", "read11"].map((name) =>
        unitNamed(newest.id, name),
      ),
    );
    await caller().signOffBatch({
      signOffs: units.map((unit) => ({ unitId: unit.id, durationSeconds: 1 })),
    });
    const written = await db
      .select({
        unitId: signOffs.unitId,
        pullRequestId: signOffs.pullRequestId,
        stableKey: signOffs.stableKey,
        unitVersionId: signOffs.unitVersionId,
      })
      .from(signOffs)
      .where(
        and(
          inArray(
            signOffs.unitId,
            units.map(({ id }) => id),
          ),
          isNull(signOffs.invalidatedAt),
        ),
      );
    expect(
      written.sort((left, right) =>
        String(left.unitId).localeCompare(String(right.unitId)),
      ),
    ).toEqual(
      units
        .map((unit) => ({
          unitId: unit.id,
          pullRequestId: fixture.pullRequestId,
          stableKey: unit.stableKey,
          unitVersionId: versions.get(unit.stableKey),
        }))
        .sort((left, right) => left.unitId.localeCompare(right.unitId)),
    );
    expect(
      new Set(written.map(({ unitVersionId }) => unitVersionId)).size,
    ).toBe(units.length);
  });

  it("keeps a version an older snapshot lists again while the deletion runs", async () => {
    // A newer snapshot changes one more module, so it alone lists the
    // versions of that module's units.
    const deleted = await publish("f1", new Map([[7, 5]]));
    const [older] = await db
      .select({ id: reviewSnapshots.id })
      .from(reviewSnapshots)
      .where(
        and(
          eq(reviewSnapshots.pullRequestId, fixture.pullRequestId),
          sql`${reviewSnapshots.version} > 0`,
          sql`${reviewSnapshots.id} <> ${deleted.id}`,
        ),
      )
      .orderBy(asc(reviewSnapshots.version))
      .limit(1);
    if (!older) throw new Error("expected an older snapshot");
    const elsewhere = new Set<string>();
    for (const { id } of await db
      .select({ id: reviewSnapshots.id })
      .from(reviewSnapshots)
      .where(eq(reviewSnapshots.pullRequestId, fixture.pullRequestId))) {
      if (id === deleted.id) continue;
      for (const versionId of await listedVersionIds(id)) {
        elsewhere.add(versionId);
      }
    }
    const ownId = (await listedVersionIds(deleted.id)).find(
      (id) => !elsewhere.has(id),
    );
    const own = await db.query.reviewUnitVersions.findFirst({
      where: eq(reviewUnitVersions.id, ownId ?? ""),
    });
    if (!own) throw new Error("expected a version only the snapshot lists");
    const [file] = await db
      .select()
      .from(snapshotFiles)
      .where(
        and(
          eq(snapshotFiles.snapshotId, older.id),
          eq(snapshotFiles.path, own.path),
        ),
      );
    if (!file?.unitIds)
      throw new Error("expected the file in the older snapshot");

    // The older snapshot lists the version again after the deletion began and
    // before it deletes versions, as a conversion of that snapshot would.
    let listedAgain = false;
    /** Runs each step on its own, listing the version before the first locked one. */
    const step: SnapshotDeletionStep = async (work, options) => {
      if (options?.publication && !listedAgain) {
        listedAgain = true;
        await db
          .update(snapshotFiles)
          .set({
            unitIds: [...(file.unitIds ?? []), own.id],
            unitReviewOrders: [...(file.unitReviewOrders ?? []), 0],
            unitDepths: [...(file.unitDepths ?? []), 0],
            unitFlags: [...(file.unitFlags ?? []), 0],
          })
          .where(eq(snapshotFiles.id, file.id));
      }
      return db.transaction(work);
    };
    try {
      expect(await deleteReviewSnapshot(step, deleted.id)).toBe(true);
      expect(listedAgain).toBe(true);
      expect((await allVersionIds()).has(own.id)).toBe(true);
    } finally {
      await db
        .update(snapshotFiles)
        .set({
          unitIds: file.unitIds,
          unitReviewOrders: file.unitReviewOrders,
          unitDepths: file.unitDepths,
          unitFlags: file.unitFlags,
        })
        .where(eq(snapshotFiles.id, file.id));
    }
  });

  it("deletes under the publication lock only versions no snapshot listed", async () => {
    const deleted = await publish("f2", new Map([[8, 5]]));
    const elsewhere = new Set<string>();
    for (const { id } of await db
      .select({ id: reviewSnapshots.id })
      .from(reviewSnapshots)
      .where(eq(reviewSnapshots.pullRequestId, fixture.pullRequestId))) {
      if (id === deleted.id) continue;
      for (const versionId of await listedVersionIds(id)) {
        elsewhere.add(versionId);
      }
    }
    const own = (await listedVersionIds(deleted.id)).filter(
      (id) => !elsewhere.has(id),
    );
    expect(own.length).toBeGreaterThan(0);
    expect(elsewhere.size).toBeGreaterThan(own.length);

    const dialect = new PgDialect();
    const locked = new Set<string>();
    /** Runs each step on its own, noting the version ids a locked one names. */
    const step: SnapshotDeletionStep = (work, options) =>
      db.transaction((tx) => {
        if (!options?.publication) return work(tx);
        const execute = tx.execute.bind(tx);
        const noting = new Proxy(tx, {
          get(target, property, receiver) {
            if (property !== "execute") {
              return Reflect.get(target, property, receiver);
            }
            return (query: Parameters<typeof tx.execute>[0]) => {
              const { params } = dialect.sqlToQuery(
                query as Parameters<PgDialect["sqlToQuery"]>[0],
              );
              for (const param of params) {
                if (typeof param !== "string" || !param.startsWith("{")) {
                  continue;
                }
                for (const id of param.slice(1, -1).split(",")) locked.add(id);
              }
              return execute(query);
            };
          },
        });
        return work(noting);
      });

    expect(await deleteReviewSnapshot(step, deleted.id)).toBe(true);
    expect([...locked].sort()).toEqual([...own].sort());
    const after = await allVersionIds();
    for (const id of own) expect(after.has(id)).toBe(false);
    for (const id of elsewhere) expect(after.has(id)).toBe(true);
  });
});
