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
  aiUsage,
  pullRequests,
  repositories,
  signOffs,
  users,
  workspaces,
} from "@/drizzle/schema";
import { AUTOMATIC_REVIEW_PAUSE_AFTER } from "~/lib/automatic-reviews";
import type { MergeCheckConditions } from "~/lib/merge-check";
import { MONTHLY_ALLOWANCE_USED_MESSAGE } from "~/server/ai/monthly-usage";
import { managedAiMonthlyTokenLimit } from "~/server/ai/plan";
import { mergeCheckRouter } from "~/server/api/routers/merge-check";
import { createCallerFactory } from "~/server/api/trpc";
import { db } from "~/server/db";
import {
  ProviderError,
  type ProviderStatusReport,
} from "~/server/providers/types";
import { createAiReviewFixture } from "~/test/ai-review-fixture";
import {
  createMovedCodeFixture,
  publishFixtureRevision,
} from "~/test/moved-code-fixture";
import { dismissFinding } from "./dismissals";
import { recordSignOffChanges, reviewStatsTransaction } from "./experience";
import { updateMergeCheck } from "./merge-check";
import {
  acceptReviewCheckResult,
  listReviewChecks,
  recordReviewCheckResults,
  removeReviewCheck,
  reviewCheckResultsOf,
  saveReviewCheck,
} from "./review-checks";
import { loadSnapshotUnits } from "./snapshot-units";

const provider = vi.hoisted(() => ({
  open: vi.fn(),
  reportStatus: vi.fn<(input: ProviderStatusReport) => Promise<void>>(),
}));
vi.mock("~/server/providers/credentials", async (importOriginal) => ({
  ...(await importOriginal<typeof import("~/server/providers/credentials")>()),
  providerForStatusReports: provider.open,
}));

const plan = vi.hoisted(() => ({ tier: vi.fn() }));
vi.mock("~/server/ai/plan", async (importOriginal) => ({
  ...(await importOriginal<typeof import("~/server/ai/plan")>()),
  managedAiPlanTierForUser: plan.tier,
}));

const background = vi.hoisted(() => ({ work: [] as Promise<void>[] }));
vi.mock("~/server/after-response", () => ({
  /** Starts the work at once and keeps it, so a test can wait for it. */
  afterResponse: (work: () => Promise<void>) => {
    background.work.push(work());
  },
}));

const newestSha = "c".repeat(40);
let ownerId: string;
let workspaceId: string;
let pullRequestId: string;
let repositoryId: string;
let snapshotId: string;

/** Calls the settings procedures as the workspace's owner. */
function settings() {
  return createCallerFactory(mergeCheckRouter)({
    db,
    auth: { userId: ownerId, has: () => true },
    headers: new Headers(),
  });
}

/** Sets the repository's conditions without reporting anything. */
async function require(conditions: Partial<MergeCheckConditions>) {
  await db
    .update(repositories)
    .set({
      mergeCheckSeverity: conditions.severity ?? null,
      mergeCheckReviewChecks: conditions.checks ?? false,
      mergeCheckSignOffs: conditions.signOffs ?? false,
      mergeCheckLastError: null,
      automaticReviewEnabledAt: null,
      automaticReviewUserId: null,
      automaticReviewLastError: null,
    })
    .where(eq(repositories.id, repositoryId));
}

/** Reads the reported statuses, oldest first. */
function reported() {
  return provider.reportStatus.mock.calls.map(
    ([{ description, headSha, state }]) =>
      `${headSha[0]} ${state}: ${description}`,
  );
}

/** Waits for the reports that follow a response. */
async function backgroundReports() {
  await Promise.all(background.work.splice(0));
}

/** Reviews the newest revision, finding what is given. */
function review(
  input: Partial<Parameters<typeof createAiReviewFixture>[0]> = {},
) {
  return createAiReviewFixture({
    workspaceId,
    pullRequestId,
    snapshotId,
    userId: ownerId,
    ...input,
  });
}

/** Signs off units of the newest revision. */
async function signOff(units: Awaited<ReturnType<typeof loadSnapshotUnits>>) {
  await db.insert(signOffs).values(
    units.map((unit) => ({
      userId: ownerId,
      pullRequestId,
      semanticHash: unit.semanticHash,
      stableKey: unit.stableKey,
      unitVersionId: unit.id,
    })),
  );
}

beforeAll(async () => {
  ({ ownerId, workspaceId, pullRequestId } = await createMovedCodeFixture());
  const pullRequest = await db.query.pullRequests.findFirst({
    where: eq(pullRequests.id, pullRequestId),
  });
  if (!pullRequest) throw new Error("Pull request missing");
  repositoryId = pullRequest.repositoryId;
  ({ snapshotId } = await publishFixtureRevision({
    workspaceId,
    pullRequestId,
    headSha: newestSha,
    version: 2,
    files: [
      {
        path: "src/a.ts",
        content:
          "export function a() {\n  return 1;\n}\n\nexport function b() {\n  return 2;\n}",
        changeType: "added",
      },
    ],
  }));
});

beforeEach(async () => {
  provider.reportStatus.mockReset().mockResolvedValue(undefined);
  provider.open.mockReset().mockResolvedValue({
    reportStatus: provider.reportStatus,
  });
  await db.delete(aiJobs).where(eq(aiJobs.workspaceId, workspaceId));
  await db.delete(signOffs).where(eq(signOffs.pullRequestId, pullRequestId));
  await db
    .update(pullRequests)
    .set({ automaticReviewsInRow: 0, mergeCheckReported: null, state: "open" })
    .where(eq(pullRequests.id, pullRequestId));
  await require({});
});

afterAll(async () => {
  await db.delete(pullRequests).where(eq(pullRequests.id, pullRequestId));
  await db.delete(workspaces).where(eq(workspaces.id, workspaceId));
  await db.delete(users).where(eq(users.id, ownerId));
});

describe("updateMergeCheck", () => {
  it("reports nothing without conditions or on a merged pull request", async () => {
    await updateMergeCheck(db, pullRequestId);
    await require({ severity: "critical" });
    await db
      .update(pullRequests)
      .set({ state: "merged" })
      .where(eq(pullRequests.id, pullRequestId));
    await updateMergeCheck(db, pullRequestId);
    expect(provider.open).not.toHaveBeenCalled();
  });

  it("follows the newest review of the newest revision", async () => {
    await require({ severity: "critical" });
    await updateMergeCheck(db, pullRequestId);
    await updateMergeCheck(db, pullRequestId);
    const { findingIds } = await review({
      findings: [
        { severity: "critical", title: "Loses money" },
        { severity: "high", title: "Slow" },
      ],
    });
    await updateMergeCheck(db, pullRequestId);
    expect(reported()).toEqual([
      "c pending: Waiting for an AI review of this revision",
      "c failure: 1 open finding: 1 critical",
    ]);

    await dismissFinding(db, {
      findingId: findingIds[0] ?? "",
      userId: ownerId,
      dismissal: "incorrect",
      note: null,
    });
    await backgroundReports();
    expect(reported().at(-1)).toBe("c success: No critical finding is open");
  });

  it("says when a review of the newest revision is running", async () => {
    await require({ severity: "critical" });
    const { jobId } = await review();
    await db
      .update(aiJobs)
      .set({ status: "running" })
      .where(eq(aiJobs.id, jobId));
    await updateMergeCheck(db, pullRequestId);
    expect(reported()).toEqual([
      "c pending: An AI review of this revision is running",
    ]);
  });

  it("says when a person has to start the next review", async () => {
    await require({ severity: "critical" });
    await db
      .update(pullRequests)
      .set({ automaticReviewsInRow: AUTOMATIC_REVIEW_PAUSE_AFTER })
      .where(eq(pullRequests.id, pullRequestId));
    // Without automatic reviews there is nothing to pause.
    await updateMergeCheck(db, pullRequestId);
    await db
      .update(repositories)
      .set({ automaticReviewEnabledAt: new Date() })
      .where(eq(repositories.id, repositoryId));
    await updateMergeCheck(db, pullRequestId);
    expect(reported()).toEqual([
      "c pending: Waiting for an AI review of this revision",
      "c pending: Automatic reviews are paused; start one in ReviewDuck",
    ]);
  });

  it("says that the allowance is used up for as long as it is", async () => {
    plan.tier.mockResolvedValue("free");
    await require({ severity: "critical" });
    await db
      .update(repositories)
      .set({
        automaticReviewEnabledAt: new Date(),
        automaticReviewUserId: ownerId,
        automaticReviewLastError: MONTHLY_ALLOWANCE_USED_MESSAGE,
      })
      .where(eq(repositories.id, repositoryId));
    const day = new Date();
    day.setUTCHours(0, 0, 0, 0);
    await db.insert(aiUsage).values({
      workspaceId,
      userId: ownerId,
      day,
      inputTokens: managedAiMonthlyTokenLimit("free"),
    });
    await updateMergeCheck(db, pullRequestId);
    // The refusal is still recorded when a larger plan makes room again.
    plan.tier.mockResolvedValue("pro");
    await updateMergeCheck(db, pullRequestId);
    expect(reported()).toEqual([
      expect.stringMatching(
        /^c pending: Not reviewed: the monthly AI allowance is used up until \w+ 1$/,
      ),
      "c pending: Waiting for an AI review of this revision",
    ]);
    await db.delete(aiUsage).where(eq(aiUsage.userId, ownerId));
  });

  it("does not pass on a review that left files out", async () => {
    await require({ severity: "high" });
    await review({ terminalState: "partial" });
    await updateMergeCheck(db, pullRequestId);
    expect(reported()).toEqual([
      "c pending: The AI review did not cover every file; run it again",
    ]);
  });

  it("holds back until every check passes or is accepted", async () => {
    await require({ checks: true });
    await saveReviewCheck(db, {
      workspaceId,
      repositoryId,
      name: "Changelog",
      instructions: "Has an entry in CHANGELOG.md",
    });
    await backgroundReports();
    const [check] = await listReviewChecks(db, repositoryId);
    if (!check) throw new Error("Check missing");
    const { jobId } = await review();
    await updateMergeCheck(db, pullRequestId);
    await recordReviewCheckResults(db, { id: jobId, workspaceId }, [
      {
        check,
        outcome: "failed",
        explanation: "No entry.",
        acceptedAt: null,
        acceptedBy: null,
      },
    ]);
    await updateMergeCheck(db, pullRequestId);
    const [result] = await reviewCheckResultsOf(db, jobId);
    await acceptReviewCheckResult(db, {
      accepted: true,
      resultId: result?.id ?? "",
      userId: ownerId,
    });
    await backgroundReports();
    await acceptReviewCheckResult(db, {
      accepted: false,
      resultId: result?.id ?? "",
      userId: ownerId,
    });
    await backgroundReports();
    // A new name asks the same; new instructions need a new answer.
    const saved = {
      ...check,
      name: "Release notes",
      workspaceId,
      repositoryId,
    };
    await saveReviewCheck(db, saved);
    await backgroundReports();
    await saveReviewCheck(db, { ...saved, instructions: "Has a migration" });
    await backgroundReports();
    // Without the check, nothing is left to pass.
    await removeReviewCheck(db, { id: check.id, workspaceId });
    await backgroundReports();
    expect(reported()).toEqual([
      "c pending: Waiting for an AI review of this revision",
      "c pending: The AI review did not run every check; run it again",
      "c failure: 1 check failed",
      "c success: Every check passes",
      "c failure: 1 check failed",
      "c pending: The AI review did not run every check; run it again",
      "c success: Every check passes",
    ]);
  });

  it("counts a unit once anybody signed it off", async () => {
    await require({ signOffs: true });
    const [first, ...rest] = await loadSnapshotUnits(db, { snapshotId });
    if (!first) throw new Error("Units missing");
    await signOff([first]);
    await updateMergeCheck(db, pullRequestId);
    await signOff(rest);
    await updateMergeCheck(db, pullRequestId);
    expect(reported()).toEqual([
      "c pending: Waiting for every unit to be signed off",
      "c success: Every unit is signed off",
    ]);
  });

  it("follows a sign-off that was taken back", async () => {
    await require({ signOffs: true });
    const units = await loadSnapshotUnits(db, { snapshotId });
    await signOff(units);
    await updateMergeCheck(db, pullRequestId);
    await reviewStatsTransaction(db, ownerId, async (tx) => {
      const withdrawn = await tx
        .update(signOffs)
        .set({ invalidatedAt: new Date() })
        .where(eq(signOffs.unitVersionId, units[0]?.id ?? ""))
        .returning({ id: signOffs.id });
      recordSignOffChanges(tx, { removed: withdrawn.map(({ id }) => id) });
    });
    await backgroundReports();
    expect(reported()).toEqual([
      "c success: Every unit is signed off",
      "c pending: Waiting for every unit to be signed off",
    ]);
  });

  it("corrects a report that was overtaken while it was under way", async () => {
    await require({ severity: "critical" });
    provider.reportStatus.mockImplementationOnce(async () => {
      await review();
    });
    await updateMergeCheck(db, pullRequestId);
    expect(reported()).toEqual([
      "c pending: Waiting for an AI review of this revision",
      "c success: No critical finding is open",
    ]);
  });
});

describe("merge check settings", () => {
  it("reports on the open pull requests as soon as they are saved", async () => {
    await expect(
      settings().save({
        repositoryId,
        severity: "high",
        checks: false,
        signOffs: false,
      }),
    ).resolves.toBeUndefined();
    await expect(settings().settings({ repositoryId })).resolves.toEqual({
      severity: "high",
      checks: false,
      signOffs: false,
      lastError: null,
    });
    // A provider may still require the status once the conditions are gone.
    await settings().save({
      repositoryId,
      severity: null,
      checks: false,
      signOffs: false,
    });
    expect(reported()).toEqual([
      "c pending: Waiting for an AI review of this revision",
      "c success: This repository no longer has merge conditions",
    ]);
  });

  it("tells what the provider needs and tries again later", async () => {
    provider.reportStatus.mockRejectedValueOnce(
      new ProviderError("github", "403 Forbidden", 403),
    );
    await settings().save({
      repositoryId,
      severity: "high",
      checks: false,
      signOffs: false,
    });
    await expect(settings().settings({ repositoryId })).resolves.toMatchObject({
      lastError: expect.stringContaining("write access to commit statuses"),
    });
    await updateMergeCheck(db, pullRequestId);
    await expect(settings().settings({ repositoryId })).resolves.toMatchObject({
      lastError: null,
    });
    expect(reported()).toHaveLength(2);
  });
});
