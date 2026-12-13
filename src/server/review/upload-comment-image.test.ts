import { beforeEach, describe, expect, it, vi } from "vitest";
import type { db } from "~/server/db";
import {
  commentImageUploadBlocker,
  commentImageUploadSupport,
  uploadCommentImage,
  uploadCommentImageSchema,
} from "./upload-comment-image";

const mocks = vi.hoisted(() => ({
  identity: vi.fn(),
  pullRequestScope: vi.fn(),
  scope: vi.fn(),
  rate: vi.fn(),
  writer: vi.fn(),
  upload: vi.fn(),
}));
vi.mock("~/server/review/provider-thread", () => ({
  providerScopeForPullRequest: mocks.pullRequestScope,
  providerScopeForUnit: mocks.scope,
  providerThreadError: (_: unknown, error: unknown) => error,
}));
vi.mock("~/server/providers/user-credentials", () => ({
  preferredPublicationIdentity: mocks.identity,
  providerForReviewerWrite: mocks.writer,
}));
vi.mock("~/server/security/rate-limit", () => ({
  enforceRateLimit: mocks.rate,
}));
const database = {} as typeof db;
const input = {
  unitId: "00000000-0000-4000-8000-000000000001",
  contentType: "image/png" as const,
  base64: Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0]).toString("base64"),
};
beforeEach(() => {
  vi.clearAllMocks();
  mocks.scope.mockResolvedValue({
    connection: {},
    repositoryExternalId: "repo",
    pullRequestNumber: 12,
  });
  mocks.writer.mockResolvedValue({
    provider: { name: "azure_devops", uploadCommentImage: mocks.upload },
  });
  mocks.upload.mockResolvedValue("https://dev.azure.com/image.png");
});
describe("authorized comment image uploads", () => {
  it("rejects excess requests before the authorization query", async () => {
    mocks.rate.mockRejectedValueOnce(new Error("Too many requests"));
    await expect(uploadCommentImage(database, "user", input)).rejects.toThrow(
      "Too many requests",
    );
    expect(mocks.scope).not.toHaveBeenCalled();
    expect(mocks.writer).not.toHaveBeenCalled();
  });
  it("uses the authorized provider scope and reviewer credentials", async () => {
    expect(await uploadCommentImage(database, "user", input)).toEqual({
      markdown: "![Image](<https://dev.azure.com/image.png>)",
    });
    expect(mocks.writer).toHaveBeenCalledWith(database, {}, "user");
    expect(mocks.upload).toHaveBeenCalledWith({
      repositoryExternalId: "repo",
      pullRequestNumber: 12,
      file: expect.any(File),
    });
    expect(mocks.rate).toHaveBeenCalled();
  });
  it("never uploads without workspace access", async () => {
    mocks.scope.mockRejectedValueOnce(new Error("Forbidden"));
    await expect(uploadCommentImage(database, "user", input)).rejects.toThrow(
      "Forbidden",
    );
    expect(mocks.upload).not.toHaveBeenCalled();
  });
  it("rejects disguised content before contacting the provider", async () => {
    await expect(
      uploadCommentImage(database, "user", {
        ...input,
        base64: Buffer.from("<script>alert(1)</script>").toString("base64"),
      }),
    ).rejects.toThrow("Paste a PNG");
    expect(mocks.writer).not.toHaveBeenCalled();
  });
  it("bounds encoded requests and rejects malformed base64", () => {
    expect(
      uploadCommentImageSchema.safeParse({
        ...input,
        base64: "a".repeat(3_000_000),
      }).success,
    ).toBe(false);
    expect(
      uploadCommentImageSchema.safeParse({ ...input, base64: "%%%%" }).success,
    ).toBe(false);
  });
  it("does not insert an unsafe provider URL", async () => {
    mocks.upload.mockResolvedValueOnce("javascript:alert(1)");
    await expect(uploadCommentImage(database, "user", input)).rejects.toThrow(
      "Invalid attachment URL",
    );
  });
});

const enterprise = {
  provider: "github" as const,
  credentialKind: "local_pat",
  baseUrl: "https://github.example.com/api/v3",
};

describe("comment image upload capability", () => {
  it("allows personal GitHub.com identities and the other providers", () => {
    expect(
      commentImageUploadBlocker(
        { provider: "github", credentialKind: "github_app", baseUrl: null },
        "reviewer",
      ),
    ).toBeUndefined();
    expect(
      commentImageUploadBlocker(
        { provider: "gitlab", credentialKind: "pat", baseUrl: null },
        "workspace",
      ),
    ).toBeUndefined();
  });

  it("explains why App installations and Enterprise hosts cannot upload", () => {
    expect(
      commentImageUploadBlocker(
        { provider: "github", credentialKind: "github_app", baseUrl: null },
        "workspace",
      ),
    ).toMatch(/personal GitHub\.com connection/);
    expect(commentImageUploadBlocker(enterprise, "workspace")).toMatch(
      /Attach the image on GitHub/,
    );
  });

  it("reports the reviewer's capability for a pull request", async () => {
    mocks.pullRequestScope.mockResolvedValueOnce({
      connection: { ...enterprise, workspaceId: "workspace" },
    });
    mocks.identity.mockResolvedValueOnce("workspace");
    await expect(
      commentImageUploadSupport(database, "user", "pull-request"),
    ).resolves.toMatchObject({ supported: false });
  });

  it("refuses an unsupported upload with the reason instead of contacting the provider", async () => {
    mocks.scope.mockResolvedValueOnce({
      connection: enterprise,
      repositoryExternalId: "repo",
      pullRequestNumber: 12,
    });
    mocks.writer.mockResolvedValueOnce({
      provider: { name: "github", uploadCommentImage: mocks.upload },
      publishedAs: "workspace",
    });
    await expect(
      uploadCommentImage(database, "user", input),
    ).rejects.toMatchObject({
      code: "BAD_REQUEST",
      message: expect.stringMatching(/Attach the image on GitHub/),
    });
    expect(mocks.upload).not.toHaveBeenCalled();
  });
});
