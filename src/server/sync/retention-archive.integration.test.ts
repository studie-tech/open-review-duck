import { randomUUID } from "node:crypto";
import { and, eq, isNotNull } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  aiJobs,
  providerConnections,
  pullRequests,
  repositories,
  repositoryBranchMonitors,
  reviewComments,
  reviewSnapshots,
  reviewUnitVersions,
  signOffs,
  users,
  workspaceMembers,
  workspaces,
} from "@/drizzle/schema";
import { db } from "~/server/db";
import { insertSignOffs, insertUnits } from "~/test/unit-storage";
import {
  forgetStalledSnapshotDeletions,
  pruneExpiredReviewSnapshots,
  pruneUnlistedUnitVersions,
} from "./retention";
import {
  latestPublishedSnapshot,
  nextSnapshotVersion,
} from "./snapshot-versions";

const fixture = {
  userId: `archive-${randomUUID()}`,
  workspaceId: randomUUID(),
  connectionId: randomUUID(),
  repositoryId: randomUUID(),
};

/** Returns a timestamp the given number of days before the fixture run. */
const daysAgo = (days: number) => new Date(Date.now() - days * 86_400_000);

interface PullRequestSpec {
  state: "open" | "merged" | "closed";
  /** Days since the pull request last changed. */
  idleDays: number;
  /** Days since each snapshot was created, oldest first. */
  snapshotDays: number[];
}

/**
 * Seeds one pull request with snapshots of three reviewable units, the newest
 * of which the fixture reviewer signed off two, and returns its ids.
 */
async function seedPullRequest(spec: PullRequestSpec) {
  const pullRequestId = randomUUID();
  const number = Math.floor(Math.random() * 1_000_000) + 1;
  await db.insert(pullRequests).values({
    id: pullRequestId,
    repositoryId: fixture.repositoryId,
    externalId: `pull-request-${randomUUID()}`,
    number,
    title: `Archive pull request ${number}`,
    authorLogin: "reviewduck",
    sourceBranch: "feature",
    targetBranch: "main",
    headSha: "a".repeat(40),
    baseSha: "b".repeat(40),
    webUrl: `https://github.com/reviewduck/archive/pull/${number}`,
    state: spec.state,
  });
  const snapshotIds: string[] = [];
  let unitIds: string[] = [];
  for (const [index, days] of spec.snapshotDays.entries()) {
    const id = randomUUID();
    snapshotIds.push(id);
    await db.insert(reviewSnapshots).values({
      id,
      pullRequestId,
      headSha: String(index).repeat(40).slice(0, 40),
      baseSha: "b".repeat(40),
      version: index + 1,
      createdAt: daysAgo(days),
    });
    const units = await insertUnits(
      ["alpha", "beta", "gamma"].map((key, reviewOrder) => ({
        id: randomUUID(),
        snapshotId: id,
        stableKey: key,
        path: "src/archive.ts",
        language: "typescript",
        kind: "function" as const,
        name: key,
        startLine: reviewOrder * 10 + 1,
        endLine: reviewOrder * 10 + 5,
        contentHash: `${key}-${index}`,
        semanticHash: `${key}-${index}`,
        reviewOrder,
      })),
    );
    unitIds = units.map(({ id }) => id);
  }
  await insertSignOffs(
    unitIds.slice(0, 2).map((unitId) => ({
      unitId,
      userId: fixture.userId,
      signedOffAt: daysAgo(spec.snapshotDays.at(-1) ?? 0),
    })),
  );
  // The pull request's last change is set after seeding, which touches it.
  await db
    .update(pullRequests)
    .set({ updatedAt: daysAgo(spec.idleDays) })
    .where(eq(pullRequests.id, pullRequestId));
  return { pullRequestId, snapshotIds, unitIds };
}

/** Sweeps retention for the fixture repository until it has nothing left. */
async function sweep() {
  for (let pass = 0; pass < 20; pass++) {
    const { more } = await pruneExpiredReviewSnapshots(
      db,
      fixture.repositoryId,
      Date.now() + 60_000,
    );
    if (!more) return;
  }
}

/** Returns the published snapshot ids of a pull request. */
async function published(pullRequestId: string) {
  const rows = await db
    .select({ id: reviewSnapshots.id, version: reviewSnapshots.version })
    .from(reviewSnapshots)
    .where(eq(reviewSnapshots.pullRequestId, pullRequestId));
  return rows.filter(({ version }) => version > 0).map(({ id }) => id);
}

beforeAll(async () => {
  await db.insert(users).values({ id: fixture.userId });
  await db.insert(workspaces).values({
    id: fixture.workspaceId,
    ownerId: fixture.userId,
    name: "Archive workspace",
    slug: `archive-${randomUUID()}`,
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
    externalAccountId: "archive-account",
    displayName: "Archive connection",
  });
  await db.insert(repositories).values({
    id: fixture.repositoryId,
    workspaceId: fixture.workspaceId,
    connectionId: fixture.connectionId,
    externalId: `repository-${randomUUID()}`,
    owner: "reviewduck",
    name: "archive",
    defaultBranch: "main",
    webUrl: "https://github.com/reviewduck/archive",
    sourceRetentionDays: 30,
    sourceRetentionSnapshots: 2,
  });
});

beforeEach(async () => {
  forgetStalledSnapshotDeletions();
  await db
    .delete(pullRequests)
    .where(eq(pullRequests.repositoryId, fixture.repositoryId));
});

afterAll(async () => {
  await db.delete(workspaces).where(eq(workspaces.id, fixture.workspaceId));
  await db.delete(users).where(eq(users.id, fixture.userId));
});

describe("archiving ended pull requests", () => {
  it("deletes every snapshot of a long-idle merged pull request and keeps its history", async () => {
    const { pullRequestId } = await seedPullRequest({
      state: "merged",
      idleDays: 20,
      snapshotDays: [25, 22, 21],
    });
    const [before] = await db
      .select({ updatedAt: pullRequests.updatedAt })
      .from(pullRequests)
      .where(eq(pullRequests.id, pullRequestId));

    await sweep();

    expect(await published(pullRequestId)).toEqual([]);
    const [after] = await db
      .select({
        updatedAt: pullRequests.updatedAt,
        archivedAt: pullRequests.archivedAt,
      })
      .from(pullRequests)
      .where(eq(pullRequests.id, pullRequestId));
    expect(after?.updatedAt).toEqual(before?.updatedAt);
    expect(after?.archivedAt).toBeInstanceOf(Date);
    const kept = await db
      .select({ id: signOffs.id })
      .from(signOffs)
      .where(eq(signOffs.pullRequestId, pullRequestId));
    expect(kept).toHaveLength(2);

    await pruneUnlistedUnitVersions(db, Date.now() + 60_000, {
      createdBefore: new Date(Date.now() + 60_000),
      pullRequestIds: [pullRequestId],
      idleRatio: 0,
    });
    const versions = await db
      .select({ id: reviewUnitVersions.id })
      .from(reviewUnitVersions)
      .where(eq(reviewUnitVersions.pullRequestId, pullRequestId));
    expect(versions).toEqual([]);
  });

  it("archives a closed pull request too", async () => {
    const { pullRequestId } = await seedPullRequest({
      state: "closed",
      idleDays: 15,
      snapshotDays: [15],
    });
    await sweep();
    expect(await published(pullRequestId)).toEqual([]);
  });

  it("keeps the newest snapshot of a pull request that is open, recently active or recently rebuilt", async () => {
    const open = await seedPullRequest({
      state: "open",
      idleDays: 40,
      snapshotDays: [40],
    });
    const active = await seedPullRequest({
      state: "merged",
      idleDays: 3,
      snapshotDays: [20],
    });
    const rebuilt = await seedPullRequest({
      state: "merged",
      idleDays: 30,
      snapshotDays: [2],
    });

    await sweep();

    expect(await published(open.pullRequestId)).toEqual(open.snapshotIds);
    expect(await published(active.pullRequestId)).toEqual(active.snapshotIds);
    expect(await published(rebuilt.pullRequestId)).toEqual(rebuilt.snapshotIds);
    const archived = await db
      .select({ id: pullRequests.id })
      .from(pullRequests)
      .where(
        and(
          eq(pullRequests.repositoryId, fixture.repositoryId),
          isNotNull(pullRequests.archivedAt),
        ),
      );
    expect(archived).toEqual([]);
  });

  it("keeps the review of a pull request an AI job ran on", async () => {
    const { pullRequestId, snapshotIds } = await seedPullRequest({
      state: "merged",
      idleDays: 30,
      snapshotDays: [30],
    });
    await db.insert(aiJobs).values({
      workspaceId: fixture.workspaceId,
      pullRequestId,
      snapshotId: snapshotIds[0] as string,
      userId: fixture.userId,
      kind: "explain",
    });

    await sweep();

    expect(await published(pullRequestId)).toEqual(snapshotIds);
  });

  it("keeps the review of a monitored repository branch", async () => {
    const { pullRequestId, snapshotIds } = await seedPullRequest({
      state: "closed",
      idleDays: 30,
      snapshotDays: [30],
    });
    await db.insert(repositoryBranchMonitors).values({
      workspaceId: fixture.workspaceId,
      repositoryId: fixture.repositoryId,
      pullRequestId,
      branch: "release",
      createdBy: fixture.userId,
    });

    await sweep();

    expect(await published(pullRequestId)).toEqual(snapshotIds);
  });

  it("keeps the review of a pull request with a comment on its code", async () => {
    const { pullRequestId, snapshotIds, unitIds } = await seedPullRequest({
      state: "merged",
      idleDays: 30,
      snapshotDays: [30],
    });
    await db.insert(reviewComments).values({
      pullRequestId,
      unitVersionId: unitIds[0],
      userId: fixture.userId,
      source: "user",
      body: "Why does this retry forever?",
      line: 2,
    });

    await sweep();

    expect(await published(pullRequestId)).toEqual(snapshotIds);
  });
});

describe("snapshot versions after archiving", () => {
  it("rebuilds above a snapshot retention is still deleting", async () => {
    const { pullRequestId, snapshotIds } = await seedPullRequest({
      state: "merged",
      idleDays: 30,
      snapshotDays: [31, 30],
    });
    // The newest snapshot retired and not yet deleted: version 2 is now -2.
    await db
      .update(reviewSnapshots)
      .set({ version: -2 })
      .where(eq(reviewSnapshots.id, snapshotIds[1] as string));

    expect(await latestPublishedSnapshot(db, pullRequestId)).toMatchObject({
      id: snapshotIds[0],
      version: 1,
    });
    await db
      .update(reviewSnapshots)
      .set({ version: -1 })
      .where(eq(reviewSnapshots.id, snapshotIds[0] as string));
    expect(await latestPublishedSnapshot(db, pullRequestId)).toBeUndefined();
    expect(await nextSnapshotVersion(db, pullRequestId)).toBe(3);
  });

  it("numbers the first snapshot one", async () => {
    expect(await nextSnapshotVersion(db, randomUUID())).toBe(1);
  });
});
