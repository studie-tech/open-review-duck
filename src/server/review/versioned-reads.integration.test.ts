import { randomUUID } from "node:crypto";
import { and, eq, isNull } from "drizzle-orm";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import {
  providerConnections,
  pullRequests,
  repositories,
  repositoryBranchMonitors,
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
import { retireSnapshot } from "~/server/sync/snapshot-deletion";
import { describeEachUnitStorageMode } from "~/test/unit-storage";

const branch = vi.hoisted(() => ({
  sha: "",
  files: new Map<string, string>(),
  threads: [] as unknown[],
}));

vi.mock("~/server/providers/credentials", () => ({
  providerForConnection: async () => ({
    getBranch: async () => ({
      sha: branch.sha,
      webUrl: "https://github.com/reviewduck/versioned-reads/tree/main",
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

const { syncRepositoryBranch } = await import("~/server/repo-reviews/sync");
const { createCallerFactory } = await import("~/server/api/trpc");
const { reviewRouter } = await import("~/server/api/routers/review");
const { publishReviewComment } = await import("./publish-comment");

const createCaller = createCallerFactory(reviewRouter);
const MODULES = 8;

/** Writes one module whose declarations change with its revision. */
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

describeEachUnitStorageMode("review state read from versions", (mode) => {
  const versioned = mode === "versioned";
  const fixture = {
    userId: `versioned-reads-${randomUUID()}`,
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
  const heads = {} as Record<"a" | "b" | "c" | "d", string>;

  /** Points the provider at a new head and publishes it. */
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

  /** Reads the `review_unit` row of one snapshot with this name. */
  async function rowNamed(snapshotId: string, name: string) {
    const row = await db.query.reviewUnits.findFirst({
      where: and(
        eq(reviewUnits.snapshotId, snapshotId),
        eq(reviewUnits.name, name),
      ),
    });
    if (!row) throw new Error(`expected a row named ${name}`);
    return row;
  }

  /** Picks the review-state fields of a workspace unit. */
  const stateOf = (unit: {
    status: string;
    signOffOrigin: string;
    changedSinceSignOff: boolean;
  }) => ({
    status: unit.status,
    signOffOrigin: unit.signOffOrigin,
    changedSinceSignOff: unit.changedSinceSignOff,
  });

  beforeAll(async () => {
    await db.insert(users).values({ id: fixture.userId });
    await db.insert(workspaces).values({
      id: fixture.workspaceId,
      ownerId: fixture.userId,
      name: "Versioned reads workspace",
      slug: `versioned-reads-${randomUUID()}`,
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
      externalAccountId: `versioned-reads-${randomUUID()}`,
      displayName: "Versioned reads connection",
    });
    await db.insert(repositories).values({
      id: fixture.repositoryId,
      workspaceId: fixture.workspaceId,
      connectionId: fixture.connectionId,
      externalId: `versioned-reads-${randomUUID()}`,
      owner: "reviewduck",
      name: "versioned-reads",
      defaultBranch: "main",
      webUrl: "https://github.com/reviewduck/versioned-reads",
    });
    await db.insert(pullRequests).values({
      id: fixture.pullRequestId,
      repositoryId: fixture.repositoryId,
      externalId: `repository-branch:${fixture.monitorId}`,
      number: 0,
      title: "Versioned reads branch",
      authorLogin: "reviewduck",
      sourceBranch: "main",
      targetBranch: "main",
      headSha: "0".repeat(40),
      baseSha: "0".repeat(40),
      webUrl: "https://github.com/reviewduck/versioned-reads/tree/main",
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
    heads.a = await publish("a1");
  });

  afterAll(async () => {
    await db
      .delete(pullRequests)
      .where(eq(pullRequests.id, fixture.pullRequestId));
    await db.delete(users).where(eq(users.id, fixture.userId));
  });

  it("names units by version, which an unchanged unit keeps", async () => {
    const before = await workspaceUnits();
    const listed = new Set(
      (
        await db
          .select({ unitIds: snapshotFiles.unitIds })
          .from(snapshotFiles)
          .where(eq(snapshotFiles.snapshotId, heads.a))
      ).flatMap(({ unitIds }) => unitIds ?? []),
    );
    const rows = new Set(
      (
        await db
          .select({ id: reviewUnits.id })
          .from(reviewUnits)
          .where(eq(reviewUnits.snapshotId, heads.a))
      ).map(({ id }) => id),
    );
    for (const unit of before.workspace.units) {
      expect((versioned ? listed : rows).has(unit.id)).toBe(true);
    }
    await caller().signOff({
      unitId: before.byName.get("read3")?.id ?? "",
      durationSeconds: 1,
    });
    await caller().signOff({
      unitId: before.byName.get("keep5")?.id ?? "",
      durationSeconds: 1,
    });
    const commented = before.byName.get("keep6");
    if (!commented) throw new Error("expected keep6");
    await publishReviewComment(db, fixture.userId, {
      unitId: commented.id,
      line: commented.startLine,
      body: "Why double?",
    });

    heads.b = await publish("b1", new Map([[3, 1]]));
    const after = await workspaceUnits();
    const keep5 = after.byName.get("keep5");
    expect(keep5 && stateOf(keep5)).toEqual({
      status: "signed_off",
      signOffOrigin: "preserved",
      changedSinceSignOff: false,
    });
    // A row id names one snapshot's unit; a version names the same code in
    // every snapshot that holds it.
    expect(keep5?.id === before.byName.get("keep5")?.id).toBe(versioned);
    const read3 = after.byName.get("read3");
    expect(read3 && stateOf(read3)).toEqual({
      status: "changed",
      signOffOrigin: "none",
      changedSinceSignOff: true,
    });
    if (versioned) {
      // The changed unit is a new version, not the row it was published as.
      const row = await rowNamed(heads.b, "read3");
      expect(read3?.id).not.toBe(row.id);
    }
  });

  it("shows a comment on every snapshot that still holds its unit's code", async () => {
    const keep6 = await unitNamed("keep6");
    const discussion = await caller().unitDiscussion({ unitId: keep6.id });
    // Read from rows, the comment belongs to the first snapshot's row.
    expect(discussion.comments.map(({ body }) => body)).toEqual(
      versioned ? ["Why double?"] : [],
    );
  });

  it("brings a sign-off back when the code returns to what was signed", async () => {
    heads.c = await publish("c1");
    const read3 = await unitNamed("read3");
    // Read from rows, the chain of copies broke at the change, so the earlier
    // sign-off only marks the returned code as changed since it.
    expect(stateOf(read3)).toEqual(
      versioned
        ? {
            status: "signed_off",
            signOffOrigin: "preserved",
            changedSinceSignOff: false,
          }
        : {
            status: "changed",
            signOffOrigin: "none",
            changedSinceSignOff: true,
          },
    );
  });

  it("keeps marking a unit changed since a sign-off on a retired snapshot", async () => {
    heads.d = await publish("d1", new Map([[3, 2]]));
    await db.transaction((tx) => retireSnapshot(tx, heads.a));
    const read3 = await unitNamed("read3");
    expect(stateOf(read3)).toEqual(
      versioned
        ? {
            status: "changed",
            signOffOrigin: "none",
            changedSinceSignOff: true,
          }
        : {
            status: "pending",
            signOffOrigin: "none",
            changedSinceSignOff: false,
          },
    );
  });

  it("signs off and takes back units, files and concepts by the ids it reads", async () => {
    const { workspace, byName } = await workspaceUnits();
    const keep1 = byName.get("keep1");
    if (!keep1) throw new Error("expected keep1");
    const signed = await caller().signOff({
      unitId: keep1.id,
      durationSeconds: 1,
    });
    expect(signed.unitId).toBe(keep1.id);
    expect((await unitNamed("keep1")).status).toBe("signed_off");
    const read1 = byName.get("read1");
    if (!read1) throw new Error("expected read1");
    expect(
      await caller().signOffBatch({
        signOffs: [
          { unitId: keep1.id, durationSeconds: 1 },
          { unitId: read1.id, durationSeconds: 1 },
        ],
      }),
    ).toEqual([
      expect.objectContaining({ ok: true, unitId: keep1.id }),
      expect.objectContaining({ ok: true, unitId: read1.id }),
    ]);
    await caller().unreview({ unitId: keep1.id });
    expect((await unitNamed("keep1")).status).toBe("pending");
    expect((await unitNamed("read1")).status).toBe("signed_off");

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
    const concept = workspace.concepts.find(({ memberIds }) =>
      memberIds.includes(byName.get("keep4")?.id ?? ""),
    );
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
    const after = await workspaceUnits();
    for (const id of concept.memberIds) {
      expect(after.workspace.units.find((unit) => unit.id === id)?.status).toBe(
        "signed_off",
      );
    }
  });

  it("signs off a unit named by the row an earlier snapshot held", async () => {
    const row = await rowNamed(heads.b, "keep7");
    await caller().signOff({ unitId: row.id, durationSeconds: 1 });
    expect((await unitNamed("keep7")).status).toBe("signed_off");
  });

  it("waits on a unit and releases every copy of the wait", async () => {
    const keep0 = await unitNamed("keep0");
    branch.threads = [
      {
        externalId: "thread-keep0",
        path: keep0.path,
        line: keep0.startLine,
        side: "right",
        status: "open",
        comments: [{ externalId: "comment-1", body: "Why?", authorLogin: "x" }],
      },
    ];
    const wait = await caller().awaitResponse({ unitId: keep0.id });
    expect(wait.unitId).toBe(keep0.id);
    expect((await unitNamed("keep0")).status).toBe("waiting");
    // The next revision carries the wait as a copy keyed by the same code.
    const next = await publish("e1", new Map([[3, 2]]));
    const carried = await unitNamed("keep0");
    expect(carried.status).toBe("waiting");
    if (versioned) {
      // Read from versions, the first wait alone keeps the code waiting.
      const row = await rowNamed(next, "keep0");
      await db.delete(reviewWaits).where(eq(reviewWaits.unitId, row.id));
      expect((await unitNamed("keep0")).status).toBe("waiting");
    }
    const released = await caller().releaseReviewWaits({
      unitIds: [carried.id, carried.id],
    });
    expect(released.authorizedUnitIds).toEqual([carried.id]);
    expect(released.releasedUnitIds).toEqual([carried.id]);
    expect((await unitNamed("keep0")).status).toBe("pending");
    const remaining = await db
      .select({ id: reviewWaits.id })
      .from(reviewWaits)
      .where(eq(reviewWaits.pullRequestId, fixture.pullRequestId));
    // Read from rows, the earlier revision's wait stays on its own unit.
    expect(remaining).toHaveLength(versioned ? 0 : 1);
    await db
      .delete(reviewWaits)
      .where(eq(reviewWaits.pullRequestId, fixture.pullRequestId));
    branch.threads = [];
  });

  it("counts progress as the workspace reads it", async () => {
    const [snapshot] = await db
      .select({ id: reviewSnapshots.id })
      .from(reviewSnapshots)
      .where(eq(reviewSnapshots.pullRequestId, fixture.pullRequestId))
      .orderBy(reviewSnapshots.version)
      .then((rows) => rows.slice(-1));
    const { workspace } = await workspaceUnits();
    expect(workspace.snapshot?.id).toBe(snapshot?.id);
    const index = await caller().readerIndex({
      pullRequestId: fixture.pullRequestId,
    });
    expect(index.files.map(({ unitStates }) => unitStates.length)).toEqual(
      index.files.map(
        ({ path }) =>
          workspace.units.filter((unit) => unit.path === path).length,
      ),
    );
    const signed = workspace.units.filter(
      ({ status }) => status === "signed_off",
    ).length;
    const active = await db
      .select({ id: signOffs.id })
      .from(signOffs)
      .where(
        and(
          eq(signOffs.pullRequestId, fixture.pullRequestId),
          eq(signOffs.userId, fixture.userId),
          isNull(signOffs.invalidatedAt),
        ),
      );
    expect(signed).toBeGreaterThan(0);
    expect(active.length).toBeGreaterThanOrEqual(signed);
  });

  it("takes back a sign-off the code returned to, on a unit and on a file", async () => {
    const before = await workspaceUnits();
    const read5 = before.byName.get("read5");
    const file6 = before.workspace.files.find(
      ({ path }) => path === "src/m6/module.ts",
    );
    if (!read5 || !file6) throw new Error("expected read5 and src/m6");
    await caller().signOff({ unitId: read5.id, durationSeconds: 1 });
    await caller().signOffFile({
      snapshotFileId: file6.id,
      durationSeconds: 1,
    });
    await publish(
      "f1",
      new Map([
        [3, 2],
        [5, 1],
        [6, 1],
      ]),
    );
    await publish("g1", new Map([[3, 2]]));
    const returned = await workspaceUnits();
    const read5Back = returned.byName.get("read5");
    const read6Back = returned.byName.get("read6");
    const file6Back = returned.workspace.files.find(
      ({ path }) => path === "src/m6/module.ts",
    );
    if (!read5Back || !read6Back || !file6Back) {
      throw new Error("expected read5, read6 and src/m6");
    }
    const restored = versioned ? "signed_off" : "changed";
    expect(read5Back.status).toBe(restored);
    expect(read6Back.status).toBe(restored);

    const undone = await caller().unreview({ unitId: read5Back.id });
    expect(undone.unreviewed).toBe(versioned);
    const undoneFile = await caller().unreviewFile({
      snapshotFileId: file6Back.id,
    });
    expect(undoneFile.unreviewedUnitIds.includes(read6Back.id)).toBe(versioned);
    const after = await workspaceUnits();
    expect(after.byName.get("read5")?.status).toBe(
      versioned ? "pending" : "changed",
    );
    // Taking a file back withdraws every revision's sign-off of its units.
    expect(after.byName.get("read6")?.status).toBe("pending");
  });
});
