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
  aiReviewFindings,
  aiReviewItems,
  pullRequests,
  reviewComments,
  reviewSnapshots,
  users,
  workspaces,
} from "@/drizzle/schema";
import { CURRENT_AI_AGENT_VERSION } from "~/server/ai/service";
import type { SourceFile } from "~/server/analysis/types";
import { db } from "~/server/db";
import { providerCommentBody } from "~/server/review/comments";
import {
  dismissFinding,
  listRepositoryLearnings,
  restoreFinding,
} from "~/server/review/dismissals";
import { loadSnapshotUnits } from "~/server/review/snapshot-units";
import { sealVaultSecret } from "~/server/security/vault";
import {
  createMovedCodeFixture,
  publishFixtureRevision,
} from "~/test/moved-code-fixture";
import { resolveAddressedThreads } from "./addressed-threads";
import { followUpEarlierFindings } from "./earlier-findings";
import { latestDeepReview } from "./latest-review";
import { deepReviewRunPayload } from "./payload";

const model = vi.hoisted(() => ({ generateText: vi.fn() }));
const provider = vi.hoisted(() => ({
  listInlineCommentThreads: vi.fn(),
  setInlineThreadResolution: vi.fn(),
}));

vi.mock("ai", async (importOriginal) => ({
  ...(await importOriginal<typeof import("ai")>()),
  generateText: model.generateText,
}));
vi.mock("~/server/ai/models", async (importOriginal) => ({
  ...(await importOriginal<typeof import("~/server/ai/models")>()),
  resolveAiModel: async () => ({ model: {}, providerOptions: {} }),
}));
vi.mock("~/server/providers/credentials", async (importOriginal) => ({
  ...(await importOriginal<typeof import("~/server/providers/credentials")>()),
  providerForConnection: async () => ({
    listRepositoryFiles: async () => [],
    getFileContent: async () => undefined,
  }),
}));
vi.mock("~/server/providers/user-credentials", () => ({
  providerForReviewerWrite: async () => ({ provider, publishedAs: "reviewer" }),
}));

const path = "src/refund.ts";
const stock = "export function stock(count: number) {\n  return count - 1;\n}";
const price =
  "export function price(amount: number) {\n  return amount * 1.25;\n}";
const refund =
  "export function refund(amount: number) {\n  charge(-amount);\n  return amount;\n}";

let userId: string;
let workspaceId: string;
let pullRequestId: string;
let version = 0;

/** Publishes the next revision of the reviewed file. */
async function publishRevision(functions: string[]) {
  version += 1;
  const file: SourceFile = {
    path,
    content: functions.join("\n\n"),
    changeType: "added",
  };
  const { snapshotId } = await publishFixtureRevision({
    workspaceId,
    pullRequestId,
    headSha: version.toString().repeat(40),
    version,
    files: [file],
  });
  return snapshotId;
}

/** Records a review of one revision, with one agent on the file. */
async function startReview(
  snapshotId: string,
  overrides: Partial<typeof aiJobs.$inferInsert> = {},
) {
  const id = randomUUID();
  const childJobId = randomUUID();
  const job = {
    workspaceId,
    pullRequestId,
    snapshotId,
    userId,
    agentVersion: CURRENT_AI_AGENT_VERSION,
    provider: "openrouter",
    model: "test",
  };
  await db.insert(aiJobs).values({
    ...job,
    id,
    kind: "review",
    status: "completed",
    deepReviewTerminalState: "complete",
    ...overrides,
  });
  await db
    .insert(aiJobs)
    .values({ ...job, id: childJobId, kind: "review_file", parentJobId: id });
  const [item] = await db
    .insert(aiReviewItems)
    .values({
      workspaceId,
      parentJobId: id,
      childJobId,
      path,
      changeType: "added",
      fingerprint: "f".repeat(64),
      state: "completed",
    })
    .returning({ id: aiReviewItems.id });
  if (!item) throw new Error("Review item missing");
  return { id, childJobId, itemId: item.id, snapshotId };
}

/** Reports a finding on the unit that has this name in the reviewed revision. */
async function reportFinding(
  review: Awaited<ReturnType<typeof startReview>>,
  finding: { unit: string; code: string; title: string; orderIndex: number },
) {
  const [unit] = (
    await loadSnapshotUnits(db, { snapshotId: review.snapshotId })
  ).filter(({ name }) => name === finding.unit);
  if (!unit) throw new Error(`Unit ${finding.unit} missing`);
  const id = randomUUID();
  await db.insert(aiReviewFindings).values({
    id,
    itemId: review.itemId,
    jobId: review.childJobId,
    workspaceId,
    path,
    severity: "high",
    category: "bug",
    state: "anchored",
    anchorTier: "unit_current",
    anchorSide: "current",
    startLine: unit.startLine + 1,
    endLine: unit.startLine + 1,
    unitVersionId: unit.id,
    orderIndex: finding.orderIndex,
    encryptedContent: await sealVaultSecret(
      { workspaceId, recordId: id, provider: "ai-review-finding" },
      JSON.stringify({
        title: finding.title,
        body: "Details",
        existingCode: finding.code,
      }),
    ),
  });
  return { id, unit };
}

/** Records the comment a finding was published in. */
async function publishFinding(aiJobId: string, aiFindingIndex: number) {
  const id = randomUUID();
  await db.insert(reviewComments).values({
    id,
    pullRequestId,
    userId,
    aiJobId,
    aiFindingIndex,
    source: "ai",
    body: "Finding",
    line: 2,
    status: "published",
    providerExternalId: "thread",
    publishedAs: "reviewer",
  });
  return id;
}

/** Answers the finding check: the findings with these titles are disproved. */
function refuting(...titles: string[]) {
  model.generateText.mockImplementation(
    async ({ prompt }: { prompt: string }) => ({
      text: JSON.stringify({
        votes: [
          ...prompt.matchAll(/<finding id="([^"]+)">\s*<content>([^\n]+)/g),
        ].map(([, id, title]) =>
          titles.includes(title ?? "")
            ? {
                id,
                verdict: "refuted",
                refutation: "The code guards against it.",
                evidencePath: path,
                evidenceLine: 2,
              }
            : { id, verdict: "not_refuted" },
        ),
      }),
      usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
    }),
  );
}

beforeAll(async () => {
  const fixture = await createMovedCodeFixture();
  userId = fixture.ownerId;
  workspaceId = fixture.workspaceId;
  pullRequestId = fixture.pullRequestId;
});

beforeEach(async () => {
  vi.clearAllMocks();
  version = 0;
  await db.delete(aiJobs).where(eq(aiJobs.workspaceId, workspaceId));
  await db
    .delete(reviewSnapshots)
    .where(eq(reviewSnapshots.pullRequestId, pullRequestId));
  await db
    .delete(aiPreferences)
    .where(eq(aiPreferences.workspaceId, workspaceId));
  refuting();
});

afterAll(async () => {
  await db.delete(pullRequests).where(eq(pullRequests.id, pullRequestId));
  await db.delete(workspaces).where(eq(workspaces.id, workspaceId));
  await db.delete(users).where(eq(users.id, userId));
});

describe("followUpEarlierFindings", () => {
  it("carries over what stands and settles what was fixed", async () => {
    const first = await startReview(
      await publishRevision([stock, price, refund]),
    );
    await reportFinding(first, {
      unit: "stock",
      code: "  return count - 1;",
      title: "Stock can go negative",
      orderIndex: 0,
    });
    await reportFinding(first, {
      unit: "price",
      code: "  return amount * 1.25;",
      title: "The tax rate is fixed",
      orderIndex: 1,
    });
    await reportFinding(first, {
      unit: "refund",
      code: "  charge(-amount);",
      title: "Refunds are not bounded",
      orderIndex: 2,
    });
    await publishFinding(first.id, 0);

    const second = await startReview(
      await publishRevision([
        "// Prices",
        stock,
        price.replace("1.25", "taxRate()"),
        refund.replace("  return", "  audit(amount);\n  return"),
      ]),
    );
    refuting("The tax rate is fixed");

    await expect(
      followUpEarlierFindings(db, second.id, { judge: true }),
    ).resolves.toEqual({ open: 2, addressed: 1, outdated: 0 });
    // Code that only moved needs no second opinion.
    expect(model.generateText).toHaveBeenCalledOnce();
    expect(model.generateText.mock.calls[0]?.[0].prompt).not.toContain(
      "Stock can go negative",
    );

    const job = await db.query.aiJobs.findFirst({
      where: eq(aiJobs.id, second.id),
    });
    if (!job) throw new Error("Review missing");
    const run = await deepReviewRunPayload(db, job);
    expect(
      run.findings.map(({ title, startLine, reportedBefore, publishable }) => ({
        title,
        startLine,
        reportedBefore,
        publishable,
      })),
    ).toEqual(
      expect.arrayContaining([
        {
          title: "Stock can go negative",
          startLine: 4,
          reportedBefore: true,
          publishable: true,
        },
        {
          title: "Refunds are not bounded",
          startLine: 12,
          reportedBefore: true,
          publishable: true,
        },
      ]),
    );
    expect(run.findings).toHaveLength(2);
    // The published comment still counts for the carried finding.
    expect(run.publishedFindingIds).toEqual([
      run.findings.find(({ title }) => title === "Stock can go negative")?.id,
    ]);
    expect(run.settledFindings).toEqual([
      expect.objectContaining({
        title: "The tax rate is fixed",
        followUp: "addressed",
      }),
    ]);

    // A repeated step settles nothing twice.
    await expect(
      followUpEarlierFindings(db, second.id, { judge: true }),
    ).resolves.toEqual({ open: 0, addressed: 0, outdated: 0 });
    expect((await deepReviewRunPayload(db, job)).findings).toHaveLength(2);
  });

  it("keeps a dismissed finding dismissed without asking about it", async () => {
    const first = await startReview(await publishRevision([stock, price]));
    const kept = await reportFinding(first, {
      unit: "stock",
      code: "  return count - 1;",
      title: "Stock can go negative",
      orderIndex: 0,
    });
    const raisedAgain = await reportFinding(first, {
      unit: "price",
      code: "  return amount * 1.25;",
      title: "The tax rate is fixed",
      orderIndex: 1,
    });
    await dismissFinding(db, {
      findingId: kept.id,
      userId,
      dismissal: "intended",
      note: "Backorders are allowed.",
    });
    await dismissFinding(db, {
      findingId: raisedAgain.id,
      userId,
      dismissal: "minor",
      note: null,
    });

    const second = await startReview(
      await publishRevision([
        stock.replace("  return", "  audit(count);\n  return"),
        price,
      ]),
    );
    const repeated = await reportFinding(second, {
      unit: "price",
      code: "  return amount * 1.25;",
      title: "The tax rate is fixed",
      orderIndex: 0,
    });
    // Another defect on lines a dismissed finding is about still counts.
    const other = await reportFinding(second, {
      unit: "price",
      code: "  return amount * 1.25;",
      title: "Amounts lose cents",
      orderIndex: 1,
    });

    await expect(
      followUpEarlierFindings(db, second.id, { judge: true }),
    ).resolves.toEqual({ open: 0, addressed: 0, outdated: 0 });
    expect(model.generateText).not.toHaveBeenCalled();

    const job = await db.query.aiJobs.findFirst({
      where: eq(aiJobs.id, second.id),
    });
    if (!job) throw new Error("Review missing");
    const run = await deepReviewRunPayload(db, job);
    expect(run.findings.map(({ id }) => id)).toEqual([other.id]);
    expect(run.settledFindings).toEqual([]);
    expect(run.dismissedFindings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          dismissal: "intended",
          title: "Stock can go negative",
        }),
        expect.objectContaining({ dismissal: "minor", id: repeated.id }),
      ]),
    );
    expect(run.dismissedFindings).toHaveLength(2);

    // Restoring it here also takes back what the first review was taught.
    const carried = run.dismissedFindings.find(
      ({ dismissal }) => dismissal === "intended",
    );
    if (!carried) throw new Error("Carried finding missing");
    await restoreFinding(db, { findingId: carried.id, userId });
    const { repositoryId } = await db.query.pullRequests
      .findFirst({ where: eq(pullRequests.id, pullRequestId) })
      .then((row) => row ?? Promise.reject(new Error("Missing")));
    await expect(listRepositoryLearnings(db, repositoryId)).resolves.toEqual([
      expect.objectContaining({
        dismissal: "minor",
        note: null,
        path,
        title: "The tax rate is fixed",
      }),
    ]);
  });

  it("recognises a finding the review reported again", async () => {
    const first = await startReview(await publishRevision([refund]));
    await reportFinding(first, {
      unit: "refund",
      code: "  charge(-amount);",
      title: "Refunds are not bounded",
      orderIndex: 0,
    });
    const commentId = await publishFinding(first.id, 0);
    const second = await startReview(await publishRevision([refund, price]));
    const { id } = await reportFinding(second, {
      unit: "refund",
      code: "  charge(-amount);",
      title: "A refund may exceed the payment",
      orderIndex: 0,
    });

    await expect(
      followUpEarlierFindings(db, second.id, { judge: true }),
    ).resolves.toEqual({ open: 1, addressed: 0, outdated: 0 });
    const findings = await db.query.aiReviewFindings.findMany({
      where: eq(aiReviewFindings.itemId, second.itemId),
    });
    expect(findings).toEqual([
      expect.objectContaining({ id, reportedBefore: true, commentId }),
    ]);
    expect(model.generateText).not.toHaveBeenCalled();
  });

  it("asks no model after a review that ended early", async () => {
    const first = await startReview(await publishRevision([price, refund]));
    await reportFinding(first, {
      unit: "price",
      code: "  return amount * 1.25;",
      title: "The tax rate is fixed",
      orderIndex: 0,
    });
    const second = await startReview(
      await publishRevision([price.replace("1.25", "taxRate()"), refund]),
    );
    await expect(
      followUpEarlierFindings(db, second.id, { judge: false }),
    ).resolves.toEqual({ open: 0, addressed: 0, outdated: 1 });
    expect(model.generateText).not.toHaveBeenCalled();
  });
});

describe("latestDeepReview", () => {
  it("keeps listing standing findings until the new revision is reviewed", async () => {
    const first = await startReview(await publishRevision([stock, price]));
    await reportFinding(first, {
      unit: "stock",
      code: "  return count - 1;",
      title: "Stock can go negative",
      orderIndex: 0,
    });
    await reportFinding(first, {
      unit: "price",
      code: "  return amount * 1.25;",
      title: "The tax rate is fixed",
      orderIndex: 1,
    });
    const snapshotId = await publishRevision([
      stock,
      price.replace("1.25", "taxRate()"),
    ]);
    const units = await loadSnapshotUnits(db, { snapshotId });
    const scope = { pullRequestId, userId };
    const listed = [
      expect.objectContaining({
        title: "Stock can go negative",
        earlierRevision: "unchanged",
        startLine: 2,
        publishable: false,
        unitId: units.find(({ name }) => name === "stock")?.id,
      }),
      expect.objectContaining({
        title: "The tax rate is fixed",
        earlierRevision: "changed",
        startLine: null,
        unitId: units.find(({ name }) => name === "price")?.id,
      }),
    ];

    await expect(latestDeepReview(db, scope)).resolves.toMatchObject({
      jobId: first.id,
      outdatedHeadSha: "1".repeat(40),
      findings: listed,
    });

    const second = await startReview(snapshotId, {
      status: "running",
      deepReviewTerminalState: null,
    });
    await expect(latestDeepReview(db, scope)).resolves.toMatchObject({
      jobId: second.id,
      outdatedHeadSha: null,
      findings: listed,
    });

    await db
      .update(aiJobs)
      .set({ status: "completed", deepReviewTerminalState: "complete" })
      .where(eq(aiJobs.id, second.id));
    await expect(latestDeepReview(db, scope)).resolves.toMatchObject({
      jobId: second.id,
      findings: [],
    });
  });
});

describe("resolveAddressedThreads", () => {
  /** Finishes a second review that found the published finding addressed. */
  async function addressedReview() {
    const first = await startReview(await publishRevision([price]));
    await reportFinding(first, {
      unit: "price",
      code: "  return amount * 1.25;",
      title: "The tax rate is fixed",
      orderIndex: 0,
    });
    const commentId = await publishFinding(first.id, 0);
    const second = await startReview(
      await publishRevision([price.replace("1.25", "taxRate()")]),
    );
    refuting("The tax rate is fixed");
    await followUpEarlierFindings(db, second.id, { judge: true });
    return { id: second.id, commentId };
  }

  /** Lists the finding's conversation as the provider returns it. */
  function conversation(commentId: string, replies: number) {
    provider.listInlineCommentThreads.mockResolvedValue([
      {
        externalId: "thread",
        path,
        line: 2,
        side: "right",
        status: "open",
        comments: [
          { body: providerCommentBody("Finding", commentId) },
          ...Array.from({ length: replies }, () => ({ body: "Why?" })),
        ],
      },
    ]);
  }

  it.each([
    { replies: 0, automatic: true, resolved: 1 },
    { replies: 1, automatic: true, resolved: 0 },
    { replies: 0, automatic: false, resolved: 0 },
  ])(
    "resolves $resolved with $replies replies and automatic publishing $automatic",
    async ({ replies, automatic, resolved }) => {
      await db
        .insert(aiPreferences)
        .values({ workspaceId, autoPublishFindings: automatic });
      const { id, commentId } = await addressedReview();
      conversation(commentId, replies);
      await expect(resolveAddressedThreads(db, id)).resolves.toEqual({
        resolved,
      });
      expect(provider.setInlineThreadResolution).toHaveBeenCalledTimes(
        resolved,
      );
    },
  );
});
