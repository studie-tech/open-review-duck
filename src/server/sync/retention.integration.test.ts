import { randomUUID } from "node:crypto";
import { asc, eq, inArray, sql } from "drizzle-orm";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import {
  providerConnections,
  pullRequests,
  repositories,
  reviewSnapshots,
  users,
  workspaces,
} from "@/drizzle/schema";
import { db } from "~/server/db";
import { pruneExpiredReviewSnapshots } from "./retention";

const fixture = {
  userId: `integration-${randomUUID()}`,
  workspaceId: randomUUID(),
  connectionId: randomUUID(),
  repositoryId: randomUUID(),
  retainedPullRequestId: randomUUID(),
  agedPullRequestId: randomUUID(),
  countedPullRequestId: randomUUID(),
  singlePullRequestId: randomUUID(),
};

/** Returns a timestamp the given number of days before the fixture run. */
const daysAgo = (days: number) => new Date(Date.now() - days * 86_400_000);

/** Builds the columns a snapshot needs beyond its identity and ordering. */
const snapshot = (pullRequestId: string, version: number, createdAt: Date) => ({
  id: randomUUID(),
  pullRequestId,
  headSha: "a".repeat(40),
  baseSha: "b".repeat(40),
  version,
  createdAt,
});

/** Builds the columns a pull request needs beyond its identity. */
const pullRequest = (id: string, number: number) => ({
  id,
  repositoryId: fixture.repositoryId,
  externalId: `pull-request-${randomUUID()}`,
  number,
  title: `Integration pull request ${number}`,
  authorLogin: "reviewduck",
  sourceBranch: "feature",
  targetBranch: "main",
  headSha: "a".repeat(40),
  baseSha: "b".repeat(40),
  webUrl: `https://github.com/reviewduck/integration/pull/${number}`,
});

beforeAll(async () => {
  await db.insert(users).values({ id: fixture.userId });
  await db.insert(workspaces).values({
    id: fixture.workspaceId,
    ownerId: fixture.userId,
    name: "Integration workspace",
    slug: `integration-${randomUUID()}`,
  });
  await db.insert(providerConnections).values({
    id: fixture.connectionId,
    workspaceId: fixture.workspaceId,
    provider: "github",
    externalAccountId: "integration-account",
    displayName: "Integration connection",
  });
  await db.insert(repositories).values({
    id: fixture.repositoryId,
    workspaceId: fixture.workspaceId,
    connectionId: fixture.connectionId,
    externalId: `repository-${randomUUID()}`,
    owner: "reviewduck",
    name: "integration",
    defaultBranch: "main",
    webUrl: "https://github.com/reviewduck/integration",
    sourceRetentionDays: 30,
    sourceRetentionSnapshots: 2,
  });
  await db
    .insert(pullRequests)
    .values([
      pullRequest(fixture.retainedPullRequestId, 1),
      pullRequest(fixture.agedPullRequestId, 2),
      pullRequest(fixture.countedPullRequestId, 3),
      pullRequest(fixture.singlePullRequestId, 4),
    ]);
});

beforeEach(async () => {
  await db
    .delete(reviewSnapshots)
    .where(
      inArray(reviewSnapshots.pullRequestId, [
        fixture.retainedPullRequestId,
        fixture.agedPullRequestId,
        fixture.countedPullRequestId,
        fixture.singlePullRequestId,
      ]),
    );
  await db
    .insert(reviewSnapshots)
    .values([
      snapshot(fixture.retainedPullRequestId, 1, daysAgo(3)),
      snapshot(fixture.retainedPullRequestId, 2, daysAgo(1)),
      snapshot(fixture.agedPullRequestId, 1, daysAgo(40)),
      snapshot(fixture.agedPullRequestId, 2, daysAgo(1)),
      snapshot(fixture.countedPullRequestId, 1, daysAgo(4)),
      snapshot(fixture.countedPullRequestId, 2, daysAgo(3)),
      snapshot(fixture.countedPullRequestId, 3, daysAgo(2)),
      snapshot(fixture.countedPullRequestId, 4, daysAgo(1)),
      snapshot(fixture.singlePullRequestId, 1, daysAgo(60)),
    ]);
});

afterEach(() => {
  vi.restoreAllMocks();
});

afterAll(async () => {
  await db.delete(users).where(eq(users.id, fixture.userId));
});

/** Returns the surviving snapshot versions of one pull request. */
async function survivingVersions(pullRequestId: string) {
  const rows = await db
    .select({ version: reviewSnapshots.version })
    .from(reviewSnapshots)
    .where(eq(reviewSnapshots.pullRequestId, pullRequestId))
    .orderBy(asc(reviewSnapshots.version));
  return rows.map(({ version }) => version);
}

describe("pruneExpiredReviewSnapshots", () => {
  it("prunes past both boundaries one snapshot per transaction", async () => {
    const transaction = vi.spyOn(db, "transaction");

    expect(await pruneExpiredReviewSnapshots(db, fixture.repositoryId)).toEqual(
      3,
    );

    expect(await survivingVersions(fixture.retainedPullRequestId)).toEqual([
      1, 2,
    ]);
    expect(await survivingVersions(fixture.agedPullRequestId)).toEqual([2]);
    expect(await survivingVersions(fixture.countedPullRequestId)).toEqual([
      3, 4,
    ]);
    expect(await survivingVersions(fixture.singlePullRequestId)).toEqual([1]);
    expect(transaction).toHaveBeenCalledTimes(3);
  });

  it("opens no transaction for pull requests that cannot lose a snapshot", async () => {
    await pruneExpiredReviewSnapshots(db, fixture.repositoryId);
    const transaction = vi.spyOn(db, "transaction");

    // The newest snapshot is always kept, so a pull request whose only
    // snapshot is old has nothing to prune.
    expect(await pruneExpiredReviewSnapshots(db, fixture.repositoryId)).toBe(0);
    expect(transaction).not.toHaveBeenCalled();
  });

  it("stops cleanly with a partial count when the deadline cancels a statement", async () => {
    let releaseLock!: () => void;
    const lockReleased = new Promise<void>((resolve) => {
      releaseLock = resolve;
    });
    let lockHeld!: () => void;
    const holding = new Promise<void>((resolve) => {
      lockHeld = resolve;
    });
    const contender = db.transaction(async (tx) => {
      await tx.execute(
        sql`select pg_advisory_xact_lock(hashtext(${`${fixture.repositoryId}:1`})), pg_advisory_xact_lock(hashtext(${`${fixture.repositoryId}:2`})), pg_advisory_xact_lock(hashtext(${`${fixture.repositoryId}:3`}))`,
      );
      lockHeld();
      await lockReleased;
    });
    await holding;
    try {
      await expect(
        pruneExpiredReviewSnapshots(db, fixture.repositoryId, Date.now() + 500),
      ).resolves.toBe(0);
    } finally {
      releaseLock();
      await contender;
    }
    expect(await survivingVersions(fixture.agedPullRequestId)).toEqual([1, 2]);
    expect(await survivingVersions(fixture.countedPullRequestId)).toEqual([
      1, 2, 3, 4,
    ]);
  });
});
