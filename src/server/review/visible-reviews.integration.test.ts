import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  aiJobs,
  pullRequests,
  users,
  workspaceMembers,
  workspaces,
} from "@/drizzle/schema";
import { createCaller } from "~/server/api/root";
import { db } from "~/server/db";
import { createAiReviewFixture } from "~/test/ai-review-fixture";
import {
  createMovedCodeFixture,
  publishFixtureRevision,
} from "~/test/moved-code-fixture";
import { pressingFindings } from "./pressing-findings";
import {
  listReviewChecks,
  recordReviewCheckResults,
  reviewCheckResultsOf,
} from "./review-checks";

const teammateId = `integration-${randomUUID()}`;
const strangerId = `integration-${randomUUID()}`;
let ownerId: string;
let workspaceId: string;
let pullRequestId: string;
let snapshotId: string;

/** Calls the API as one person. */
function as(userId: string) {
  return createCaller({
    db,
    auth: { userId, has: () => true },
    headers: new Headers(),
  });
}

/** Records a finished review with one critical finding. */
async function review(userId: string, automatic: boolean) {
  const { findingIds, jobId } = await createAiReviewFixture({
    workspaceId,
    pullRequestId,
    snapshotId,
    userId,
    automatic,
    findings: [{ severity: "critical", title: "Off by one" }],
  });
  return { findingId: findingIds[0] ?? "", jobId };
}

/** Reads the review a person sees everywhere it is shown. */
async function shownTo(userId: string) {
  const { ai, review: reviews } = as(userId);
  const [status, history, runs, pressing, page] = await Promise.all([
    ai.reviewStatus({ pullRequestId }),
    ai.reviewHistory({ pullRequestId }),
    ai.reviewRuns({ pullRequestIds: [pullRequestId] }),
    pressingFindings(db, userId, [pullRequestId]),
    reviews.deepReviewFindings({ pullRequestId }).catch(() => null),
  ]);
  return {
    status: status?.id,
    history: history.map(({ id }) => id),
    runs: runs.map(({ id }) => id),
    critical: pressing.get(pullRequestId)?.critical,
    page: page?.jobId,
  };
}

beforeAll(async () => {
  ({ ownerId, workspaceId, pullRequestId } = await createMovedCodeFixture());
  ({ snapshotId } = await publishFixtureRevision({
    workspaceId,
    pullRequestId,
    headSha: "a".repeat(40),
    version: 2,
    files: [
      {
        path: "src/a.ts",
        content: "export const a = 1;",
        changeType: "added",
      },
    ],
  }));
  await db.insert(users).values([{ id: strangerId }, { id: teammateId }]);
});

beforeEach(async () => {
  await db.delete(aiJobs).where(eq(aiJobs.workspaceId, workspaceId));
  await db
    .insert(workspaceMembers)
    .values({ workspaceId, userId: teammateId, role: "member" })
    .onConflictDoNothing();
});

afterAll(async () => {
  await db.delete(pullRequests).where(eq(pullRequests.id, pullRequestId));
  await db.delete(workspaces).where(eq(workspaces.id, workspaceId));
  for (const id of [ownerId, strangerId, teammateId]) {
    await db.delete(users).where(eq(users.id, id));
  }
});

const nothing = {
  status: undefined,
  history: [],
  runs: [],
  critical: undefined,
  page: undefined,
};

describe("an automatic review", () => {
  it("is shown to everyone in the workspace and to nobody else", async () => {
    const { jobId } = await review(ownerId, true);
    const shown = {
      status: jobId,
      history: [jobId],
      runs: [jobId],
      critical: 1,
      page: jobId,
    };
    await expect(shownTo(ownerId)).resolves.toEqual(shown);
    await expect(shownTo(teammateId)).resolves.toEqual(shown);
    await expect(as(teammateId).ai.reviewRun({ jobId })).resolves.toMatchObject(
      { automatic: true, jobId },
    );

    await expect(shownTo(strangerId)).resolves.toEqual(nothing);
    await expect(as(strangerId).ai.reviewRun({ jobId })).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
  });

  it("is out of sight for someone who left the workspace", async () => {
    const { findingId } = await review(ownerId, true);
    await db
      .delete(workspaceMembers)
      .where(
        and(
          eq(workspaceMembers.workspaceId, workspaceId),
          eq(workspaceMembers.userId, teammateId),
        ),
      );
    await expect(shownTo(teammateId)).resolves.toEqual(nothing);
    await expect(
      as(teammateId).finding.dismiss({
        findingId,
        dismissal: "incorrect",
      }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  it("is triaged together", async () => {
    const { findingId } = await review(ownerId, true);
    await as(teammateId).finding.dismiss({
      findingId,
      dismissal: "intended",
    });
    const dismissed = await as(ownerId).review.deepReviewFindings({
      pullRequestId,
    });
    expect(dismissed).toMatchObject({
      findings: [],
      dismissedFindings: [{ id: findingId, dismissal: "intended" }],
    });
    await as(ownerId).finding.restore({ findingId });
    await expect(shownTo(teammateId)).resolves.toMatchObject({ critical: 1 });
  });

  it("lets a teammate accept what a check found", async () => {
    const { jobId } = await review(ownerId, true);
    const pullRequest = await db.query.pullRequests.findFirst({
      where: eq(pullRequests.id, pullRequestId),
    });
    const repositoryId = pullRequest?.repositoryId ?? "";
    await as(ownerId).check.save({
      repositoryId,
      name: "Changelog",
      instructions: "Every change is in the changelog.",
    });
    const [check] = await listReviewChecks(db, repositoryId);
    if (!check) throw new Error("Check missing");
    await recordReviewCheckResults(db, { id: jobId, workspaceId }, [
      {
        check,
        outcome: "failed",
        explanation: "No entry.",
        acceptedAt: null,
        acceptedBy: null,
      },
    ]);
    const [result] = await reviewCheckResultsOf(db, jobId);
    const accept = { accepted: true, resultId: result?.id ?? "" };
    await expect(as(strangerId).check.accept(accept)).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
    await as(teammateId).check.accept(accept);
    await expect(reviewCheckResultsOf(db, jobId)).resolves.toMatchObject([
      { accepted: true },
    ]);
  });

  it("is stopped only by the person it runs as", async () => {
    const { jobId } = await review(ownerId, true);
    await db
      .update(aiJobs)
      .set({ status: "running" })
      .where(eq(aiJobs.id, jobId));
    await expect(as(teammateId).ai.cancel({ jobId })).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
  });
});

describe("a review somebody started", () => {
  it("is shown only to them, over an automatic one before it", async () => {
    const automatic = await review(ownerId, true);
    const own = await review(teammateId, false);
    await expect(shownTo(teammateId)).resolves.toMatchObject({
      status: own.jobId,
      history: [own.jobId, automatic.jobId],
      page: own.jobId,
    });
    await expect(shownTo(ownerId)).resolves.toMatchObject({
      status: automatic.jobId,
      history: [automatic.jobId],
      page: automatic.jobId,
    });
    await expect(
      as(ownerId).ai.reviewRun({ jobId: own.jobId }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(
      as(ownerId).finding.dismiss({
        findingId: own.findingId,
        dismissal: "incorrect",
      }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
  });
});
