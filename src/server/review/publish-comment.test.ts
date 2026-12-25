import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  providerForReviewerWrite: vi.fn(),
  holdPublishedSnapshots: vi.fn(),
  providerScopeForUnit: vi.fn(),
  reviewUnitContainsLine: vi.fn(() => true),
  deepReviewFindingForPublication: vi.fn(),
  snapshotFileSources: vi.fn(),
}));

vi.mock("~/server/review/deep/payload", () => ({
  deepReviewFindingForPublication: mocks.deepReviewFindingForPublication,
}));

vi.mock("~/server/storage/snapshot-file-sources", () => ({
  snapshotFileSources: mocks.snapshotFileSources,
}));

vi.mock("~/server/providers/user-credentials", () => ({
  providerForReviewerWrite: mocks.providerForReviewerWrite,
}));

vi.mock("~/server/review/published-snapshots", () => ({
  holdPublishedSnapshots: mocks.holdPublishedSnapshots,
}));

vi.mock("~/server/review/provider-thread", () => ({
  providerScopeForUnit: mocks.providerScopeForUnit,
  reviewUnitContainsLine: mocks.reviewUnitContainsLine,
}));

import { LINE_OUTSIDE_DIFF_FAILURE } from "~/server/providers/http";
import { ProviderError } from "~/server/providers/types";
import { publishReviewComment } from "./publish-comment";

const userId = "reviewer-one";
const jobId = "00000000-0000-4000-8000-0000000000aa";
const publishedComment = {
  id: "00000000-0000-4000-8000-0000000000bb",
  status: "published" as const,
  publishedAs: "reviewer" as const,
  aiJobId: jobId,
  aiFindingIndex: 0,
  body: "**Title**\n\nBody",
};

const scope = {
  unitId: "unit-1",
  unitRowId: "unit-1",
  unitVersionId: null,
  path: "src/example.ts",
  startLine: 1,
  endLine: 40,
  relatedRanges: null,
  changeType: "modified" as const,
  snapshotId: "snap-1",
  snapshotHeadSha: "abc",
  snapshotBaseSha: "def",
  pullRequestId: "pr-1",
  pullRequestNumber: 1,
  headSha: "abc",
  baseSha: "def",
  repositoryExternalId: "repo-1",
  connection: {
    id: "conn-1",
    workspaceId: "ws-1",
    provider: "github" as const,
  },
};

const completedJob = {
  id: jobId,
  userId,
  pullRequestId: scope.pullRequestId,
  snapshotId: scope.snapshotId,
  status: "completed" as const,
  kind: "review" as const,
  parentJobId: null,
  result: {
    findings: [
      {
        path: scope.path,
        line: 12,
        title: "Title",
        body: "Body",
      },
    ],
  },
};

describe("publishReviewComment", () => {
  beforeEach(() => {
    mocks.providerScopeForUnit.mockResolvedValue(scope);
    mocks.reviewUnitContainsLine.mockReturnValue(true);
    mocks.providerForReviewerWrite.mockRejectedValue(
      new Error("missing personal credential"),
    );
  });

  it("returns a published AI comment without resolving provider credentials", async () => {
    const db = {
      query: {
        aiJobs: {
          findFirst: vi.fn().mockResolvedValue(completedJob),
        },
        reviewComments: {
          findFirst: vi.fn().mockResolvedValue(publishedComment),
        },
      },
    };

    await expect(
      publishReviewComment(db as never, userId, {
        unitId: scope.unitId,
        line: 12,
        aiJobId: jobId,
        aiFindingIndex: 0,
      }),
    ).resolves.toBe(publishedComment);
    expect(mocks.providerForReviewerWrite).not.toHaveBeenCalled();
  });

  it("explains that GitHub refuses a comment on a line outside the diff", async () => {
    const update = vi.fn(() => ({
      set: vi.fn(() => ({ where: vi.fn().mockResolvedValue(undefined) })),
    }));
    const db = {
      query: {
        reviewComments: { findFirst: vi.fn().mockResolvedValue(undefined) },
      },
      insert: vi.fn(() => ({
        values: vi.fn(() => ({
          onConflictDoNothing: vi.fn(() => ({
            returning: vi.fn().mockResolvedValue([
              {
                id: "00000000-0000-4000-8000-0000000000cc",
                status: "publishing",
                publicationLeaseToken: "lease",
                publishedAs: "workspace",
              },
            ]),
          })),
        })),
      })),
      update,
      transaction: vi.fn((work: (tx: unknown) => unknown) => work(db)),
    };
    mocks.providerForReviewerWrite.mockResolvedValue({
      publishedAs: "workspace",
      provider: {
        listInlineCommentThreads: vi.fn().mockResolvedValue([]),
        publishInlineComment: vi
          .fn()
          .mockRejectedValue(
            new ProviderError(
              "github",
              `422 Unprocessable Entity: ${LINE_OUTSIDE_DIFF_FAILURE}`,
              422,
            ),
          ),
      },
    });

    await expect(
      publishReviewComment(db as never, userId, {
        unitId: scope.unitId,
        line: 6,
        body: "Outside the hunk",
      }),
    ).rejects.toThrow(
      "GitHub only accepts comments on changed lines and the 3 lines around them.",
    );
    expect(mocks.holdPublishedSnapshots).toHaveBeenCalledWith(db, [
      scope.snapshotId,
    ]);
  });

  describe("with a suggestion", () => {
    const publishInlineComment = vi.fn();

    /** Publishes the finding and returns what the provider was asked to post. */
    async function publishFinding(provider: "github" | "azure_devops") {
      const comment = {
        id: "00000000-0000-4000-8000-0000000000cc",
        status: "publishing",
        publicationLeaseToken: "lease",
        publishedAs: "workspace",
      };
      const db = {
        query: {
          aiJobs: { findFirst: vi.fn().mockResolvedValue(completedJob) },
          reviewComments: { findFirst: vi.fn().mockResolvedValue(undefined) },
        },
        insert: () => ({
          values: () => ({
            onConflictDoNothing: () => ({ returning: async () => [comment] }),
          }),
        }),
        update: () => ({
          set: () => ({ where: () => ({ returning: async () => [comment] }) }),
        }),
        transaction: (work: (tx: unknown) => unknown) => work(db),
      };
      mocks.providerScopeForUnit.mockResolvedValue({
        ...scope,
        connection: { ...scope.connection, provider },
      });
      mocks.providerForReviewerWrite.mockResolvedValue({
        publishedAs: "workspace",
        provider: { publishInlineComment },
      });
      await publishReviewComment(db as never, userId, {
        unitId: scope.unitId,
        line: 2,
        aiJobId: jobId,
        aiFindingId: "finding-1",
      });
      return publishInlineComment.mock.lastCall?.[0];
    }

    beforeEach(() => {
      publishInlineComment.mockResolvedValue({ externalId: "901" });
      mocks.snapshotFileSources.mockResolvedValue({
        previousSource: "one\ntwo\n",
        currentSource: "one\nlet a;\nlet b;\ntwo\n",
      });
      mocks.deepReviewFindingForPublication.mockResolvedValue({
        body: "**Title**\n\nBody",
        orderIndex: 0,
        suggestion: {
          code: "let ab;",
          existingCode: "let a;\nlet b;",
          startLine: 2,
          endLine: 3,
          matchesAnchor: true,
        },
      });
    });

    it("lets the reviewer commit it from GitHub", async () => {
      expect(await publishFinding("github")).toMatchObject({
        line: 2,
        endLine: 3,
        body: expect.stringContaining(
          "Body\n\n```suggestion\nlet ab;\n```\n\n<!-- reviewduck-comment:",
        ),
      });
    });

    it("quotes it where the provider cannot commit it", async () => {
      const request = await publishFinding("azure_devops");
      expect(request.endLine).toBeUndefined();
      expect(request.body).toContain("Suggested change:\n\n```\nlet ab;\n```");
    });

    it("quotes it when the source cannot be read", async () => {
      mocks.snapshotFileSources.mockRejectedValue(new Error("storage down"));
      const request = await publishFinding("github");
      expect(request.endLine).toBeUndefined();
      expect(request.body).toContain("Suggested change:");
    });
  });
});
