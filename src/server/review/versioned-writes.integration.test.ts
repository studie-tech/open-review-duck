import { randomUUID } from "node:crypto";
import { and, eq, isNull } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  aiJobs,
  aiPreferences,
  localAiConfigurations,
  providerConnections,
  pullRequests,
  repositories,
  repositoryBranchMonitors,
  reviewComments,
  reviewSessions,
  reviewUnitVersions,
  reviewWaits,
  signOffs,
  users,
  workspaceMembers,
  workspaces,
} from "@/drizzle/schema";
import { db } from "~/server/db";

const branch = vi.hoisted(() => ({
  sha: "",
  files: new Map<string, string>(),
  threads: [] as unknown[],
}));

vi.mock("~/server/providers/credentials", () => ({
  providerForConnection: async () => ({
    getBranch: async () => ({
      sha: branch.sha,
      webUrl: "https://github.com/reviewduck/versioned-writes/tree/main",
    }),
    listRepositoryFiles: async () => [...branch.files.keys()],
    getFileContent: async (_repository: string, path: string) =>
      branch.files.get(path),
    listInlineCommentThreads: async () => branch.threads,
    publishInlineComment: async () => ({
      externalId: `thread-${randomUUID()}`,
    }),
    replyToInlineThread: async () => ({
      externalId: `reply-${randomUUID()}`,
    }),
  }),
}));
vi.mock("~/server/deployment", () => ({ isLocalDeployment: () => true }));
vi.mock("~/server/workflows/service", async (importOriginal) => ({
  ...(await importOriginal<typeof import("~/server/workflows/service")>()),
  startPullRequestSync: async () => ({}),
}));

const { syncRepositoryBranch } = await import("~/server/repo-reviews/sync");
const { createCallerFactory } = await import("~/server/api/trpc");
const { reviewRouter } = await import("~/server/api/routers/review");
const { createAiJob } = await import("~/server/ai/service");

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

describe("review state written by its code", () => {
  const fixture = {
    userId: `versioned-writes-${randomUUID()}`,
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
  let latest = "";

  /** Points the provider at a new head and publishes it. */
  async function publish(sha: string, revisions = new Map<number, number>()) {
    // Analysis is cached by commit, so these heads are named apart from
    // other suites' heads.
    branch.sha = `w${sha}`.padEnd(40, "0");
    branch.files = new Map(
      Array.from({ length: MODULES }, (_value, index) => [
        `src/m${index}/module.ts`,
        moduleSource(index, revisions.get(index)),
      ]),
    );
    latest = (await syncRepositoryBranch(db, fixture.monitorId)).snapshotId;
    return latest;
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

  /** Reads the version a workspace unit names by its id. */
  async function versionOf(unit: { id: string }) {
    const version = await db.query.reviewUnitVersions.findFirst({
      where: eq(reviewUnitVersions.id, unit.id),
    });
    if (!version) throw new Error(`expected the version ${unit.id}`);
    return version;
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

  /**
   * Points the reviewer's sign-offs on one stable key at another version,
   * which a write by code must not depend on.
   */
  async function moveSignOffsOn(stableKey: string, unitVersionId: string) {
    await db
      .update(signOffs)
      .set({ unitVersionId })
      .where(
        and(
          eq(signOffs.pullRequestId, fixture.pullRequestId),
          eq(signOffs.userId, fixture.userId),
          eq(signOffs.stableKey, stableKey),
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

  beforeAll(async () => {
    await db.insert(users).values({ id: fixture.userId });
    await db.insert(workspaces).values({
      id: fixture.workspaceId,
      ownerId: fixture.userId,
      name: "Versioned writes workspace",
      slug: `versioned-writes-${randomUUID()}`,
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
      externalAccountId: `versioned-writes-${randomUUID()}`,
      displayName: "Versioned writes connection",
    });
    await db.insert(repositories).values({
      id: fixture.repositoryId,
      workspaceId: fixture.workspaceId,
      connectionId: fixture.connectionId,
      externalId: `versioned-writes-${randomUUID()}`,
      owner: "reviewduck",
      name: "versioned-writes",
      defaultBranch: "main",
      webUrl: "https://github.com/reviewduck/versioned-writes",
    });
    await db.insert(pullRequests).values({
      id: fixture.pullRequestId,
      repositoryId: fixture.repositoryId,
      externalId: `repository-branch:${fixture.monitorId}`,
      number: 0,
      title: "Versioned writes branch",
      authorLogin: "reviewduck",
      sourceBranch: "main",
      targetBranch: "main",
      headSha: "0".repeat(40),
      baseSha: "0".repeat(40),
      webUrl: "https://github.com/reviewduck/versioned-writes/tree/main",
    });
    await db.insert(repositoryBranchMonitors).values({
      id: fixture.monitorId,
      workspaceId: fixture.workspaceId,
      repositoryId: fixture.repositoryId,
      pullRequestId: fixture.pullRequestId,
      branch: "main",
      createdBy: fixture.userId,
    });
    await db.insert(aiPreferences).values({
      workspaceId: fixture.workspaceId,
      selectedModel: "local-model",
    });
    await db.insert(localAiConfigurations).values({
      workspaceId: fixture.workspaceId,
      provider: "openai-compatible",
      model: "local-model",
      encryptedConfiguration: "unused",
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

  it("writes a sign-off by its code on the unit's version", async () => {
    const keep1 = await unitNamed("keep1");
    await caller().signOff({ unitId: keep1.id, durationSeconds: 1 });
    const version = await versionOf(keep1);
    const [signOff, ...others] = await activeSignOffsOn(version.stableKey);
    expect(others).toEqual([]);
    expect(signOff).toMatchObject({
      unitVersionId: keep1.id,
      pullRequestId: fixture.pullRequestId,
      stableKey: version.stableKey,
      semanticHash: version.semanticHash,
    });

    // Signing the same code off again adds nothing, whichever version the
    // earlier review names.
    await moveSignOffsOn(version.stableKey, (await unitNamed("keep7")).id);
    await caller().signOff({ unitId: keep1.id, durationSeconds: 1 });
    expect(await activeSignOffsOn(version.stableKey)).toHaveLength(1);
  });

  it("takes a sign-off back by its code whichever version it names", async () => {
    const keep2 = await unitNamed("keep2");
    await caller().signOff({ unitId: keep2.id, durationSeconds: 1 });
    await moveSignOffsOn(keep2.stableKey, (await unitNamed("read7")).id);
    expect((await unitNamed("keep2")).status).toBe("signed_off");
    expect((await caller().unreview({ unitId: keep2.id })).unreviewed).toBe(
      true,
    );
    expect((await unitNamed("keep2")).status).toBe("pending");
    expect(await activeSignOffsOn(keep2.stableKey)).toEqual([]);
  });

  it("signs off and takes back a file by its units' codes", async () => {
    const { workspace } = await workspaceUnits();
    const file = workspace.files.find(
      ({ path }) => path === "src/m3/module.ts",
    );
    if (!file) throw new Error("expected src/m3/module.ts");
    const signed = await caller().signOffFile({
      snapshotFileId: file.id,
      durationSeconds: 2,
    });
    expect(signed.signedUnitIds).toHaveLength(2);
    for (const name of ["read3", "keep3"]) {
      const unit = await unitNamed(name);
      const [signOff] = await activeSignOffsOn(unit.stableKey);
      expect(signOff).toMatchObject({
        unitVersionId: unit.id,
        pullRequestId: fixture.pullRequestId,
      });
    }
    // A review naming another version is still a review of the file's code.
    await moveSignOffsOn(
      (await unitNamed("read3")).stableKey,
      (await unitNamed("read6")).id,
    );
    const undone = await caller().unreviewFile({ snapshotFileId: file.id });
    expect([...undone.unreviewedUnitIds].sort()).toEqual(
      [...signed.signedUnitIds].sort(),
    );
    for (const name of ["read3", "keep3"]) {
      expect((await unitNamed(name)).status).toBe("pending");
    }
  });

  it("restores a sign-off when the code returns to what was signed", async () => {
    const read4 = await unitNamed("read4");
    await caller().signOff({ unitId: read4.id, durationSeconds: 1 });
    await publish("b1", new Map([[4, 1]]));
    expect((await unitNamed("read4")).status).toBe("changed");
    // A review of the changed code names the changed version and is kept
    // apart from the review of the code before it.
    const changed = await unitNamed("read4");
    await caller().signOff({ unitId: changed.id, durationSeconds: 1 });
    const { stableKey } = changed;
    expect(await activeSignOffsOn(stableKey)).toHaveLength(2);

    await publish("c1");
    const returned = await unitNamed("read4");
    expect(returned.status).toBe("signed_off");
    // Taking the returned code's review back leaves the review of the
    // code in between, which the returned code has changed since.
    expect((await caller().unreview({ unitId: returned.id })).unreviewed).toBe(
      true,
    );
    expect(await activeSignOffsOn(stableKey)).toHaveLength(1);
    expect(await unitNamed("read4")).toMatchObject({
      status: "changed",
      changedSinceSignOff: true,
    });
  });

  it("takes back every sign-off of the pull request on a reset", async () => {
    const keep5 = await unitNamed("keep5");
    await caller().signOff({ unitId: keep5.id, durationSeconds: 1 });
    await moveSignOffsOn(keep5.stableKey, (await unitNamed("read5")).id);
    const reset = await caller().reset({
      pullRequestId: fixture.pullRequestId,
    });
    expect(reset.invalidated).toBeGreaterThan(0);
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
    expect(active).toEqual([]);
    for (const unit of (await workspaceUnits()).workspace.units) {
      expect(unit.status).not.toBe("signed_off");
    }
  });

  it("waits on a unit's code and releases it", async () => {
    const keep0 = await unitNamed("keep0");
    await caller().signOff({ unitId: keep0.id, durationSeconds: 1 });
    threadOn(keep0, "keep0");
    const wait = await caller().awaitResponse({ unitId: keep0.id });
    expect(wait.unitId).toBe(keep0.id);
    expect((await unitNamed("keep0")).status).toBe("waiting");
    const version = await versionOf(keep0);
    // Waiting takes the review of the code back.
    expect(await activeSignOffsOn(version.stableKey)).toEqual([]);
    const [stored, ...others] = await db
      .select()
      .from(reviewWaits)
      .where(eq(reviewWaits.userId, fixture.userId));
    expect(others).toEqual([]);
    expect(stored).toMatchObject({
      pullRequestId: fixture.pullRequestId,
      stableKey: version.stableKey,
      contentHash: version.contentHash,
    });
    // Waiting again keeps one wait.
    await caller().awaitResponse({ unitId: keep0.id });
    expect(
      await db
        .select({ id: reviewWaits.id })
        .from(reviewWaits)
        .where(eq(reviewWaits.userId, fixture.userId)),
    ).toHaveLength(1);
    const released = await caller().releaseReviewWaits({
      unitIds: [keep0.id],
    });
    expect(released.releasedUnitIds).toEqual([keep0.id]);
    expect((await unitNamed("keep0")).status).toBe("pending");
    expect(
      await db
        .select({ id: reviewWaits.id })
        .from(reviewWaits)
        .where(eq(reviewWaits.userId, fixture.userId)),
    ).toEqual([]);
    branch.threads = [];
  });

  it("records comments and replies on the unit's version", async () => {
    const keep6 = await unitNamed("keep6");
    const published = await caller().publishComment({
      unitId: keep6.id,
      line: keep6.startLine,
      body: "Why double?",
    });
    expect(published.unitId).toBe(keep6.id);
    const [comment] = await db
      .select()
      .from(reviewComments)
      .where(eq(reviewComments.pullRequestId, fixture.pullRequestId));
    expect(comment).toMatchObject({
      unitVersionId: keep6.id,
      path: keep6.path,
      status: "published",
    });

    // A retry of the same comment on the next revision of the same code is
    // the same publication.
    await publish("d1", new Map([[4, 2]]));
    const carried = await unitNamed("keep6");
    const retried = await caller().publishComment({
      unitId: carried.id,
      line: carried.startLine,
      body: "Why double?",
    });
    expect(retried.id).toBe(published.id);

    const threadExternalId = comment?.providerExternalId ?? "";
    branch.threads = [
      {
        externalId: threadExternalId,
        path: carried.path,
        line: carried.startLine,
        side: "right",
        status: "open",
        comments: [
          {
            externalId: `${threadExternalId}-first`,
            body: "Why double?",
            authorLogin: "x",
          },
        ],
      },
    ];
    await caller().replyToThread({
      unitId: carried.id,
      threadExternalId,
      body: "Because it doubles.",
    });
    const [reply] = await db
      .select()
      .from(reviewComments)
      .where(
        and(
          eq(reviewComments.pullRequestId, fixture.pullRequestId),
          eq(reviewComments.body, "Because it doubles."),
        ),
      );
    expect(reply).toMatchObject({
      unitVersionId: carried.id,
      status: "published",
    });
    branch.threads = [];
  });

  it("starts an AI job about a unit's code and reuses it for the same code", async () => {
    const keep7 = await unitNamed("keep7");
    const job = await createAiJob(db, {
      pullRequestId: fixture.pullRequestId,
      unitId: keep7.id,
      kind: "explain",
      userId: fixture.userId,
      subscribed: false,
    });
    expect(job).toMatchObject({ unitVersionId: keep7.id, snapshotId: latest });
    const again = await createAiJob(db, {
      pullRequestId: fixture.pullRequestId,
      unitId: keep7.id,
      kind: "explain",
      userId: fixture.userId,
      subscribed: false,
    });
    expect(again.id).toBe(job.id);
    // A job about no unit is not a job about this one.
    const pullRequestJobs = await db
      .select({ id: aiJobs.id })
      .from(aiJobs)
      .where(
        and(
          eq(aiJobs.pullRequestId, fixture.pullRequestId),
          isNull(aiJobs.unitVersionId),
        ),
      );
    expect(pullRequestJobs).toEqual([]);
    await expect(
      createAiJob(db, {
        pullRequestId: fixture.pullRequestId,
        unitId: randomUUID(),
        kind: "explain",
        userId: fixture.userId,
        subscribed: false,
      }),
    ).rejects.toThrow("No review context found");
  });

  it("credits a sign-off to the revision the reviewer signed it off on", async () => {
    const session = await caller().beginSession({
      pullRequestId: fixture.pullRequestId,
    });
    if (!session) throw new Error("expected a review session");
    const { workspace, byName } = await workspaceUnits();
    const read5 = byName.get("read5");
    const read6 = byName.get("read6");
    const file6 = workspace.files.find(
      ({ path }) => path === "src/m6/module.ts",
    );
    if (!read5 || !read6 || !file6) {
      throw new Error("expected read5, read6 and src/m6");
    }
    // The next revision holds the same code, and the one after changes it,
    // while a tab still shows the first.
    await publish("e1", new Map([[4, 2]]));
    await publish(
      "f1",
      new Map([
        [4, 2],
        [5, 1],
        [6, 1],
      ]),
    );

    await caller().signOff({
      unitId: read5.id,
      durationSeconds: 1,
      sessionId: session.id,
    });
    expect(await activeSignOffsOn(read5.stableKey)).toEqual([
      expect.objectContaining({ unitVersionId: read5.id }),
    ]);
    const credited = await db.query.reviewSessions.findFirst({
      where: eq(reviewSessions.id, session.id),
    });
    expect(credited?.reviewedUnits).toBe(1);

    await caller().signOffFile({
      snapshotFileId: file6.id,
      durationSeconds: 2,
      sessionId: session.id,
    });
    expect(await activeSignOffsOn(read6.stableKey)).toEqual([
      expect.objectContaining({ unitVersionId: read6.id }),
    ]);
  });
});
