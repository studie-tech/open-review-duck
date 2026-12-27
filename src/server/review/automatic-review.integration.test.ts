import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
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
  aiPreferences,
  managedAiModels,
  providerConnections,
  pullRequests,
  repositories,
  reviewSnapshots,
  users,
  workspaceMembers,
  workspaces,
} from "@/drizzle/schema";
import { AUTOMATIC_REVIEW_PAUSE_AFTER } from "~/lib/automatic-reviews";
import { AI_ASSISTANCE_OFF_MESSAGE, createAiJob } from "~/server/ai/service";
import { createCaller } from "~/server/api/root";
import { db } from "~/server/db";
import { insertUnits } from "~/test/unit-storage";
import { startAutomaticReview } from "./automatic-review";

const mocks = vi.hoisted(() => {
  process.env.MANAGED_AI_FREE_DEEP_REVIEW = "false";
  return {
    modelId: `automatic-${crypto.randomUUID()}`,
    startAiJob: vi.fn(),
    tier: vi.fn(),
  };
});

vi.mock("~/server/deployment", () => ({ isLocalDeployment: () => false }));
vi.mock("~/server/ai/plan", async (original) => ({
  ...(await original<typeof import("~/server/ai/plan")>()),
  managedAiPlanTierForUser: mocks.tier,
  managedSaasModel: () => mocks.modelId,
}));
vi.mock("~/server/workflows/service", async (original) => ({
  ...(await original<typeof import("~/server/workflows/service")>()),
  startAiJob: mocks.startAiJob,
}));

const userId = `automatic-review-${randomUUID()}`;
const workspaceId = randomUUID();
const repositoryId = randomUUID();
const pullRequestId = randomUUID();
const target = { repositoryId, pullRequestNumber: 7 };
const enabledAt = new Date(Date.now() - 60 * 60_000);
let version = 0;

/** Publishes the pull request's next revision with one reviewable unit. */
async function publishRevision(createdAt = new Date()) {
  version += 1;
  const id = randomUUID();
  await db.insert(reviewSnapshots).values({
    id,
    pullRequestId,
    headSha: version.toString(16).padStart(40, "0"),
    baseSha: "b".repeat(40),
    version,
    createdAt,
  });
  await insertUnits([
    {
      id: randomUUID(),
      snapshotId: id,
      stableKey: `src/review.ts:function:review${version}`,
      path: "src/review.ts",
      language: "typescript",
      kind: "function",
      name: `review${version}`,
      startLine: 1,
      endLine: 20,
      contentHash: "c".repeat(64),
      semanticHash: "d".repeat(64),
      reviewOrder: 1,
    },
  ]);
  return id;
}

/** Ends every review of the pull request. */
async function finishReviews() {
  await db
    .update(aiJobs)
    .set({ status: "completed" })
    .where(eq(aiJobs.pullRequestId, pullRequestId));
}

/** Lists the pull request's reviews, newest first. */
function reviews() {
  return db.query.aiJobs.findMany({
    where: eq(aiJobs.pullRequestId, pullRequestId),
    orderBy: (table, { desc }) => desc(table.createdAt),
  });
}

/** Reads what the repository's settings page would show. */
async function lastError() {
  const repository = await db.query.repositories.findFirst({
    columns: { automaticReviewLastError: true },
    where: eq(repositories.id, repositoryId),
  });
  return repository?.automaticReviewLastError;
}

beforeAll(async () => {
  await db.insert(managedAiModels).values({
    modelId: mocks.modelId,
    name: "Automatic review integration model",
    contextLength: 128_000,
    promptNanoUsdPerToken: 1,
    completionNanoUsdPerToken: 1,
    supportsTools: true,
    synchronizedAt: new Date(),
  });
  await db.insert(users).values({ id: userId });
  await db.insert(workspaces).values({
    id: workspaceId,
    ownerId: userId,
    name: "Automatic reviews",
    slug: `automatic-reviews-${randomUUID()}`,
  });
  await db
    .insert(workspaceMembers)
    .values({ workspaceId, userId, role: "owner" });
  const connectionId = randomUUID();
  await db.insert(providerConnections).values({
    id: connectionId,
    workspaceId,
    provider: "github",
    externalAccountId: `automatic-${randomUUID()}`,
    displayName: "Automatic reviews",
  });
  await db.insert(repositories).values({
    id: repositoryId,
    workspaceId,
    connectionId,
    externalId: `repository-${randomUUID()}`,
    owner: "reviewduck",
    name: "automatic-reviews",
    defaultBranch: "main",
    webUrl: "https://github.com/reviewduck/automatic-reviews",
  });
});

beforeEach(async () => {
  vi.clearAllMocks();
  mocks.tier.mockResolvedValue("pro");
  mocks.startAiJob.mockResolvedValue({ workflowRunId: "run" });
  version = 0;
  await db.delete(pullRequests).where(eq(pullRequests.id, pullRequestId));
  await db
    .delete(aiPreferences)
    .where(eq(aiPreferences.workspaceId, workspaceId));
  await db
    .update(repositories)
    .set({
      automaticReviewUserId: userId,
      automaticReviewEnabledAt: enabledAt,
      automaticReviewLastError: null,
    })
    .where(eq(repositories.id, repositoryId));
  await db.insert(pullRequests).values({
    id: pullRequestId,
    repositoryId,
    externalId: `pull-request-${randomUUID()}`,
    number: target.pullRequestNumber,
    title: "Automatic review",
    authorLogin: "reviewduck",
    sourceBranch: "feature",
    targetBranch: "main",
    headSha: "a".repeat(40),
    baseSha: "b".repeat(40),
    webUrl: "https://github.com/reviewduck/automatic-reviews/pull/7",
  });
});

afterAll(async () => {
  await db.delete(workspaces).where(eq(workspaces.id, workspaceId));
  await db.delete(users).where(eq(users.id, userId));
  await db
    .delete(managedAiModels)
    .where(eq(managedAiModels.modelId, mocks.modelId));
});

describe("startAutomaticReview", () => {
  it("reviews a new revision once, as the member who turned it on", async () => {
    const snapshotId = await publishRevision();
    await expect(startAutomaticReview(db, target)).resolves.toBe("started");

    const [job, ...others] = await reviews();
    expect(others).toEqual([]);
    expect(job).toMatchObject({
      automatic: true,
      kind: "review",
      snapshotId,
      userId,
    });
    expect(mocks.startAiJob).toHaveBeenCalledWith(expect.anything(), job?.id);

    await db
      .update(aiJobs)
      .set({ status: "completed" })
      .where(eq(aiJobs.pullRequestId, pullRequestId));
    await expect(startAutomaticReview(db, target)).resolves.toBe("reviewed");
    await expect(reviews()).resolves.toHaveLength(1);
  });

  it("finishes a start that was interrupted before its workflow existed", async () => {
    await publishRevision();
    await startAutomaticReview(db, target);
    mocks.startAiJob.mockClear();

    await expect(startAutomaticReview(db, target)).resolves.toBe("started");
    const [job, ...others] = await reviews();
    expect(others).toEqual([]);
    expect(mocks.startAiJob).toHaveBeenCalledWith(expect.anything(), job?.id);
  });

  it("does nothing while the repository has it turned off", async () => {
    await publishRevision();
    await db
      .update(repositories)
      .set({ automaticReviewUserId: null, automaticReviewEnabledAt: null })
      .where(eq(repositories.id, repositoryId));
    await expect(startAutomaticReview(db, target)).resolves.toBe("off");
    await expect(reviews()).resolves.toEqual([]);
  });

  it("leaves revisions from before it was turned on alone", async () => {
    await publishRevision(new Date(enabledAt.getTime() - 60_000));
    await expect(startAutomaticReview(db, target)).resolves.toBe("unchanged");
    await publishRevision();
    await expect(startAutomaticReview(db, target)).resolves.toBe("started");
  });

  it.each(["draft", "merged", "closed"] as const)(
    "does not review a %s pull request",
    async (state) => {
      await publishRevision();
      await db
        .update(pullRequests)
        .set({ state })
        .where(eq(pullRequests.id, pullRequestId));
      await expect(startAutomaticReview(db, target)).resolves.toBe("not_ready");
      await expect(reviews()).resolves.toEqual([]);
    },
  );

  it("waits for a running review of an older revision to end", async () => {
    await publishRevision();
    await startAutomaticReview(db, target);
    const [running] = await reviews();
    const next = await publishRevision();
    await expect(startAutomaticReview(db, target)).resolves.toBe("running");
    await expect(reviews()).resolves.toHaveLength(1);

    await db
      .update(aiJobs)
      .set({ status: "completed" })
      .where(eq(aiJobs.id, running?.id ?? ""));
    await expect(startAutomaticReview(db, target)).resolves.toBe("started");
    expect((await reviews())[0]?.snapshotId).toBe(next);
  });

  it("is joined by a teammate who asks for a review while it runs", async () => {
    const teammateId = `automatic-review-teammate-${randomUUID()}`;
    await db.insert(users).values({ id: teammateId });
    await db
      .insert(workspaceMembers)
      .values({ workspaceId, userId: teammateId, role: "member" });
    const request = {
      pullRequestId,
      kind: "review" as const,
      userId: teammateId,
      subscribed: true,
      planTier: "pro" as const,
    };
    await publishRevision();
    await startAutomaticReview(db, target);
    const [running] = await reviews();
    const joined = await createCaller({
      auth: { userId: teammateId, has: () => true },
      db,
      headers: new Headers(),
    }).ai.start({ pullRequestId, kind: "review" });
    expect(joined.id).toBe(running?.id);
    for (const hidden of [
      "actualMicroUsd",
      "reservedInputTokens",
      "reservedMicroUsd",
      "reservedOutputTokens",
      "workflowStartToken",
    ]) {
      expect(joined).not.toHaveProperty(hidden);
    }

    await db
      .update(aiJobs)
      .set({ status: "completed" })
      .where(eq(aiJobs.pullRequestId, pullRequestId));
    await expect(createAiJob(db, request)).resolves.toMatchObject({
      automatic: false,
      userId: teammateId,
    });
    await db.delete(users).where(eq(users.id, teammateId));
  });

  it("pauses after several in a row until a person starts a review", async () => {
    for (let index = 0; index < AUTOMATIC_REVIEW_PAUSE_AFTER; index += 1) {
      await publishRevision();
      await expect(startAutomaticReview(db, target)).resolves.toBe("started");
      // Retention deletes a review together with the revision it is about.
      await db
        .delete(reviewSnapshots)
        .where(eq(reviewSnapshots.pullRequestId, pullRequestId));
    }
    await publishRevision();
    await expect(startAutomaticReview(db, target)).resolves.toBe("paused");

    await createAiJob(db, {
      pullRequestId,
      kind: "review",
      userId,
      subscribed: true,
      planTier: "pro",
    });
    await finishReviews();
    await publishRevision();
    await expect(startAutomaticReview(db, target)).resolves.toBe("started");
  });

  it("records a refusal on the repository and clears it on the next start", async () => {
    await publishRevision();
    await db.insert(aiPreferences).values({ workspaceId, mode: "off" });
    await expect(startAutomaticReview(db, target)).resolves.toBe("refused");
    await expect(lastError()).resolves.toBe(AI_ASSISTANCE_OFF_MESSAGE);
    await expect(reviews()).resolves.toEqual([]);

    await db
      .update(aiPreferences)
      .set({ mode: "on_demand" })
      .where(eq(aiPreferences.workspaceId, workspaceId));
    await expect(startAutomaticReview(db, target)).resolves.toBe("started");
    await expect(lastError()).resolves.toBeNull();
  });

  it("rethrows an unexpected failure so its step can retry", async () => {
    await publishRevision();
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    mocks.tier.mockRejectedValueOnce(new Error("Billing is unreachable"));
    await expect(startAutomaticReview(db, target)).rejects.toThrow(
      "Billing is unreachable",
    );
    await expect(lastError()).resolves.toBe(
      "The last automatic review could not start.",
    );
    await expect(startAutomaticReview(db, target)).resolves.toBe("started");
  });
});

describe("the repository setting", () => {
  /** Calls the API as the workspace owner, on a paid plan or not. */
  function owner(paid: boolean) {
    return createCaller({
      auth: { userId, has: () => paid },
      db,
      headers: new Headers(),
    }).provider;
  }

  it("covers only revisions published after it was turned on", async () => {
    await owner(true).updateRepositoryAutomaticReviews({
      repositoryId,
      enabled: false,
    });
    await publishRevision(new Date(Date.now() - 60_000));
    await expect(startAutomaticReview(db, target)).resolves.toBe("off");

    await owner(true).updateRepositoryAutomaticReviews({
      repositoryId,
      enabled: true,
    });
    await expect(startAutomaticReview(db, target)).resolves.toBe("unchanged");
    await expect(owner(true).listImportedRepositories()).resolves.toMatchObject(
      [{ id: repositoryId, automaticReviews: true }],
    );
    await publishRevision(new Date(Date.now() + 60_000));
    await expect(startAutomaticReview(db, target)).resolves.toBe("started");
  });

  it("is refused to an account that may not run deep reviews", async () => {
    await expect(
      owner(false).updateRepositoryAutomaticReviews({
        repositoryId,
        enabled: true,
      }),
    ).rejects.toThrow("Deep review requires a paid plan");
    await expect(
      owner(false).updateRepositoryAutomaticReviews({
        repositoryId,
        enabled: false,
      }),
    ).resolves.toEqual({ id: repositoryId, automaticReviews: false });
  });

  it("cannot be changed from another workspace", async () => {
    const strangerId = `automatic-review-stranger-${randomUUID()}`;
    const strangerWorkspaceId = randomUUID();
    await db.insert(users).values({ id: strangerId });
    await db.insert(workspaces).values({
      id: strangerWorkspaceId,
      ownerId: strangerId,
      name: "Elsewhere",
      slug: `elsewhere-${randomUUID()}`,
    });
    await db.insert(workspaceMembers).values({
      workspaceId: strangerWorkspaceId,
      userId: strangerId,
      role: "owner",
    });
    const stranger = createCaller({
      auth: { userId: strangerId, has: () => true },
      db,
      headers: new Headers(),
    });
    await expect(
      stranger.provider.updateRepositoryAutomaticReviews({
        repositoryId,
        enabled: false,
      }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    await db.delete(workspaces).where(eq(workspaces.id, strangerWorkspaceId));
    await db.delete(users).where(eq(users.id, strangerId));
  });
});
