import { beforeEach, describe, expect, it, vi } from "vitest";
import type { db } from "~/server/db";
import { ProviderError } from "~/server/providers/types";
import { importLinkDestination } from "./import-target";

const mocks = vi.hoisted(() => ({
  getPullRequest: vi.fn(),
  provider: vi.fn(),
}));
vi.mock("~/server/providers/credentials", () => ({
  providerForConnection: mocks.provider,
}));

const target = { repositoryId: "repo-1", number: 99 };

/** Answers the prepared-review lookup, then the repository lookup. */
function database(prepared: unknown[], repository: unknown[]) {
  const results = [prepared, repository];
  const query = {
    from: () => query,
    innerJoin: () => query,
    where: () => query,
    limit: async () => results.shift() ?? [],
  };
  return { select: vi.fn(() => query) } as unknown as typeof db;
}

const connected = [{ connection: { id: "connection" }, externalId: "ext-1" }];

describe("importLinkDestination", () => {
  beforeEach(() => {
    mocks.getPullRequest.mockReset();
    mocks.provider.mockReset();
    mocks.provider.mockResolvedValue({ getPullRequest: mocks.getPullRequest });
  });

  it("opens an already prepared review without asking the provider", async () => {
    await expect(
      importLinkDestination(database([{ id: "pr-1" }], connected), target),
    ).resolves.toEqual({ kind: "prepared", pullRequestId: "pr-1" });
    expect(mocks.provider).not.toHaveBeenCalled();
  });

  it("imports a pull request the provider can read", async () => {
    mocks.getPullRequest.mockResolvedValue({ number: 99 });
    await expect(
      importLinkDestination(database([], connected), target),
    ).resolves.toEqual({ kind: "import" });
    expect(mocks.getPullRequest).toHaveBeenCalledWith("ext-1", 99);
  });

  it("stops before a sync when the provider has no such pull request", async () => {
    mocks.getPullRequest.mockRejectedValue(
      new ProviderError("github", "Not Found", 404),
    );
    await expect(
      importLinkDestination(database([], connected), target),
    ).resolves.toEqual({ kind: "missing" });
  });

  it("leaves other provider failures for the sync to explain", async () => {
    mocks.getPullRequest.mockRejectedValue(
      new ProviderError("github", "Bad credentials", 401),
    );
    await expect(
      importLinkDestination(database([], connected), target),
    ).resolves.toEqual({ kind: "import" });
  });
});
