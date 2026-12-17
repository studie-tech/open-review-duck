import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  providerConnections,
  pullRequests,
  repositories,
  repositoryBranchMonitors,
  reviewSnapshots,
  signOffs,
  users,
  workspaces,
} from "@/drizzle/schema";
import { REPOSITORY_SYNC_PROGRESS } from "~/lib/repository-sync-progress";
import { db } from "~/server/db";
import { reviewStatsTransaction } from "~/server/review/experience";
import { withdrawSignOffs } from "~/server/review/sign-off";
import {
  loadSnapshotUnits,
  snapshotReviewCounts,
} from "~/server/review/snapshot-units";
import {
  insertSignOffs,
  PUBLISHED_UNIT_STORAGES,
  snapshotUnitRowCount,
  withPublishedUnitStorage,
} from "~/test/unit-storage";

const branch = vi.hoisted(() => ({
  sha: "",
  files: new Map<string, string>(),
  getBranch: vi.fn(),
  listRepositoryFiles: vi.fn(),
}));

vi.mock("~/server/providers/credentials", () => ({
  providerForConnection: async () => ({
    getBranch: branch.getBranch,
    listRepositoryFiles: branch.listRepositoryFiles,
    getFileContent: async (_repository: string, path: string) =>
      branch.files.get(path),
  }),
}));

const { syncRepositoryBranch } = await import("./sync");

const fixture = {
  userId: `repository-sync-${randomUUID()}`,
  workspaceId: randomUUID(),
  connectionId: randomUUID(),
  repositoryId: randomUUID(),
  pullRequestId: randomUUID(),
  monitorId: randomUUID(),
};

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

/** Points the provider at a new head holding the given number of modules. */
function commit(
  sha: string,
  count: number,
  revisions = new Map<number, number>(),
) {
  branch.sha = sha.padEnd(40, "0");
  branch.files = new Map(
    Array.from({ length: count }, (_value, index) => [
      `src/m${index}/module.ts`,
      moduleSource(index, revisions.get(index)),
    ]),
  );
}

/** Lists the branch snapshots, newest first. */
function snapshots() {
  return db.query.reviewSnapshots.findMany({
    where: eq(reviewSnapshots.pullRequestId, fixture.pullRequestId),
    orderBy: (snapshot, { desc }) => [desc(snapshot.version)],
  });
}

/**
 * Points the provider at a head and publishes it, unless the latest snapshot
 * already holds that head, so each scenario has its own predecessor.
 */
async function publishedHead(
  sha: string,
  count: number,
  revisions?: Map<number, number>,
) {
  commit(sha, count, revisions);
  const [latest] = await snapshots();
  if (latest?.headSha === branch.sha) return latest;
  await syncRepositoryBranch(db, fixture.monitorId);
  const [published] = await snapshots();
  if (!published) throw new Error("expected a published snapshot");
  return published;
}

beforeAll(async () => {
  branch.getBranch.mockImplementation(async () => ({
    sha: branch.sha,
    webUrl: "https://github.com/reviewduck/repository-sync/tree/main",
  }));
  branch.listRepositoryFiles.mockImplementation(async () => [
    ...branch.files.keys(),
  ]);
  await db.insert(users).values({ id: fixture.userId });
  await db.insert(workspaces).values({
    id: fixture.workspaceId,
    ownerId: fixture.userId,
    name: "Repository sync integration workspace",
    slug: `repository-sync-${randomUUID()}`,
  });
  await db.insert(providerConnections).values({
    id: fixture.connectionId,
    workspaceId: fixture.workspaceId,
    provider: "github",
    externalAccountId: `repository-sync-${randomUUID()}`,
    displayName: "Repository sync integration connection",
  });
  await db.insert(repositories).values({
    id: fixture.repositoryId,
    workspaceId: fixture.workspaceId,
    connectionId: fixture.connectionId,
    externalId: `repository-sync-${randomUUID()}`,
    owner: "reviewduck",
    name: "repository-sync",
    defaultBranch: "main",
    webUrl: "https://github.com/reviewduck/repository-sync",
  });
  await db.insert(pullRequests).values({
    id: fixture.pullRequestId,
    repositoryId: fixture.repositoryId,
    externalId: `repository-branch:${fixture.monitorId}`,
    number: 0,
    title: "Repository sync branch",
    authorLogin: "reviewduck",
    sourceBranch: "main",
    targetBranch: "main",
    headSha: "0".repeat(40),
    baseSha: "0".repeat(40),
    webUrl: "https://github.com/reviewduck/repository-sync/tree/main",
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
});

describe("repository branch synchronization", () => {
  it("keeps timers running while it analyzes a large tree", async () => {
    commit("a1", 160);
    const ticks: number[] = [];
    let analyzing = false;
    const result = await syncRepositoryBranch(db, fixture.monitorId, {
      onProgress: async (progress) => {
        if (progress === REPOSITORY_SYNC_PROGRESS.analyzing) {
          analyzing = true;
          setTimeout(() => {
            if (analyzing) ticks.push(progress);
          }, 0);
        }
        if (progress === REPOSITORY_SYNC_PROGRESS.storing) analyzing = false;
      },
    });

    expect(ticks).toHaveLength(1);
    expect(result).toEqual({
      pullRequestId: fixture.pullRequestId,
      snapshotId: expect.any(String),
      snapshotCreated: true,
      unitCount: expect.any(Number),
      headSha: branch.sha,
    });
    // A step result is stored by the durable world, so it stays a handful of
    // identifiers however large the branch is.
    expect(JSON.stringify(result).length).toBeLessThan(300);
  });

  it.each(PUBLISHED_UNIT_STORAGES)(
    "shows sign-offs of unchanged units on the next snapshot published with unitStorage %i",
    (storage) =>
      withPublishedUnitStorage(storage, async () => {
        await db.delete(signOffs).where(eq(signOffs.userId, fixture.userId));
        const published = await publishedHead(`a1${storage}`, 160);
        const signed = (
          await loadSnapshotUnits(db, { snapshotId: published.id })
        ).filter(({ kind }) => kind === "function");
        expect(signed.length).toBeGreaterThan(100);
        await insertSignOffs(
          signed.map((unit) => ({ unitId: unit.id, userId: fixture.userId })),
        );

        commit(`a2${storage}`, 160, new Map([[7, 1]]));
        const next = await syncRepositoryBranch(db, fixture.monitorId);

        expect(next.snapshotCreated).toBe(true);
        const [counts] = await snapshotReviewCounts(db, fixture.userId, [
          next.snapshotId,
        ]);
        expect(counts).toMatchObject({
          signed: signed.length - 1,
          carried: signed.length - 1,
          changed: 1,
        });
        const [changed] = await loadSnapshotUnits(
          db,
          { snapshotId: next.snapshotId },
          { names: ["read7"] },
        );
        expect(changed?.requiresReReview).toBe(true);
        // A snapshot with rows holds a copy of each sign-off it carried; one
        // stored as versions alone holds neither rows nor copies.
        const reviewer = await db
          .select({ id: signOffs.id })
          .from(signOffs)
          .where(eq(signOffs.userId, fixture.userId));
        const rows = await snapshotUnitRowCount(next.snapshotId);
        if (storage === 2) {
          expect(reviewer).toHaveLength(signed.length * 2 - 1);
          expect(rows).toBeGreaterThan(0);
        } else {
          expect(reviewer).toHaveLength(signed.length);
          expect(rows).toBe(0);
        }
      }),
  );

  it("resumes from the snapshot an earlier attempt of the same run published", async () => {
    const latest = await publishedHead("a2", 160, new Map([[7, 1]]));
    const before = await snapshots();
    branch.listRepositoryFiles.mockClear();

    // The run began before its earlier attempt published, and it was forced,
    // so only the publication record keeps it from reading the tree again.
    const resumed = await syncRepositoryBranch(db, fixture.monitorId, {
      force: true,
      publishedSince: new Date(latest.createdAt.getTime() - 60_000),
    });

    expect(resumed).toEqual({
      pullRequestId: fixture.pullRequestId,
      snapshotId: latest.id,
      snapshotCreated: true,
      unitCount: expect.any(Number),
      headSha: latest.headSha,
    });
    expect(resumed.unitCount).toBeGreaterThan(300);
    expect(branch.listRepositoryFiles).not.toHaveBeenCalled();
    expect(await snapshots()).toHaveLength(before.length);
  });

  it("captures a head pushed after the snapshot published since the run began", async () => {
    const latest = await publishedHead("a2", 160, new Map([[7, 1]]));
    const before = await snapshots();
    commit("a3", 160, new Map([[9, 1]]));

    const captured = await syncRepositoryBranch(db, fixture.monitorId, {
      publishedSince: new Date(latest.createdAt.getTime() - 60_000),
    });

    expect(captured.snapshotCreated).toBe(true);
    expect(captured.snapshotId).not.toBe(latest.id);
    expect(captured.headSha).toBe(branch.sha);
    expect(await snapshots()).toHaveLength(before.length + 1);
  });

  it("reads the branch again for a forced run that has not published yet", async () => {
    const latest = await publishedHead("a3", 160, new Map([[9, 1]]));
    const before = await snapshots();

    const forced = await syncRepositoryBranch(db, fixture.monitorId, {
      force: true,
      publishedSince: new Date(latest.createdAt.getTime() + 1_000),
    });

    expect(forced.snapshotCreated).toBe(true);
    expect(forced.snapshotId).not.toBe(latest.id);
    expect(await snapshots()).toHaveLength(before.length + 1);
  });

  it("does not show a sign-off taken back while the next snapshot was analyzed", async () => {
    const published = await publishedHead("b1", 40);
    const [unit] = await loadSnapshotUnits(
      db,
      { snapshotId: published.id },
      { names: ["read3"] },
    );
    if (!unit) throw new Error("expected the read3 unit");
    await db.delete(signOffs).where(eq(signOffs.userId, fixture.userId));
    await insertSignOffs([{ unitId: unit.id, userId: fixture.userId }]);

    commit("b2", 40, new Map([[9, 1]]));
    const next = await syncRepositoryBranch(db, fixture.monitorId, {
      onProgress: async (progress) => {
        if (progress !== REPOSITORY_SYNC_PROGRESS.saving) return;
        await reviewStatsTransaction(db, fixture.userId, (tx) =>
          withdrawSignOffs(tx, fixture.userId, [unit.id]),
        );
      },
    });

    expect(next.snapshotCreated).toBe(true);
    const [counts] = await snapshotReviewCounts(db, fixture.userId, [
      next.snapshotId,
    ]);
    expect(counts?.signed).toBe(0);
  });
});
