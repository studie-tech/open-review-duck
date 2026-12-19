import { randomUUID } from "node:crypto";
import { and, eq, inArray } from "drizzle-orm";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import {
  aiJobs,
  aiUsage,
  managedAiModels,
  providerConnections,
  pullRequests,
  repositories,
  reviewSnapshots,
  users,
  workspaceMembers,
  workspaces,
} from "@/drizzle/schema";
import { db } from "~/server/db";

const modelId = `quota-${randomUUID()}`;

vi.mock("~/server/deployment", () => ({
  isLocalDeployment: () => false,
}));

vi.mock("~/server/ai/plan", () => ({
  managedAiMonthlyTokenLimit: () => 100_000,
  managedAiUserDailyRequestLimit: (tier: string) =>
    tier === "free" ? 10 : 100,
  managedAiMonthWindow: (now: Date) => ({
    startsAt: new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)),
    resetsAt: new Date(
      Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1),
    ),
  }),
  managedSaasModel: () => modelId,
}));

import { insertUnits } from "~/test/unit-storage";
import { readMonthlyTokenUsage } from "./monthly-usage";
import {
  createAiJob,
  MONTHLY_ALLOWANCE_RESERVED_MESSAGE,
  settleAiJobQuota,
} from "./service";

const fixture = {
  userId: `managed-quota-${randomUUID()}`,
  teammateId: `managed-quota-teammate-${randomUUID()}`,
  workspaceId: randomUUID(),
  connectionId: randomUUID(),
  repositoryId: randomUUID(),
  pullRequestId: randomUUID(),
  snapshotId: randomUUID(),
  unitId: randomUUID(),
};

beforeAll(async () => {
  await db.insert(managedAiModels).values({
    modelId,
    name: "Managed quota integration model",
    contextLength: 128_000,
    promptNanoUsdPerToken: 1,
    completionNanoUsdPerToken: 1,
    supportsTools: true,
    synchronizedAt: new Date(),
  });
  await db
    .insert(users)
    .values([{ id: fixture.userId }, { id: fixture.teammateId }]);
  await db.insert(workspaces).values({
    id: fixture.workspaceId,
    ownerId: fixture.userId,
    name: "Managed quota workspace",
    slug: `managed-quota-${randomUUID()}`,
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
    externalAccountId: `quota-${randomUUID()}`,
    displayName: "Quota connection",
  });
  await db.insert(repositories).values({
    id: fixture.repositoryId,
    workspaceId: fixture.workspaceId,
    connectionId: fixture.connectionId,
    externalId: `repository-${randomUUID()}`,
    owner: "reviewduck",
    name: "managed-quota",
    defaultBranch: "main",
    webUrl: "https://github.com/reviewduck/managed-quota",
  });
  await db.insert(pullRequests).values({
    id: fixture.pullRequestId,
    repositoryId: fixture.repositoryId,
    externalId: `pull-request-${randomUUID()}`,
    number: 1,
    title: "Managed quota",
    authorLogin: "reviewduck",
    sourceBranch: "feature",
    targetBranch: "main",
    headSha: "a".repeat(40),
    baseSha: "b".repeat(40),
    webUrl: "https://github.com/reviewduck/managed-quota/pull/1",
  });
  await db.insert(reviewSnapshots).values({
    id: fixture.snapshotId,
    pullRequestId: fixture.pullRequestId,
    headSha: "a".repeat(40),
    baseSha: "b".repeat(40),
    version: 1,
  });
  await insertUnits([
    {
      id: fixture.unitId,
      snapshotId: fixture.snapshotId,
      stableKey: "src/quota.ts:function:review",
      path: "src/quota.ts",
      language: "typescript",
      kind: "function",
      name: "review",
      startLine: 1,
      endLine: 20,
      contentHash: "c".repeat(64),
      semanticHash: "d".repeat(64),
      reviewOrder: 1,
    },
  ]);
});

afterAll(async () => {
  await db
    .delete(users)
    .where(inArray(users.id, [fixture.userId, fixture.teammateId]));
  await db.delete(managedAiModels).where(eq(managedAiModels.modelId, modelId));
});

/** Builds a unique explain job so reservation tests do not collide. */
function explainInput() {
  return {
    clientRequestId: randomUUID(),
    focusLine: 12,
    kind: "explain" as const,
    pullRequestId: fixture.pullRequestId,
    question: "Why is this guard needed?",
    subscribed: false,
    threadId: randomUUID(),
    unitId: fixture.unitId,
    userId: fixture.userId,
  };
}

/**
 * Stops the jobs earlier tests left queued.
 *
 * Each managed start reserves part of the allowance until it ends, so a job
 * a previous test created would otherwise hold tokens the next test needs.
 */
beforeEach(async () => {
  await db
    .update(aiJobs)
    .set({ status: "cancelled" })
    .where(
      and(
        eq(aiJobs.userId, fixture.userId),
        inArray(aiJobs.status, [
          "queued",
          "running",
          "waiting_for_provider",
          "streaming",
        ]),
      ),
    );
});

/** Sets the fixture user's usage for today in the shared workspace. */
async function setTodayUsage(values: {
  requests?: number;
  inputTokens?: number;
  outputTokens?: number;
}) {
  const row = { requests: 0, inputTokens: 0, outputTokens: 0, ...values };
  await db
    .insert(aiUsage)
    .values({
      workspaceId: fixture.workspaceId,
      userId: fixture.userId,
      day: utcDayStart(),
      ...row,
    })
    .onConflictDoUpdate({
      target: [aiUsage.workspaceId, aiUsage.userId, aiUsage.day],
      set: row,
    });
}

/** Returns midnight UTC for the current day, matching reserveManagedQuota. */
function utcDayStart() {
  const day = new Date();
  day.setUTCHours(0, 0, 0, 0);
  return day;
}

describe("managed AI quota", () => {
  it("reserves one daily request when a managed job is created", async () => {
    const job = await createAiJob(db, explainInput());
    const usage = await db.query.aiUsage.findFirst({
      where: and(
        eq(aiUsage.workspaceId, fixture.workspaceId),
        eq(aiUsage.userId, fixture.userId),
        eq(aiUsage.day, utcDayStart()),
      ),
    });
    expect(job.id).toBeTruthy();
    expect(usage?.requests).toBeGreaterThanOrEqual(1);
  });

  it("enforces the user daily cap under concurrent creates", async () => {
    await db
      .insert(aiUsage)
      .values({
        workspaceId: fixture.workspaceId,
        userId: fixture.userId,
        day: utcDayStart(),
        requests: 9,
      })
      .onConflictDoUpdate({
        target: [aiUsage.workspaceId, aiUsage.userId, aiUsage.day],
        set: { requests: 9 },
      });

    const results = await Promise.allSettled([
      createAiJob(db, explainInput()),
      createAiJob(db, explainInput()),
    ]);
    const fulfilled = results.filter((result) => result.status === "fulfilled");
    const rejected = results.filter((result) => result.status === "rejected");
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(
      rejected[0] && rejected[0].status === "rejected"
        ? rejected[0].reason
        : undefined,
    ).toMatchObject({ message: "Daily user AI request limit reached" });

    const usage = await db.query.aiUsage.findFirst({
      where: and(
        eq(aiUsage.workspaceId, fixture.workspaceId),
        eq(aiUsage.userId, fixture.userId),
        eq(aiUsage.day, utcDayStart()),
      ),
    });
    expect(usage?.requests).toBe(10);
  });

  it("rejects a create once settled monthly tokens are at the ceiling", async () => {
    await db
      .insert(aiUsage)
      .values({
        workspaceId: fixture.workspaceId,
        userId: fixture.userId,
        day: utcDayStart(),
        requests: 0,
        inputTokens: 60_000,
        outputTokens: 40_000,
      })
      .onConflictDoUpdate({
        target: [aiUsage.workspaceId, aiUsage.userId, aiUsage.day],
        set: { requests: 0, inputTokens: 60_000, outputTokens: 40_000 },
      });

    await expect(createAiJob(db, explainInput())).rejects.toThrow(
      "Monthly AI token limit reached",
    );
  });

  it("bounds a job's reservation by what is left of the allowance", async () => {
    await setTodayUsage({ inputTokens: 50_000, outputTokens: 20_000 });

    const job = await createAiJob(db, explainInput());

    expect(job.reservedInputTokens + job.reservedOutputTokens).toBe(30_000);
  });

  it("refuses a start while running work holds the rest of the allowance", async () => {
    await setTodayUsage({ inputTokens: 50_000, outputTokens: 20_000 });
    await createAiJob(db, explainInput());

    await expect(createAiJob(db, explainInput())).rejects.toThrow(
      MONTHLY_ALLOWANCE_RESERVED_MESSAGE,
    );
  });

  it("holds concurrent starts to one allowance between them", async () => {
    await setTodayUsage({ inputTokens: 50_000, outputTokens: 20_000 });

    const results = await Promise.allSettled([
      createAiJob(db, explainInput()),
      createAiJob(db, explainInput()),
      createAiJob(db, explainInput()),
    ]);

    const jobs = results.flatMap((result) =>
      result.status === "fulfilled" ? [result.value] : [],
    );
    expect(jobs).toHaveLength(1);
    expect(
      jobs.reduce(
        (total, job) =>
          total + job.reservedInputTokens + job.reservedOutputTokens,
        0,
      ),
    ).toBe(30_000);
  });

  it("holds free starts to the workspace cap but not paid ones", async () => {
    await setTodayUsage({});
    await db
      .insert(aiUsage)
      .values({
        workspaceId: fixture.workspaceId,
        userId: fixture.teammateId,
        day: utcDayStart(),
        requests: 40,
      })
      .onConflictDoUpdate({
        target: [aiUsage.workspaceId, aiUsage.userId, aiUsage.day],
        set: { requests: 40 },
      });
    try {
      await expect(createAiJob(db, explainInput())).rejects.toThrow(
        "Daily managed AI request limit reached",
      );
      await expect(
        createAiJob(db, {
          ...explainInput(),
          subscribed: true,
          planTier: "pro",
        }),
      ).resolves.toMatchObject({ status: "queued" });
    } finally {
      await db
        .delete(aiUsage)
        .where(
          and(
            eq(aiUsage.workspaceId, fixture.workspaceId),
            eq(aiUsage.userId, fixture.teammateId),
          ),
        );
    }
  });

  it("lets a paid account start past the free daily cap", async () => {
    await setTodayUsage({ requests: 10 });

    await expect(createAiJob(db, explainInput())).rejects.toThrow(
      "Daily user AI request limit reached",
    );
    await expect(
      createAiJob(db, { ...explainInput(), subscribed: true, planTier: "pro" }),
    ).resolves.toMatchObject({ status: "queued" });
  });

  it("settles usage once and ignores a second settle", async () => {
    await db
      .insert(aiUsage)
      .values({
        workspaceId: fixture.workspaceId,
        userId: fixture.userId,
        day: utcDayStart(),
        requests: 0,
        inputTokens: 0,
        outputTokens: 0,
      })
      .onConflictDoUpdate({
        target: [aiUsage.workspaceId, aiUsage.userId, aiUsage.day],
        set: { inputTokens: 0, outputTokens: 0, requests: 0 },
      });
    const job = await createAiJob(db, explainInput());
    const usage = {
      input: 50,
      output: 10,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 60,
    };
    await settleAiJobQuota(db, job.id, usage);
    await settleAiJobQuota(db, job.id, usage);

    const persisted = await db.query.aiJobs.findFirst({
      where: eq(aiJobs.id, job.id),
    });
    expect(persisted?.quotaSettledAt).toBeTruthy();
    expect(persisted?.inputTokens).toBe(50);
    expect(persisted?.outputTokens).toBe(10);

    const day = await db.query.aiUsage.findFirst({
      where: and(
        eq(aiUsage.workspaceId, fixture.workspaceId),
        eq(aiUsage.userId, fixture.userId),
        eq(aiUsage.day, utcDayStart()),
      ),
    });
    expect(day?.inputTokens).toBe(50);
    expect(day?.outputTokens).toBe(10);
  });

  describe("running deep reviews", () => {
    /** Clears today's settled usage so only the jobs under test count. */
    async function resetDailyUsage() {
      await db
        .insert(aiUsage)
        .values({
          workspaceId: fixture.workspaceId,
          userId: fixture.userId,
          day: utcDayStart(),
          requests: 0,
          inputTokens: 0,
          outputTokens: 0,
        })
        .onConflictDoUpdate({
          target: [aiUsage.workspaceId, aiUsage.userId, aiUsage.day],
          set: { requests: 0, inputTokens: 0, outputTokens: 0 },
        });
    }

    /** Inserts an unsettled review whose children spent the given tokens. */
    async function insertRunningReview(childTokens: number[]) {
      const parentId = randomUUID();
      const job = {
        workspaceId: fixture.workspaceId,
        pullRequestId: fixture.pullRequestId,
        snapshotId: fixture.snapshotId,
        userId: fixture.userId,
      };
      await db
        .insert(aiJobs)
        .values({ ...job, id: parentId, kind: "review", status: "running" });
      await db.insert(aiJobs).values(
        childTokens.map((tokens) => ({
          ...job,
          kind: "review_file" as const,
          parentJobId: parentId,
          status: "completed" as const,
          inputTokens: tokens,
          outputTokens: 0,
          totalTokens: tokens,
        })),
      );
      return parentId;
    }

    /** Reads this month's usage for the fixture user. */
    function monthlyUsage() {
      const now = new Date();
      return readMonthlyTokenUsage(db, {
        userId: fixture.userId,
        startsAt: new Date(
          Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1),
        ),
        resetsAt: new Date(
          Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1),
        ),
      });
    }

    it("counts a running review's children against the monthly ceiling", async () => {
      await resetDailyUsage();
      // Earlier tests leave queued explanations behind; they spend nothing.
      const { activeJobs: idle } = await monthlyUsage();
      const parentId = await insertRunningReview([60_000, 40_000]);
      try {
        await expect(monthlyUsage()).resolves.toEqual({
          settledTokens: 0,
          runningTokens: 100_000,
          reservedTokens: 0,
          activeJobs: idle + 1,
        });
        await expect(createAiJob(db, explainInput())).rejects.toThrow(
          "Monthly AI token limit reached",
        );
      } finally {
        await db.delete(aiJobs).where(eq(aiJobs.id, parentId));
      }
    });

    it("counts a review once, before and after it settles", async () => {
      await resetDailyUsage();
      const { activeJobs: idle } = await monthlyUsage();
      const parentId = await insertRunningReview([30_000, 20_000]);
      try {
        // Rolling the children up leaves the same tokens on the parent.
        await db
          .update(aiJobs)
          .set({ inputTokens: 50_000, outputTokens: 0 })
          .where(eq(aiJobs.id, parentId));
        await expect(monthlyUsage()).resolves.toEqual({
          settledTokens: 0,
          runningTokens: 50_000,
          reservedTokens: 0,
          activeJobs: idle + 1,
        });

        await settleAiJobQuota(db, parentId, {
          input: 50_000,
          output: 0,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 50_000,
        });
        await expect(monthlyUsage()).resolves.toEqual({
          settledTokens: 50_000,
          runningTokens: 0,
          reservedTokens: 0,
          activeJobs: idle,
        });
      } finally {
        await db.delete(aiJobs).where(eq(aiJobs.id, parentId));
      }
    });
  });
});
