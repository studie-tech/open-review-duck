import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  providerConnections,
  pullRequests,
  repositories,
  reviewSnapshots,
  signOffs,
  users,
  workspaceMembers,
  workspaces,
} from "@/drizzle/schema";
import { db } from "~/server/db";
import { insertUnits, insertWait } from "~/test/unit-storage";
import { reviewStatsTransaction } from "./experience";
import { persistSignOffs } from "./sign-off";

const fixture = {
  userId: `sign-off-${randomUUID()}`,
  outsiderId: `sign-off-outsider-${randomUUID()}`,
  workspaceId: randomUUID(),
  connectionId: randomUUID(),
  repositoryId: randomUUID(),
};

const stableKey = "src/a.ts:function:compute";

beforeAll(async () => {
  await db
    .insert(users)
    .values([{ id: fixture.userId }, { id: fixture.outsiderId }]);
  await db.insert(workspaces).values({
    id: fixture.workspaceId,
    ownerId: fixture.userId,
    name: "Sign-off revisions",
    slug: `sign-off-${randomUUID()}`,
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
    externalAccountId: randomUUID(),
    displayName: "Test",
  });
  await db.insert(repositories).values({
    id: fixture.repositoryId,
    workspaceId: fixture.workspaceId,
    connectionId: fixture.connectionId,
    externalId: randomUUID(),
    owner: "acme",
    name: "sign-off",
    defaultBranch: "main",
    webUrl: "https://github.com/acme/sign-off",
  });
});

afterAll(async () => {
  await db.delete(workspaces).where(eq(workspaces.id, fixture.workspaceId));
  await db.delete(users).where(eq(users.id, fixture.userId));
  await db.delete(users).where(eq(users.id, fixture.outsiderId));
});

/** One revision of the fixture's function, as a unit of a snapshot. */
function revisionOf(
  snapshotId: string,
  code: {
    semanticHash: string;
    contentHash?: string;
    startLine?: number;
    requiresReReview?: boolean;
  },
) {
  return {
    id: randomUUID(),
    snapshotId,
    stableKey,
    path: "src/a.ts",
    language: "typescript",
    kind: "function" as const,
    name: "compute",
    startLine: code.startLine ?? 1,
    endLine: (code.startLine ?? 1) + 3,
    contentHash: code.contentHash ?? "c".repeat(64),
    semanticHash: code.semanticHash,
    reviewOrder: 0,
    requiresReReview: code.requiresReReview ?? false,
  };
}

/**
 * A pull request whose first snapshot holds the reviewed revision and, when
 * `latest` is given, a second snapshot holding the newest revision.
 */
async function pullRequestWith(latest?: {
  semanticHash: string;
  contentHash?: string;
  requiresReReview?: boolean;
}) {
  const pullRequestId = randomUUID();
  const [reviewedSnapshotId, latestSnapshotId] = [randomUUID(), randomUUID()];
  await db.insert(pullRequests).values({
    id: pullRequestId,
    repositoryId: fixture.repositoryId,
    externalId: randomUUID(),
    number: Math.floor(Math.random() * 1_000_000),
    title: "Sign-off revisions",
    authorLogin: "acme",
    sourceBranch: "feature",
    targetBranch: "main",
    headSha: "a".repeat(40),
    baseSha: "b".repeat(40),
    webUrl: "https://github.com/acme/sign-off/pull/1",
  });
  await db.insert(reviewSnapshots).values([
    {
      id: reviewedSnapshotId,
      pullRequestId,
      headSha: "e".repeat(40),
      baseSha: "b".repeat(40),
      version: 1,
    },
    ...(latest
      ? [
          {
            id: latestSnapshotId,
            pullRequestId,
            headSha: "a".repeat(40),
            baseSha: "b".repeat(40),
            version: 2,
          },
        ]
      : []),
  ]);
  const [reviewed] = await insertUnits([
    revisionOf(reviewedSnapshotId, { semanticHash: "reviewed-hash" }),
  ]);
  const [newest] = latest
    ? await insertUnits([
        revisionOf(latestSnapshotId, { ...latest, startLine: 5 }),
      ])
    : [];
  if (!reviewed) throw new Error("The reviewed unit was not listed");
  return {
    pullRequestId,
    reviewedSnapshotId,
    latestSnapshotId,
    reviewed,
    newest,
  };
}

/** Signs off the reviewed unit as `userId` and returns its outcome. */
async function signOff(unitId: string, userId = fixture.userId) {
  const outcomes = await reviewStatsTransaction(db, userId, (tx) =>
    persistSignOffs(tx, userId, [{ unitId, durationSeconds: 5 }]),
  );
  return outcomes.get(unitId);
}

/** The sign-offs written on a pull request. */
function signOffsOf(pullRequestId: string) {
  return db
    .select({
      unitVersionId: signOffs.unitVersionId,
      semanticHash: signOffs.semanticHash,
      userId: signOffs.userId,
    })
    .from(signOffs)
    .where(eq(signOffs.pullRequestId, pullRequestId));
}

describe("sign-off across revisions", () => {
  it("rejects a historical sign-off when its unchanged successor is waiting", async () => {
    const { reviewed, newest, pullRequestId } = await pullRequestWith({
      semanticHash: "reviewed-hash",
      contentHash: "f".repeat(64),
    });
    if (!newest) throw new Error("The newest unit was not listed");
    await insertWait(newest.id, fixture.userId);

    await expect(signOff(reviewed.id)).rejects.toMatchObject({
      code: "PRECONDITION_FAILED",
    });
    expect(await signOffsOf(pullRequestId)).toEqual([]);
  });

  it("rejects a sign-off on the newest code while the reviewer waits on it", async () => {
    const { reviewed, pullRequestId } = await pullRequestWith();
    await insertWait(reviewed.id, fixture.userId);

    await expect(signOff(reviewed.id)).rejects.toMatchObject({
      code: "PRECONDITION_FAILED",
    });
    expect(await signOffsOf(pullRequestId)).toEqual([]);
  });

  it("rejects a sign-off on waited code whose successor has new content", async () => {
    const { reviewed, newest, pullRequestId } = await pullRequestWith({
      semanticHash: "reviewed-hash",
      contentHash: "f".repeat(64),
    });
    if (!newest) throw new Error("The newest unit was not listed");
    await insertWait(reviewed.id, fixture.userId);

    await expect(signOff(reviewed.id)).rejects.toMatchObject({
      code: "PRECONDITION_FAILED",
    });
    expect(await signOffsOf(pullRequestId)).toEqual([]);
  });

  it("records the reviewed snapshot while a newer head is still preparing", async () => {
    const { reviewed, reviewedSnapshotId, pullRequestId } =
      await pullRequestWith();
    // The pull request moved to a head no snapshot was published for yet.
    await db
      .update(pullRequests)
      .set({ headSha: "d".repeat(40) })
      .where(eq(pullRequests.id, pullRequestId));

    expect(await signOff(reviewed.id)).toMatchObject({
      ok: true,
      write: {
        snapshotId: reviewedSnapshotId,
        unitId: reviewed.id,
        signOff: { unitVersionId: reviewed.id, stableKey },
      },
    });
  });

  it("records the reviewed snapshot when it is the newest", async () => {
    const { reviewed, reviewedSnapshotId } = await pullRequestWith();

    expect(await signOff(reviewed.id)).toMatchObject({
      ok: true,
      write: {
        snapshotId: reviewedSnapshotId,
        unitId: reviewed.id,
        signOff: { unitVersionId: reviewed.id, stableKey },
      },
    });
  });

  it("carries a sign-off to an unchanged unit in the newest snapshot", async () => {
    const { reviewed, newest, latestSnapshotId, pullRequestId } =
      await pullRequestWith({ semanticHash: "reviewed-hash" });
    if (!newest) throw new Error("The newest unit was not listed");

    expect(await signOff(reviewed.id)).toMatchObject({
      ok: true,
      write: {
        snapshotId: latestSnapshotId,
        signOff: { unitVersionId: newest.id },
      },
    });
    expect(await signOffsOf(pullRequestId)).toEqual([
      {
        unitVersionId: newest.id,
        semanticHash: "reviewed-hash",
        userId: fixture.userId,
      },
    ]);
  });

  it.each([
    { semanticHash: "changed-hash" },
    { semanticHash: "reviewed-hash", requiresReReview: true },
  ])(
    "does not approve newer code or dependency changes: %j",
    async (latest) => {
      const { reviewed, reviewedSnapshotId, pullRequestId } =
        await pullRequestWith(latest);

      expect(await signOff(reviewed.id)).toMatchObject({
        ok: true,
        write: {
          snapshotId: reviewedSnapshotId,
          signOff: { unitVersionId: reviewed.id },
        },
      });
      expect(await signOffsOf(pullRequestId)).toEqual([
        {
          unitVersionId: reviewed.id,
          semanticHash: "reviewed-hash",
          userId: fixture.userId,
        },
      ]);
    },
  );

  it("does not write a sign-off for an inaccessible unit", async () => {
    const { reviewed, pullRequestId } = await pullRequestWith();

    expect(await signOff(reviewed.id, fixture.outsiderId)).toEqual({
      ok: false,
      code: "NOT_FOUND",
    });
    expect(await signOffsOf(pullRequestId)).toEqual([]);
  });
});
