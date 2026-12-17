import { randomUUID } from "node:crypto";
import { and, desc, eq, inArray, isNull } from "drizzle-orm";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import {
  aiJobs,
  managedAiModels,
  providerConnections,
  pullRequests,
  repositories,
  repositoryBranchMonitors,
  reviewComments,
  reviewConceptLayouts,
  reviewConceptMembers,
  reviewConcepts,
  reviewSnapshots,
  reviewUnitDependencies,
  reviewUnits,
  reviewWaits,
  signOffs,
  snapshotFiles,
  users,
  workspaceMembers,
  workspaces,
} from "@/drizzle/schema";
import { db } from "~/server/db";
import { deleteReviewSnapshot } from "~/server/sync/snapshot-deletion";
import {
  describeEachUnitStorageMode,
  materializePullRequestRows,
  materializeUnitRows,
  publishingUnitStorage,
  snapshotUnitRowCount,
} from "~/test/unit-storage";
import { readerFile, readerIndex } from "./reader";
import { overrideReviewUnitStorageMode } from "./unit-storage-mode";

const modelId = `versions-only-${randomUUID()}`;

const branch = vi.hoisted(() => ({
  sha: "",
  files: new Map<string, string>(),
  threads: [] as unknown[],
  /** Runs while the provider is asked for the pull request's threads. */
  duringThreadList: undefined as (() => Promise<unknown>) | undefined,
}));

vi.mock("~/server/providers/credentials", () => ({
  providerForConnection: async () => ({
    getBranch: async () => ({
      sha: branch.sha,
      webUrl: "https://github.com/reviewduck/versions-only/tree/main",
    }),
    listRepositoryFiles: async () => [...branch.files.keys()],
    getFileContent: async (_repository: string, path: string) =>
      branch.files.get(path),
    listInlineCommentThreads: async () => {
      await branch.duringThreadList?.();
      return branch.threads;
    },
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

const { syncRepositoryBranch } = await import("~/server/repo-reviews/sync");
const { createCallerFactory } = await import("~/server/api/trpc");
const { reviewRouter } = await import("~/server/api/routers/review");
const { createAiJob } = await import("~/server/ai/service");
const { exportRepositoryReviewData } = await import(
  "~/server/providers/export"
);

const createCaller = createCallerFactory(reviewRouter);
const MODULES = 8;

/** Writes one module: a function that changes by revision and one that never does. */
function moduleSource(index: number, revision = 0) {
  return [
    `export function read${index}(value: number) {`,
    `  return value + ${revision};`,
    "}",
    "",
    `export function keep${index}(value: number) {`,
    "  return value * 2;",
    "}",
    "",
  ].join("\n");
}

beforeAll(async () => {
  await db.insert(managedAiModels).values({
    modelId,
    name: "Versions only integration model",
    contextLength: 128_000,
    promptNanoUsdPerToken: 1,
    completionNanoUsdPerToken: 1,
    supportsTools: true,
    synchronizedAt: new Date(),
  });
});

afterAll(async () => {
  await db.delete(managedAiModels).where(eq(managedAiModels.modelId, modelId));
});

publishingUnitStorage(3);

describeEachUnitStorageMode("snapshots stored as versions alone", (mode) => {
  const fixture = {
    userId: `versions-only-${randomUUID()}`,
    workspaceId: randomUUID(),
    connectionId: randomUUID(),
    repositoryId: randomUUID(),
    pullRequestId: randomUUID(),
    monitorId: randomUUID(),
  };
  /** Calls the review router as the fixture's reviewer. */
  const caller = () =>
    createCaller({
      db,
      auth: { userId: fixture.userId, has: () => true },
      headers: new Headers(),
    });
  /** The heads published so far, oldest first. */
  const published: string[] = [];

  /**
   * Points the provider at a new head and publishes it, checking that it is
   * stored as versions alone.
   */
  async function publish(sha: string, revisions = new Map<number, number>()) {
    // Analysis is cached by commit, so these heads are named apart from
    // other suites' heads.
    branch.sha = `v${mode}${sha}`.padEnd(40, "0");
    branch.files = new Map(
      Array.from({ length: MODULES }, (_value, index) => [
        `src/m${index}/module.ts`,
        moduleSource(index, revisions.get(index)),
      ]),
    );
    const { snapshotId } = await syncRepositoryBranch(db, fixture.monitorId);
    const [snapshot] = await db
      .select({ unitStorage: reviewSnapshots.unitStorage })
      .from(reviewSnapshots)
      .where(eq(reviewSnapshots.id, snapshotId));
    expect(snapshot?.unitStorage).toBe(3);
    expect(await snapshotUnitRowCount(snapshotId)).toBe(0);
    published.push(snapshotId);
    return snapshotId;
  }

  /** Reads the workspace's units by name. */
  async function workspaceUnits() {
    const workspace = await caller().workspace({
      pullRequestId: fixture.pullRequestId,
    });
    return {
      workspace,
      byName: new Map(workspace.units.map((unit) => [unit.name, unit])),
    };
  }

  /** Reads one workspace unit by name, failing when it is absent. */
  async function unitNamed(name: string) {
    const unit = (await workspaceUnits()).byName.get(name);
    if (!unit) throw new Error(`expected a unit named ${name}`);
    return unit;
  }

  /** Lists the version ids a snapshot's files list. */
  async function listedVersionIds(snapshotId: string) {
    const files = await db
      .select({ unitIds: snapshotFiles.unitIds })
      .from(snapshotFiles)
      .where(eq(snapshotFiles.snapshotId, snapshotId));
    return new Set(files.flatMap(({ unitIds }) => unitIds ?? []));
  }

  /** Reads the reviewer's active sign-offs on one stable key. */
  async function activeSignOffsOn(stableKey: string) {
    return db
      .select()
      .from(signOffs)
      .where(
        and(
          eq(signOffs.pullRequestId, fixture.pullRequestId),
          eq(signOffs.userId, fixture.userId),
          eq(signOffs.stableKey, stableKey),
          isNull(signOffs.invalidatedAt),
        ),
      );
  }

  /** Opens a provider conversation on one unit's first line. */
  function threadOn(unit: { path: string; startLine: number }, id: string) {
    branch.threads = [
      {
        externalId: `thread-${id}`,
        path: unit.path,
        line: unit.startLine,
        side: "right",
        status: "open",
        comments: [
          { externalId: `comment-${id}`, body: "Why?", authorLogin: "x" },
        ],
      },
    ];
  }

  /** Describes each workspace unit's review state by stable key. */
  async function statesByKey() {
    const { workspace } = await workspaceUnits();
    return Object.fromEntries(
      workspace.units.map((unit) => [
        unit.stableKey,
        {
          status: unit.status,
          signOffOrigin: unit.signOffOrigin,
          revisionState: unit.revisionState,
          changedSinceSignOff: unit.changedSinceSignOff,
        },
      ]),
    );
  }

  beforeAll(async () => {
    await db.insert(users).values({ id: fixture.userId });
    await db.insert(workspaces).values({
      id: fixture.workspaceId,
      ownerId: fixture.userId,
      name: "Versions only workspace",
      slug: `versions-only-${randomUUID()}`,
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
      externalAccountId: `versions-only-${randomUUID()}`,
      displayName: "Versions only connection",
    });
    await db.insert(repositories).values({
      id: fixture.repositoryId,
      workspaceId: fixture.workspaceId,
      connectionId: fixture.connectionId,
      externalId: `versions-only-${randomUUID()}`,
      owner: "reviewduck",
      name: "versions-only",
      defaultBranch: "main",
      webUrl: "https://github.com/reviewduck/versions-only",
    });
    await db.insert(pullRequests).values({
      id: fixture.pullRequestId,
      repositoryId: fixture.repositoryId,
      externalId: `repository-branch:${fixture.monitorId}`,
      number: 0,
      title: "Versions only branch",
      authorLogin: "reviewduck",
      sourceBranch: "main",
      targetBranch: "main",
      headSha: "0".repeat(40),
      baseSha: "0".repeat(40),
      webUrl: "https://github.com/reviewduck/versions-only/tree/main",
    });
    await db.insert(repositoryBranchMonitors).values({
      id: fixture.monitorId,
      workspaceId: fixture.workspaceId,
      repositoryId: fixture.repositoryId,
      pullRequestId: fixture.pullRequestId,
      branch: "main",
      createdBy: fixture.userId,
    });
    // A branch compares each head with the one before it, so the first head
    // adds every file and only the second one compares unchanged files.
    await publish("a0");
    await publish("a1");
  });

  afterAll(async () => {
    await db
      .delete(pullRequests)
      .where(eq(pullRequests.id, fixture.pullRequestId));
    await db.delete(users).where(eq(users.id, fixture.userId));
  });

  it("publishes no rows and reads the workspace and the reader from versions", async () => {
    const latest = published.at(-1) ?? "";
    const { workspace } = await workspaceUnits();
    const listed = await listedVersionIds(latest);
    expect(workspace.snapshot?.id).toBe(latest);
    expect(workspace.units.length).toBe(MODULES * 2);
    for (const unit of workspace.units) expect(listed.has(unit.id)).toBe(true);
    expect(workspace.concepts.length).toBeGreaterThan(0);
    for (const concept of workspace.concepts) {
      for (const id of concept.memberIds) expect(listed.has(id)).toBe(true);
    }

    const layouts = await db
      .select({ id: reviewConceptLayouts.id })
      .from(reviewConceptLayouts)
      .where(eq(reviewConceptLayouts.snapshotId, latest));
    expect(
      await db
        .select({ id: reviewConceptMembers.unitId })
        .from(reviewConceptMembers)
        .where(
          inArray(
            reviewConceptMembers.layoutId,
            layouts.map(({ id }) => id),
          ),
        ),
    ).toEqual([]);
    expect(
      await db
        .select({ id: reviewUnitDependencies.unitId })
        .from(reviewUnitDependencies)
        .innerJoin(
          reviewUnits,
          eq(reviewUnits.id, reviewUnitDependencies.unitId),
        )
        .where(eq(reviewUnits.snapshotId, latest)),
    ).toEqual([]);

    const index = await readerIndex(db, fixture.userId, fixture.pullRequestId);
    expect(index.snapshot?.id).toBe(latest);
    expect(index.files.map(({ path }) => path).sort()).toEqual(
      [...new Set(workspace.units.map(({ path }) => path))].sort(),
    );
    const file = await readerFile(db, fixture.userId, {
      pullRequestId: fixture.pullRequestId,
      snapshotId: latest,
      path: "src/m1/module.ts",
    });
    expect(file.units.map(({ id }) => id).sort()).toEqual(
      workspace.units
        .filter(({ path }) => path === "src/m1/module.ts")
        .map(({ id }) => id)
        .sort(),
    );
  });

  it("signs off and takes back a unit, a file and a concept by their versions", async () => {
    const { workspace, byName } = await workspaceUnits();
    const keep1 = byName.get("keep1");
    if (!keep1) throw new Error("expected keep1");
    await caller().signOff({ unitId: keep1.id, durationSeconds: 1 });
    expect(await activeSignOffsOn(keep1.stableKey)).toEqual([
      expect.objectContaining({
        unitId: null,
        unitVersionId: keep1.id,
      }),
    ]);
    expect((await unitNamed("keep1")).status).toBe("signed_off");
    expect((await caller().unreview({ unitId: keep1.id })).unreviewed).toBe(
      true,
    );
    expect((await unitNamed("keep1")).status).toBe("pending");

    const file = workspace.files.find(
      ({ path }) => path === "src/m2/module.ts",
    );
    if (!file) throw new Error("expected src/m2/module.ts");
    const fileUnitIds = workspace.units
      .filter(({ path }) => path === file.path)
      .map(({ id }) => id)
      .sort();
    const signedFile = await caller().signOffFile({
      snapshotFileId: file.id,
      durationSeconds: 2,
    });
    expect([...signedFile.signedUnitIds].sort()).toEqual(fileUnitIds);
    const undoneFile = await caller().unreviewFile({
      snapshotFileId: file.id,
    });
    expect([...undoneFile.unreviewedUnitIds].sort()).toEqual(fileUnitIds);

    const layout = workspace.conceptLayout;
    const concept = workspace.concepts[0];
    if (!layout || !concept) throw new Error("expected a concept layout");
    const conceptSigned = await caller().signOffConcept({
      layoutId: layout.id,
      layoutVersion: layout.version,
      conceptId: concept.id,
      durationSeconds: concept.memberIds.length,
    });
    expect([...conceptSigned.signedUnitIds].sort()).toEqual(
      [...concept.memberIds].sort(),
    );
    // The first concept sign-off locks the grouping by reference to the
    // baseline, without copying its concepts.
    const [personal] = await db
      .select()
      .from(reviewConceptLayouts)
      .where(
        and(
          eq(reviewConceptLayouts.snapshotId, published.at(-1) ?? ""),
          eq(reviewConceptLayouts.userId, fixture.userId),
        ),
      );
    expect(personal?.lockedAt).not.toBeNull();
    expect(personal?.baseLayoutId).toBe(layout.id);
    expect(
      await db
        .select({ id: reviewConcepts.id })
        .from(reviewConcepts)
        .where(eq(reviewConcepts.layoutId, personal?.id ?? "")),
    ).toEqual([]);
    const locked = await workspaceUnits();
    expect(locked.workspace.conceptLayout).toMatchObject({
      id: personal?.id,
      locked: true,
    });
    for (const id of concept.memberIds) {
      expect(
        locked.workspace.units.find((unit) => unit.id === id)?.status,
      ).toBe("signed_off");
    }
    const undone = await caller().unreviewConcept({
      layoutId: personal?.id ?? "",
      layoutVersion: locked.workspace.conceptLayout?.version ?? 0,
      conceptId: concept.id,
    });
    expect(undone.unreviewed).toBe(true);
    for (const id of concept.memberIds) {
      expect(
        (await workspaceUnits()).workspace.units.find((unit) => unit.id === id)
          ?.status,
      ).toBe("pending");
    }
  });

  it("keeps a sign-off on code that changes and returns without copying it", async () => {
    const read3 = await unitNamed("read3");
    await caller().signOff({ unitId: read3.id, durationSeconds: 1 });
    await publish("b1", new Map([[3, 1]]));
    expect(await unitNamed("read3")).toMatchObject({
      status: "changed",
      changedSinceSignOff: true,
    });
    await publish("c1");
    const returned = await unitNamed("read3");
    expect(returned).toMatchObject({
      status: "signed_off",
      signOffOrigin: "preserved",
      changedSinceSignOff: false,
    });
    expect(await activeSignOffsOn(read3.stableKey)).toHaveLength(1);
    expect((await caller().unreview({ unitId: returned.id })).unreviewed).toBe(
      true,
    );
    expect((await unitNamed("read3")).status).toBe("pending");
  });

  it("keeps a wait on code a later revision repeats and drops one on changed code", async () => {
    const keep0 = await unitNamed("keep0");
    threadOn(keep0, "keep0");
    expect((await caller().awaitResponse({ unitId: keep0.id })).unitId).toBe(
      keep0.id,
    );
    const read4 = await unitNamed("read4");
    threadOn(read4, "read4");
    await caller().awaitResponse({ unitId: read4.id });
    const waits = await db
      .select()
      .from(reviewWaits)
      .where(eq(reviewWaits.pullRequestId, fixture.pullRequestId));
    expect(waits).toHaveLength(2);
    for (const wait of waits) expect(wait.unitId).toBeNull();

    await publish("d1", new Map([[4, 1]]));
    expect((await unitNamed("keep0")).status).toBe("waiting");
    expect((await unitNamed("read4")).status).toBe("pending");
    const remaining = await db
      .select({ stableKey: reviewWaits.stableKey })
      .from(reviewWaits)
      .where(eq(reviewWaits.pullRequestId, fixture.pullRequestId));
    expect(remaining).toEqual([{ stableKey: keep0.stableKey }]);

    const released = await caller().releaseReviewWaits({
      unitIds: [keep0.id],
    });
    expect(released.releasedUnitIds).toEqual([keep0.id]);
    expect((await unitNamed("keep0")).status).toBe("pending");
    branch.threads = [];
  });

  it("refuses a wait when a publication lands while the provider is asked", async () => {
    const keep1 = await unitNamed("keep1");
    threadOn(keep1, "keep1");
    branch.duringThreadList = () => publish("d2", new Map([[4, 1]]));
    try {
      await expect(
        caller().awaitResponse({ unitId: keep1.id }),
      ).rejects.toMatchObject({ code: "CONFLICT" });
    } finally {
      branch.duringThreadList = undefined;
      branch.threads = [];
    }
    const waits = await db
      .select()
      .from(reviewWaits)
      .where(eq(reviewWaits.pullRequestId, fixture.pullRequestId));
    expect(waits).toEqual([]);
  });

  it("refuses a wait when a newer analysis replaces the snapshot at the same head", async () => {
    const keep1 = await unitNamed("keep1");
    threadOn(keep1, "keep1");
    const [current] = await db
      .select()
      .from(reviewSnapshots)
      .where(eq(reviewSnapshots.pullRequestId, fixture.pullRequestId))
      .orderBy(desc(reviewSnapshots.version))
      .limit(1);
    if (!current) throw new Error("expected a published snapshot");
    const replacementId = randomUUID();
    branch.duringThreadList = async () => {
      await db.insert(reviewSnapshots).values({
        id: replacementId,
        pullRequestId: fixture.pullRequestId,
        headSha: current.headSha,
        baseSha: current.baseSha,
        version: current.version + 1,
        unitStorage: 3,
      });
    };
    try {
      await expect(
        caller().awaitResponse({ unitId: keep1.id }),
      ).rejects.toMatchObject({ code: "CONFLICT" });
    } finally {
      branch.duringThreadList = undefined;
      branch.threads = [];
      await db
        .delete(reviewSnapshots)
        .where(eq(reviewSnapshots.id, replacementId));
    }
    const waits = await db
      .select()
      .from(reviewWaits)
      .where(eq(reviewWaits.pullRequestId, fixture.pullRequestId));
    expect(waits).toEqual([]);
  });

  it("records comments and AI jobs on the unit's version", async () => {
    const keep6 = await unitNamed("keep6");
    const comment = await caller().publishComment({
      unitId: keep6.id,
      line: keep6.startLine,
      body: "Why double?",
    });
    expect(comment.unitId).toBe(keep6.id);
    const [stored] = await db
      .select()
      .from(reviewComments)
      .where(eq(reviewComments.pullRequestId, fixture.pullRequestId));
    expect(stored).toMatchObject({
      unitId: null,
      unitVersionId: keep6.id,
      path: keep6.path,
    });
    await publish("e1", new Map([[4, 1]]));
    const discussion = await caller().unitDiscussion({ unitId: keep6.id });
    expect(discussion.comments.map(({ body }) => body)).toEqual([
      "Why double?",
    ]);

    const asked = await unitNamed("read5");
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
    expect(job).toMatchObject({ unitId: null, unitVersionId: asked.id });
    await db.delete(aiJobs).where(eq(aiJobs.id, job.id));
  });

  it("exports units and the review records on them by the same ids", async () => {
    const keep7 = await unitNamed("keep7");
    await caller().signOff({ unitId: keep7.id, durationSeconds: 1 });
    await caller().publishComment({
      unitId: keep7.id,
      line: keep7.startLine,
      body: "Exported?",
    });
    const exported = await exportRepositoryReviewData(db, fixture.repositoryId);
    if (!exported) throw new Error("expected an export");
    const unitIds = new Set(exported.units.map(({ id }) => id));
    expect(unitIds.has(keep7.id)).toBe(true);
    expect(
      exported.signOffs.some(
        ({ unitId, invalidatedAt }) =>
          unitId === keep7.id && invalidatedAt === null,
      ),
    ).toBe(true);
    for (const signOff of exported.signOffs) {
      expect(unitIds.has(String(signOff.unitId))).toBe(true);
    }
    expect(exported.comments.map(({ body }) => body)).toContain("Exported?");
    for (const comment of exported.comments) {
      expect(unitIds.has(String(comment.unitId))).toBe(true);
    }
  });

  it("keeps every review state when an older snapshot is deleted", async () => {
    await caller().signOff({
      unitId: (await unitNamed("keep7")).id,
      durationSeconds: 1,
    });
    const before = await statesByKey();
    const [oldest] = published;
    if (!oldest) throw new Error("expected a published snapshot");
    expect(
      await deleteReviewSnapshot((work) => db.transaction(work), oldest),
    ).toBe(true);
    published.shift();
    expect(await statesByKey()).toEqual(before);
    expect(
      (await activeSignOffsOn((await unitNamed("keep7")).stableKey)).length,
    ).toBe(1);
  });

  // Read from versions, the older row names the same version as the newest
  // unit, which is signed off as itself.
  it.runIf(mode === "legacy")(
    "refuses a sign-off on an older row while its code waits on a newer snapshot",
    async () => {
      const [oldest, next] = published;
      if (!oldest || !next) throw new Error("expected published snapshots");
      await materializeUnitRows([oldest]);
      const keep3 = await unitNamed("keep3");
      threadOn(keep3, "keep3");
      await caller().awaitResponse({ unitId: keep3.id });
      branch.threads = [];
      /** The row a snapshot given its rows holds for keep3. */
      const rowIn = async (snapshotId: string) => {
        const [row] = await db
          .select({ id: reviewUnits.id })
          .from(reviewUnits)
          .where(
            and(
              eq(reviewUnits.snapshotId, snapshotId),
              eq(reviewUnits.stableKey, keep3.stableKey),
            ),
          );
        if (!row) throw new Error("expected the snapshot's row");
        return row.id;
      };
      const older = await rowIn(oldest);
      // The wait was written on a snapshot without rows and names none.
      await expect(
        caller().signOff({ unitId: older, durationSeconds: 1 }),
      ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
      // Given rows, the next snapshot holds the wait on its own row.
      await materializeUnitRows([next]);
      const [wait] = await db
        .select({ unitId: reviewWaits.unitId })
        .from(reviewWaits)
        .where(eq(reviewWaits.stableKey, keep3.stableKey));
      expect(wait?.unitId).toBe(await rowIn(next));
      await expect(
        caller().signOff({ unitId: older, durationSeconds: 1 }),
      ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
      expect(await activeSignOffsOn(keep3.stableKey)).toHaveLength(0);
      await caller().releaseReviewWaits({ unitIds: [keep3.id] });
    },
  );

  it.runIf(mode === "versioned")(
    "reads a snapshot given its rows back the same from rows and from versions",
    async () => {
      const keep2 = await unitNamed("keep2");
      threadOn(keep2, "keep2");
      await caller().awaitResponse({ unitId: keep2.id });
      branch.threads = [];
      for (const name of ["read1", "keep7"]) {
        await caller().signOff({
          unitId: (await unitNamed(name)).id,
          durationSeconds: 1,
        });
      }
      const latest = await publish("f1", new Map([[1, 1]]));
      const versioned = await statesByKey();
      expect(Object.values(versioned).map(({ status }) => status)).toEqual(
        expect.arrayContaining(["signed_off", "waiting", "changed"]),
      );

      // The newest snapshot gets its rows first, as the script's `--latest`
      // gives them, and then every other one, as `--all` gives them, since a
      // read of rows looks at earlier snapshots' rows too. Review state on
      // the newest snapshot's rows stays there.
      await materializeUnitRows([latest]);
      await materializePullRequestRows([fixture.pullRequestId]);
      const [snapshot] = await db
        .select({ unitStorage: reviewSnapshots.unitStorage })
        .from(reviewSnapshots)
        .where(eq(reviewSnapshots.id, latest));
      expect(snapshot?.unitStorage).toBe(2);
      expect(await snapshotUnitRowCount(latest)).toBe(
        (await listedVersionIds(latest)).size,
      );
      // Running it again changes nothing.
      await materializePullRequestRows([fixture.pullRequestId]);
      await materializeUnitRows([latest]);
      expect(await snapshotUnitRowCount(latest)).toBe(
        (await listedVersionIds(latest)).size,
      );
      const rows = await db
        .select({ id: reviewUnits.id })
        .from(reviewUnits)
        .where(eq(reviewUnits.snapshotId, latest));
      const rowIds = new Set(rows.map(({ id }) => id));
      const keep7 = (
        await activeSignOffsOn((await unitNamed("keep7")).stableKey)
      )[0];
      expect(rowIds.has(keep7?.unitId ?? "")).toBe(true);
      const [wait] = await db
        .select({ unitId: reviewWaits.unitId })
        .from(reviewWaits)
        .where(eq(reviewWaits.pullRequestId, fixture.pullRequestId));
      expect(rowIds.has(wait?.unitId ?? "")).toBe(true);

      try {
        overrideReviewUnitStorageMode("legacy");
        const legacy = await workspaceUnits();
        for (const unit of legacy.workspace.units) {
          expect(rowIds.has(unit.id)).toBe(true);
        }
        expect(await statesByKey()).toEqual(versioned);
        const concepts = legacy.workspace.concepts.map(
          ({ memberIds }) => memberIds.length,
        );
        expect(concepts.reduce((sum, count) => sum + count, 0)).toBe(
          legacy.workspace.units.length,
        );
      } finally {
        overrideReviewUnitStorageMode(mode);
      }
      expect(await statesByKey()).toEqual(versioned);
    },
  );
});
