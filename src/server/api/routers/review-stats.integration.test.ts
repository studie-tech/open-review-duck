import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  providerConnections,
  pullRequests,
  repositories,
  reviewConceptLayouts,
  reviewConceptMembers,
  reviewConcepts,
  reviewEvents,
  reviewSnapshots,
  reviewUnits,
  signOffs,
  snapshotFiles,
  users,
  workspaceMembers,
  workspaces,
} from "@/drizzle/schema";
import { createCallerFactory } from "~/server/api/trpc";
import { db } from "~/server/db";
import {
  recomputeReviewStats,
  reconcileReviewStats,
  reviewExperience,
} from "~/server/review/experience";
import { storeUnitsAsVersionsWhenRead } from "~/test/unit-storage";
import { reviewRouter } from "./review";

const dayMs = 86_400_000;
const clock = new Date();
const today = Date.UTC(
  clock.getUTCFullYear(),
  clock.getUTCMonth(),
  clock.getUTCDate(),
);

const fixture = {
  ownerId: `integration-${randomUUID()}`,
  memberId: `integration-${randomUUID()}`,
  soloId: `integration-${randomUUID()}`,
  batchId: `integration-${randomUUID()}`,
  workspaceId: randomUUID(),
  connectionId: randomUUID(),
  repositoryId: randomUUID(),
  pullRequestId: randomUUID(),
  snapshotId: randomUUID(),
};

// Each entry covers one arm of the experience formula: the 75 point ceiling,
// the 600 second duration cap, a whole 30 second step, a half step that has to
// round the same way in Postgres as it does in JavaScript, and a row that
// repeats the preceding tuple so the distinct count stays observable.
const signedUnits = {
  capped: {
    id: randomUUID(),
    complexity: 40,
    daysAgo: 10,
    durationSeconds: 600,
    experience: 75,
    semanticHash: "a".repeat(64),
  },
  latest: {
    id: randomUUID(),
    complexity: 5,
    daysAgo: 0,
    durationSeconds: 900,
    experience: 40,
    semanticHash: "b".repeat(64),
  },
  previous: {
    id: randomUUID(),
    complexity: 1,
    daysAgo: 1,
    durationSeconds: 30,
    experience: 9,
    semanticHash: "c".repeat(64),
  },
  halfStep: {
    id: randomUUID(),
    complexity: 2,
    daysAgo: 2,
    durationSeconds: 45,
    experience: 13,
    semanticHash: "d".repeat(64),
  },
  repeated: {
    id: randomUUID(),
    complexity: 2,
    daysAgo: 2,
    durationSeconds: 45,
    experience: 0,
    semanticHash: "d".repeat(64),
  },
};

const lifetimeExperience = Object.values(signedUnits).reduce(
  (total, entry) => total + entry.experience,
  0,
);

const createCaller = createCallerFactory(reviewRouter);

/** Builds the review unit a fixture sign-off is attached to. */
function unit(
  entry: (typeof signedUnits)[keyof typeof signedUnits],
  order: number,
) {
  return {
    id: entry.id,
    snapshotId: fixture.snapshotId,
    stableKey: `unit-${order}`,
    path: `src/unit-${order}.ts`,
    language: "typescript",
    kind: "function" as const,
    name: `unit${order}`,
    startLine: 1,
    endLine: 10,
    contentHash: "c".repeat(64),
    semanticHash: entry.semanticHash,
    complexity: entry.complexity,
    reviewOrder: order,
  };
}

/** Reads back the achievement columns the recomputation writes. */
async function statsOf(userId: string) {
  const [row] = await db
    .select({
      experiencePoints: users.experiencePoints,
      currentStreak: users.currentStreak,
      longestStreak: users.longestStreak,
      lastReviewDate: users.lastReviewDate,
    })
    .from(users)
    .where(eq(users.id, userId));
  return row;
}

beforeAll(async () => {
  await db.insert(users).values([
    { id: fixture.ownerId, experiencePoints: lifetimeExperience },
    { id: fixture.memberId, experiencePoints: lifetimeExperience },
    {
      id: fixture.soloId,
      experiencePoints: signedUnits.previous.experience,
    },
    { id: fixture.batchId, experiencePoints: lifetimeExperience },
  ]);
  await db.insert(workspaces).values({
    id: fixture.workspaceId,
    ownerId: fixture.ownerId,
    name: "Review stats integration workspace",
    slug: `integration-${randomUUID()}`,
  });
  await db.insert(workspaceMembers).values([
    {
      workspaceId: fixture.workspaceId,
      userId: fixture.ownerId,
      role: "owner",
    },
    {
      workspaceId: fixture.workspaceId,
      userId: fixture.memberId,
      role: "member",
    },
    {
      workspaceId: fixture.workspaceId,
      userId: fixture.soloId,
      role: "member",
    },
    {
      workspaceId: fixture.workspaceId,
      userId: fixture.batchId,
      role: "member",
    },
  ]);
  await db.insert(providerConnections).values({
    id: fixture.connectionId,
    workspaceId: fixture.workspaceId,
    provider: "github",
    externalAccountId: `integration-${randomUUID()}`,
    displayName: "Integration connection",
  });
  await db.insert(repositories).values({
    id: fixture.repositoryId,
    workspaceId: fixture.workspaceId,
    connectionId: fixture.connectionId,
    externalId: `repository-${randomUUID()}`,
    owner: "reviewduck",
    name: "review-stats",
    defaultBranch: "main",
    webUrl: "https://github.com/reviewduck/review-stats",
  });
  await db.insert(pullRequests).values({
    id: fixture.pullRequestId,
    repositoryId: fixture.repositoryId,
    externalId: `pull-request-${randomUUID()}`,
    number: 1,
    title: "Review stats pull request",
    authorLogin: "reviewduck",
    sourceBranch: "feature",
    targetBranch: "main",
    headSha: "a".repeat(40),
    baseSha: "b".repeat(40),
    webUrl: "https://github.com/reviewduck/review-stats/pull/1",
  });
  await db.insert(reviewSnapshots).values({
    id: fixture.snapshotId,
    pullRequestId: fixture.pullRequestId,
    headSha: "a".repeat(40),
    baseSha: "b".repeat(40),
    version: 1,
  });
  await db
    .insert(reviewUnits)
    .values(
      Object.values(signedUnits).map((entry, index) => unit(entry, index)),
    );
  await db.insert(signOffs).values([
    ...[fixture.ownerId, fixture.memberId].flatMap((userId) =>
      Object.values(signedUnits).map((entry) => ({
        unitId: entry.id,
        userId,
        semanticHash: entry.semanticHash,
        durationSeconds: entry.durationSeconds,
        signedOffAt: new Date(today - entry.daysAgo * dayMs),
      })),
    ),
    {
      unitId: signedUnits.previous.id,
      userId: fixture.soloId,
      semanticHash: signedUnits.previous.semanticHash,
      durationSeconds: signedUnits.previous.durationSeconds,
      signedOffAt: new Date(today - signedUnits.previous.daysAgo * dayMs),
    },
    ...Object.values(signedUnits).map((entry) => ({
      unitId: entry.id,
      userId: fixture.batchId,
      semanticHash: entry.semanticHash,
      durationSeconds: entry.durationSeconds,
      signedOffAt: new Date(today - entry.daysAgo * dayMs),
    })),
  ]);
  // The review events those sign-offs recorded, one per distinct review.
  const reviewed = Object.values(signedUnits).filter(
    ({ experience }) => experience > 0,
  );
  await db.insert(reviewEvents).values([
    ...[fixture.ownerId, fixture.memberId, fixture.batchId].flatMap((userId) =>
      reviewed.map((entry) => ({
        userId,
        semanticHash: entry.semanticHash,
        signedOffAt: new Date(today - entry.daysAgo * dayMs),
        durationSeconds: entry.durationSeconds,
        complexity: entry.complexity,
        experience: entry.experience,
      })),
    ),
    {
      userId: fixture.soloId,
      semanticHash: signedUnits.previous.semanticHash,
      signedOffAt: new Date(today - signedUnits.previous.daysAgo * dayMs),
      durationSeconds: signedUnits.previous.durationSeconds,
      complexity: signedUnits.previous.complexity,
      experience: signedUnits.previous.experience,
    },
  ]);
});

afterAll(async () => {
  await db.delete(users).where(eq(users.id, fixture.ownerId));
  await db.delete(users).where(eq(users.id, fixture.memberId));
  await db.delete(users).where(eq(users.id, fixture.soloId));
  await db.delete(users).where(eq(users.id, fixture.batchId));
});

describe("review achievement updates", () => {
  it("persists batch undo when PostgreSQL sign-offs have microsecond timestamps", async () => {
    const userId = `integration-${randomUUID()}`;
    await db.insert(users).values({ id: userId });
    try {
      await db.insert(workspaceMembers).values({
        workspaceId: fixture.workspaceId,
        userId,
        role: "member",
      });
      const caller = createCaller({
        db,
        auth: { userId, has: () => true },
        headers: new Headers(),
      });
      const unitIds = [signedUnits.latest.id, signedUnits.previous.id];
      await caller.signOffBatch({
        signOffs: unitIds.map((unitId) => ({ unitId, durationSeconds: 0 })),
      });
      // Database defaults retain microseconds; JavaScript Dates retain only
      // milliseconds. Use a fixed sub-millisecond value to expose the mismatch.
      await db
        .update(signOffs)
        .set({
          signedOffAt: sql`date_trunc('second', now()) + interval '123456 microseconds'`,
        })
        .where(eq(signOffs.userId, userId));
      await db
        .update(reviewEvents)
        .set({
          signedOffAt: sql`date_trunc('second', now()) + interval '123456 microseconds'`,
        })
        .where(eq(reviewEvents.userId, userId));
      expect(
        await caller.unreviewBatch({
          undos: unitIds.map((unitId) => ({ unitId })),
        }),
      ).toEqual(
        unitIds.map((unitId) => ({ ok: true, unitId, unreviewed: true })),
      );
      const rows = await db
        .select({ invalidatedAt: signOffs.invalidatedAt })
        .from(signOffs)
        .where(eq(signOffs.userId, userId));
      expect(rows).toHaveLength(2);
      expect(rows.every((row) => row.invalidatedAt !== null)).toBe(true);
      expect(await statsOf(userId)).toMatchObject({ experiencePoints: 0 });
    } finally {
      await db.delete(users).where(eq(users.id, userId));
    }
  });

  it("totals the reviewer's distinct active sign-offs", async () => {
    await createCaller({
      db,
      auth: { userId: fixture.ownerId, has: () => true },
      headers: new Headers(),
    }).unreview({ unitId: signedUnits.capped.id });

    expect(await statsOf(fixture.ownerId)).toEqual({
      experiencePoints: lifetimeExperience - signedUnits.capped.experience,
      currentStreak: 3,
      longestStreak: 3,
      lastReviewDate: new Date(today),
    });
  });

  it("drops the undone day from the streak walk", async () => {
    await createCaller({
      db,
      auth: { userId: fixture.memberId, has: () => true },
      headers: new Headers(),
    }).unreview({ unitId: signedUnits.latest.id });

    expect(await statsOf(fixture.memberId)).toEqual({
      experiencePoints: lifetimeExperience - signedUnits.latest.experience,
      currentStreak: 2,
      longestStreak: 2,
      lastReviewDate: new Date(today - dayMs),
    });
  });

  it("clears the achievements once no sign-off is left", async () => {
    await createCaller({
      db,
      auth: { userId: fixture.soloId, has: () => true },
      headers: new Headers(),
    }).unreview({ unitId: signedUnits.previous.id });

    expect(await statsOf(fixture.soloId)).toEqual({
      experiencePoints: 0,
      currentStreak: 0,
      longestStreak: 0,
      lastReviewDate: null,
    });
  });

  it("recomputes achievements once for a batch of undos", async () => {
    const results = await createCaller({
      db,
      auth: { userId: fixture.batchId, has: () => true },
      headers: new Headers(),
    }).unreviewBatch({
      undos: [
        { unitId: signedUnits.latest.id },
        { unitId: signedUnits.previous.id },
      ],
    });

    expect(results).toEqual([
      { ok: true, unitId: signedUnits.latest.id, unreviewed: true },
      { ok: true, unitId: signedUnits.previous.id, unreviewed: true },
    ]);
    expect(await statsOf(fixture.batchId)).toEqual({
      experiencePoints:
        lifetimeExperience -
        signedUnits.latest.experience -
        signedUnits.previous.experience,
      currentStreak: 0,
      longestStreak: 1,
      lastReviewDate: new Date(today - 2 * dayMs),
    });
  });
});

/** Adds a workspace member with a review caller of their own. */
async function reviewer() {
  const userId = `integration-${randomUUID()}`;
  await db.insert(users).values({ id: userId });
  await db.insert(workspaceMembers).values({
    workspaceId: fixture.workspaceId,
    userId,
    role: "member",
  });
  return {
    userId,
    caller: createCaller({
      db,
      auth: { userId, has: () => true },
      headers: new Headers(),
    }),
  };
}

/** Adds a pull request whose only snapshot is current, one unit per entry. */
async function pullRequestWith(
  entries: Array<{ semanticHash: string; complexity: number }>,
) {
  const pullRequestId = randomUUID();
  const snapshotId = randomUUID();
  const number = 1_000 + Math.floor(Math.random() * 1_000_000);
  await db.insert(pullRequests).values({
    id: pullRequestId,
    repositoryId: fixture.repositoryId,
    externalId: `pull-request-${randomUUID()}`,
    number,
    title: "Review event pull request",
    authorLogin: "reviewduck",
    sourceBranch: "feature",
    targetBranch: "main",
    headSha: "a".repeat(40),
    baseSha: "b".repeat(40),
    webUrl: `https://github.com/reviewduck/review-stats/pull/${number}`,
  });
  await db.insert(reviewSnapshots).values({
    id: snapshotId,
    pullRequestId,
    headSha: "a".repeat(40),
    baseSha: "b".repeat(40),
    version: 1,
  });
  const files = await db
    .insert(snapshotFiles)
    .values(
      entries.map((_entry, index) => ({
        snapshotId,
        path: `src/unit-${index}.ts`,
        language: "typescript",
        changeType: "modified" as const,
      })),
    )
    .returning({ id: snapshotFiles.id });
  const unitIds = entries.map(() => randomUUID());
  await db.insert(reviewUnits).values(
    entries.map((entry, index) => ({
      ...unit(
        { ...signedUnits.latest, ...entry, id: unitIds[index] ?? randomUUID() },
        index,
      ),
      snapshotId,
      snapshotFileId: files[index]?.id,
    })),
  );
  await storeUnitsAsVersionsWhenRead([pullRequestId]);
  return { pullRequestId, snapshotId, unitIds };
}

/** Reads a reviewer's review events, oldest first. */
async function eventsOf(userId: string) {
  return db
    .select({
      experience: reviewEvents.experience,
      invalidatedAt: reviewEvents.invalidatedAt,
    })
    .from(reviewEvents)
    .where(eq(reviewEvents.userId, userId))
    .orderBy(reviewEvents.signedOffAt);
}

/**
 * Runs the review-event backfill of the migration for these reviewers only, so
 * reviewers of concurrently running tests keep their own events.
 */
async function runMigrationBackfill(userIds: string[]) {
  const migration = await readFile(
    new URL(
      "../../../../drizzle/0023_lifetime_review_events.sql",
      import.meta.url,
    ),
    "utf8",
  );
  const scope = userIds.map((id) => `'${id}'`).join(", ");
  const statements = migration
    .split("--> statement-breakpoint")
    .map((statement) => statement.trim())
    .filter((statement) => statement.startsWith("INSERT INTO"))
    .map((statement) =>
      statement
        .replace(
          'FROM "open_review_duck_sign_off" s',
          `FROM (select * from "open_review_duck_sign_off" where "userId" in (${scope})) s`,
        )
        .replace(
          'FROM "open_review_duck_user" r',
          `FROM (select * from "open_review_duck_user" where "id" in (${scope})) r`,
        ),
    );
  expect(statements).toHaveLength(3);
  for (const statement of statements) {
    expect(statement).toContain(scope);
    await db.execute(sql.raw(statement));
  }
}

describe("review events", () => {
  it("credits a sign-off inside its own transaction", async () => {
    const { userId, caller } = await reviewer();
    const { pullRequestId, unitIds } = await pullRequestWith([
      { semanticHash: "e".repeat(64), complexity: 3 },
    ]);
    try {
      await caller.signOff({
        unitId: unitIds[0] as string,
        durationSeconds: 120,
      });
      const credited = await statsOf(userId);
      expect(credited).toEqual({
        experiencePoints: reviewExperience(3, 120),
        currentStreak: 1,
        longestStreak: 1,
        lastReviewDate: expect.any(Date),
      });
      expect(await eventsOf(userId)).toEqual([
        { experience: reviewExperience(3, 120), invalidatedAt: null },
      ]);

      await recomputeReviewStats(db, userId);
      expect(await statsOf(userId)).toEqual(credited);
    } finally {
      await db.delete(users).where(eq(users.id, userId));
      await db.delete(pullRequests).where(eq(pullRequests.id, pullRequestId));
    }
  });

  it("keeps lifetime totals when retention prunes the snapshot", async () => {
    const { userId, caller } = await reviewer();
    const { pullRequestId, snapshotId, unitIds } = await pullRequestWith([
      { semanticHash: "e".repeat(64), complexity: 4 },
      { semanticHash: "f".repeat(64), complexity: 1 },
    ]);
    try {
      await caller.signOffBatch({
        signOffs: unitIds.map((unitId) => ({ unitId, durationSeconds: 90 })),
      });
      const before = await caller.gamification();
      expect(before).toMatchObject({
        totalSignOffs: 2,
        reviewSeconds: 180,
        reviewDays: 1,
        experiencePoints: reviewExperience(4, 90) + reviewExperience(1, 90),
      });

      await db
        .delete(reviewSnapshots)
        .where(eq(reviewSnapshots.id, snapshotId));
      expect(
        await db.select().from(signOffs).where(eq(signOffs.userId, userId)),
      ).toEqual([]);

      expect(await caller.gamification()).toEqual(before);
      await recomputeReviewStats(db, userId);
      expect(await caller.gamification()).toEqual(before);
    } finally {
      await db.delete(users).where(eq(users.id, userId));
      await db.delete(pullRequests).where(eq(pullRequests.id, pullRequestId));
    }
  });

  it("takes back a carried review after its first snapshot was pruned", async () => {
    const { userId, caller } = await reviewer();
    const first = await pullRequestWith([
      { semanticHash: "e".repeat(64), complexity: 2 },
    ]);
    try {
      await caller.signOff({
        unitId: first.unitIds[0] as string,
        durationSeconds: 60,
      });
      const successorSnapshotId = randomUUID();
      const successorUnitId = randomUUID();
      await db.insert(reviewSnapshots).values({
        id: successorSnapshotId,
        pullRequestId: first.pullRequestId,
        headSha: "c".repeat(40),
        baseSha: "b".repeat(40),
        version: 2,
      });
      await db.insert(reviewUnits).values({
        ...unit(
          {
            ...signedUnits.latest,
            id: successorUnitId,
            semanticHash: "e".repeat(64),
            complexity: 2,
          },
          0,
        ),
        snapshotId: successorSnapshotId,
      });
      // A sync carries the sign-off onto the unchanged successor unit.
      await db.execute(sql`
        insert into ${signOffs} ("unitId", "userId", "semanticHash", "durationSeconds", "signedOffAt")
        select ${successorUnitId}, "userId", "semanticHash", "durationSeconds", "signedOffAt"
        from ${signOffs}
        where "userId" = ${userId} and "unitId" = ${first.unitIds[0]}
      `);
      await db
        .update(pullRequests)
        .set({ headSha: "c".repeat(40) })
        .where(eq(pullRequests.id, first.pullRequestId));
      await db
        .delete(reviewSnapshots)
        .where(eq(reviewSnapshots.id, first.snapshotId));

      await expect(
        caller.unreview({ unitId: successorUnitId }),
      ).resolves.toEqual({ unreviewed: true });
      expect(await statsOf(userId)).toEqual({
        experiencePoints: 0,
        currentStreak: 0,
        longestStreak: 1,
        lastReviewDate: null,
      });
      expect(await caller.gamification()).toMatchObject({
        totalSignOffs: 0,
        reviewSeconds: 0,
        reviewDays: 0,
      });
    } finally {
      await db.delete(users).where(eq(users.id, userId));
      await db
        .delete(pullRequests)
        .where(eq(pullRequests.id, first.pullRequestId));
    }
  });

  it("keeps a review while another active sign-off still carries it", async () => {
    const { userId, caller } = await reviewer();
    const { pullRequestId, unitIds } = await pullRequestWith([
      { semanticHash: "e".repeat(64), complexity: 2 },
      { semanticHash: "e".repeat(64), complexity: 5 },
    ]);
    const [firstId, secondId] = unitIds as [string, string];
    try {
      await caller.signOffBatch({
        signOffs: unitIds.map((unitId) => ({ unitId, durationSeconds: 60 })),
      });
      expect(await eventsOf(userId)).toEqual([
        { experience: reviewExperience(5, 60), invalidatedAt: null },
      ]);

      await caller.unreview({ unitId: firstId });
      expect(await statsOf(userId)).toMatchObject({
        experiencePoints: reviewExperience(5, 60),
      });

      await caller.unreview({ unitId: secondId });
      expect(await statsOf(userId)).toMatchObject({ experiencePoints: 0 });
      expect(await eventsOf(userId)).toEqual([
        {
          experience: reviewExperience(5, 60),
          invalidatedAt: expect.any(Date),
        },
      ]);
    } finally {
      await db.delete(users).where(eq(users.id, userId));
      await db.delete(pullRequests).where(eq(pullRequests.id, pullRequestId));
    }
  });

  it("counts every sign-off two tabs save at once", async () => {
    const { userId, caller } = await reviewer();
    const pulls = await Promise.all(
      [3, 7].map((complexity) =>
        pullRequestWith([
          { semanticHash: "e".repeat(64), complexity },
          { semanticHash: "f".repeat(64), complexity: complexity + 1 },
        ]),
      ),
    );
    try {
      await Promise.all([
        ...pulls.flatMap(({ unitIds }) =>
          unitIds.map((unitId) =>
            caller.signOff({ unitId, durationSeconds: 300 }),
          ),
        ),
        recomputeReviewStats(db, userId),
        recomputeReviewStats(db, userId),
      ]);
      const expected = [3, 4, 7, 8].reduce(
        (total, complexity) => total + reviewExperience(complexity, 300),
        0,
      );
      const stats = await statsOf(userId);
      expect(stats).toMatchObject({
        experiencePoints: expected,
        currentStreak: 1,
        longestStreak: 1,
      });
      expect(await eventsOf(userId)).toHaveLength(4);

      await recomputeReviewStats(db, userId);
      expect(await statsOf(userId)).toEqual(stats);
    } finally {
      await db.delete(users).where(eq(users.id, userId));
      for (const { pullRequestId } of pulls) {
        await db.delete(pullRequests).where(eq(pullRequests.id, pullRequestId));
      }
    }
  });

  it("restores drifted totals in the daily reconciliation", async () => {
    const { userId, caller } = await reviewer();
    const { pullRequestId, unitIds } = await pullRequestWith([
      { semanticHash: "e".repeat(64), complexity: 1 },
    ]);
    try {
      await caller.signOff({
        unitId: unitIds[0] as string,
        durationSeconds: 30,
      });
      const credited = await statsOf(userId);
      await db
        .update(users)
        .set({ experiencePoints: 999, currentStreak: 9, longestStreak: 0 })
        .where(eq(users.id, userId));

      const outcome = await reconcileReviewStats(db, {
        deadline: Date.now() + 60_000,
      });
      expect(outcome.failed).toBe(0);
      expect(await statsOf(userId)).toEqual(credited);
    } finally {
      await db.delete(users).where(eq(users.id, userId));
      await db.delete(pullRequests).where(eq(pullRequests.id, pullRequestId));
    }
  });

  it("keeps experience earned on pruned sign-offs through the migration carry-over", async () => {
    const { userId, caller } = await reviewer();
    const { pullRequestId, unitIds } = await pullRequestWith([
      { semanticHash: "e".repeat(64), complexity: 4 },
      { semanticHash: "f".repeat(64), complexity: 1 },
    ]);
    const [prunedId, keptId] = unitIds as [string, string];
    const pruned = reviewExperience(4, 90);
    const kept = reviewExperience(1, 90);
    try {
      await caller.signOffBatch({
        signOffs: unitIds.map((unitId) => ({ unitId, durationSeconds: 90 })),
      });
      // The state before review events existed: the stored total still holds
      // a review whose sign-off rows retention has already deleted.
      await db.delete(reviewEvents).where(eq(reviewEvents.userId, userId));
      await db.delete(reviewUnits).where(eq(reviewUnits.id, prunedId));
      expect(await statsOf(userId)).toMatchObject({
        experiencePoints: pruned + kept,
      });

      await runMigrationBackfill([userId]);

      const events = await db
        .select({
          experience: reviewEvents.experience,
          carriedOver: reviewEvents.carriedOver,
        })
        .from(reviewEvents)
        .where(eq(reviewEvents.userId, userId))
        .orderBy(reviewEvents.carriedOver);
      expect(events).toEqual([
        { experience: kept, carriedOver: false },
        { experience: pruned, carriedOver: true },
      ]);

      await reconcileReviewStats(db, { deadline: Date.now() + 60_000 });
      expect(await caller.gamification()).toMatchObject({
        experiencePoints: pruned + kept,
        totalSignOffs: 1,
        reviewSeconds: 90,
        reviewDays: 1,
        currentStreak: 1,
      });

      // The carried-over review keeps its day after the last kept one is
      // taken back.
      const lastReviewDate = (await statsOf(userId))?.lastReviewDate;
      await caller.unreview({ unitId: keptId });
      expect(await statsOf(userId)).toEqual({
        experiencePoints: pruned,
        currentStreak: 1,
        longestStreak: 1,
        lastReviewDate,
      });
      expect(await caller.gamification()).toMatchObject({
        experiencePoints: pruned,
        totalSignOffs: 0,
        reviewSeconds: 0,
        reviewDays: 1,
      });

      await reconcileReviewStats(db, { deadline: Date.now() + 60_000 });
      expect(await statsOf(userId)).toMatchObject({
        experiencePoints: pruned,
      });
    } finally {
      await db.delete(users).where(eq(users.id, userId));
      await db.delete(pullRequests).where(eq(pullRequests.id, pullRequestId));
    }
  });
  it("keeps the streaks that pruned review days belonged to through the migration", async () => {
    const { userId, caller } = await reviewer();
    const { pullRequestId, unitIds } = await pullRequestWith([
      { semanticHash: "e".repeat(64), complexity: 2 },
      { semanticHash: "f".repeat(64), complexity: 3 },
    ]);
    const [todayId, olderId] = unitIds as [string, string];
    const experience = reviewExperience(2, 60) + reviewExperience(3, 60);
    try {
      // The state before review events existed: a five-day streak ending
      // today, a longer one before it, and only the first and last day of the
      // current streak still held by sign-off rows.
      await db.insert(signOffs).values([
        {
          unitId: todayId,
          userId,
          semanticHash: "e".repeat(64),
          pullRequestId,
          stableKey: "unit-0",
          durationSeconds: 60,
          signedOffAt: new Date(today),
        },
        {
          unitId: olderId,
          userId,
          semanticHash: "f".repeat(64),
          pullRequestId,
          stableKey: "unit-1",
          durationSeconds: 60,
          signedOffAt: new Date(today - 4 * dayMs),
        },
      ]);
      await db
        .update(users)
        .set({
          experiencePoints: experience,
          currentStreak: 5,
          longestStreak: 9,
          lastReviewDate: new Date(today),
        })
        .where(eq(users.id, userId));

      await runMigrationBackfill([userId]);
      await recomputeReviewStats(db, userId);
      expect(await statsOf(userId)).toEqual({
        experiencePoints: experience,
        currentStreak: 5,
        longestStreak: 9,
        lastReviewDate: new Date(today),
      });
      expect(await caller.gamification()).toMatchObject({
        experiencePoints: experience,
        currentStreak: 5,
        longestStreak: 9,
        totalSignOffs: 2,
        reviewSeconds: 120,
        reviewDays: 5,
      });

      await caller.unreview({ unitId: todayId });
      expect(await statsOf(userId)).toEqual({
        experiencePoints: reviewExperience(3, 60),
        currentStreak: 4,
        longestStreak: 9,
        lastReviewDate: new Date(today - dayMs),
      });
      await reconcileReviewStats(db, { deadline: Date.now() + 60_000 });
      expect(await statsOf(userId)).toMatchObject({
        currentStreak: 4,
        longestStreak: 9,
      });
    } finally {
      await db.delete(users).where(eq(users.id, userId));
      await db.delete(pullRequests).where(eq(pullRequests.id, pullRequestId));
    }
  });

  it("takes back a concept's reviews on every snapshot that carries them", async () => {
    const { userId, caller } = await reviewer();
    const first = await pullRequestWith([
      { semanticHash: "e".repeat(64), complexity: 2 },
      { semanticHash: "f".repeat(64), complexity: 4 },
    ]);
    try {
      await caller.signOffBatch({
        signOffs: first.unitIds.map((unitId) => ({
          unitId,
          durationSeconds: 60,
        })),
      });
      const signed = reviewExperience(2, 60) + reviewExperience(4, 60);
      expect(await statsOf(userId)).toMatchObject({
        experiencePoints: signed,
      });

      // A sync publishes an unchanged second snapshot and carries both
      // sign-offs onto it.
      const successorSnapshotId = randomUUID();
      const successorUnitIds = [randomUUID(), randomUUID()];
      await db.insert(reviewSnapshots).values({
        id: successorSnapshotId,
        pullRequestId: first.pullRequestId,
        headSha: "c".repeat(40),
        baseSha: "b".repeat(40),
        version: 2,
      });
      await db.insert(reviewUnits).values(
        [
          { semanticHash: "e".repeat(64), complexity: 2 },
          { semanticHash: "f".repeat(64), complexity: 4 },
        ].map((entry, index) => ({
          ...unit(
            {
              ...signedUnits.latest,
              ...entry,
              id: successorUnitIds[index] ?? randomUUID(),
            },
            index,
          ),
          snapshotId: successorSnapshotId,
        })),
      );
      for (const [index, successorUnitId] of successorUnitIds.entries()) {
        await db.execute(sql`
          insert into ${signOffs} ("unitId", "userId", "semanticHash", "durationSeconds", "signedOffAt")
          select ${successorUnitId}, "userId", "semanticHash", "durationSeconds", "signedOffAt"
          from ${signOffs}
          where "userId" = ${userId} and "unitId" = ${first.unitIds[index]}
        `);
      }
      await db
        .update(pullRequests)
        .set({ headSha: "c".repeat(40) })
        .where(eq(pullRequests.id, first.pullRequestId));
      const layoutId = randomUUID();
      const conceptId = randomUUID();
      await db.insert(reviewConceptLayouts).values({
        id: layoutId,
        snapshotId: successorSnapshotId,
        source: "deterministic",
      });
      await db.insert(reviewConcepts).values({
        id: conceptId,
        layoutId,
        stableKey: "concept-0",
        title: "Both units",
        reviewOrder: 0,
        changedLineCount: 20,
        fileCount: 2,
      });
      await db.insert(reviewConceptMembers).values(
        successorUnitIds.map((unitId, memberOrder) => ({
          layoutId,
          conceptId,
          unitId,
          snapshotId: successorSnapshotId,
          memberOrder,
        })),
      );

      await expect(
        caller.unreviewConcept({ conceptId, layoutId, layoutVersion: 1 }),
      ).resolves.toMatchObject({ unreviewed: true });
      const rows = await db
        .select({ invalidatedAt: signOffs.invalidatedAt })
        .from(signOffs)
        .where(eq(signOffs.userId, userId));
      expect(rows).toHaveLength(4);
      expect(rows.every(({ invalidatedAt }) => invalidatedAt !== null)).toBe(
        true,
      );
      expect(await statsOf(userId)).toMatchObject({ experiencePoints: 0 });
      expect(await caller.gamification()).toMatchObject({
        totalSignOffs: 0,
        reviewDays: 0,
      });

      // Reviewing the concept again earns its experience once.
      await caller.signOffBatch({
        signOffs: successorUnitIds.map((unitId) => ({
          unitId,
          durationSeconds: 60,
        })),
      });
      expect(await statsOf(userId)).toMatchObject({ experiencePoints: signed });
      await recomputeReviewStats(db, userId);
      expect(await statsOf(userId)).toMatchObject({ experiencePoints: signed });
    } finally {
      await db.delete(users).where(eq(users.id, userId));
      await db
        .delete(pullRequests)
        .where(eq(pullRequests.id, first.pullRequestId));
    }
  });
});
