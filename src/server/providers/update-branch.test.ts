import { TRPCError } from "@trpc/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { providerOperationError } from "~/server/review/provider-thread";
import { AzureDevOpsProvider } from "./azure-devops";
import { GitHubProvider } from "./github";
import { GitLabProvider } from "./gitlab";
import { BRANCH_HEAD_MOVED_FAILURE } from "./http";
import { ProviderError } from "./types";

vi.mock("~/server/security/remote-url", () => ({
  safeRemoteFetch: (url: string, init: RequestInit) =>
    globalThis.fetch(url, init),
}));
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const input = {
  repositoryExternalId: "42",
  pullRequestNumber: 12,
  headSha: "reviewed-sha",
};

/** Answers every provider request with one JSON response. */
function respond(status: number, body: unknown) {
  const fetch = vi.fn(
    async () =>
      new Response(JSON.stringify(body), {
        status,
        headers: { "Content-Type": "application/json" },
      }),
  );
  vi.stubGlobal("fetch", fetch);
  return fetch;
}

/** Runs the update and returns the provider failure it raised. */
async function updateFailure() {
  try {
    await new GitHubProvider("test-token").updatePullRequestBranch(input);
  } catch (cause) {
    return cause;
  }
  throw new Error("Expected the branch update to fail");
}

describe("GitHub branch update", () => {
  it("updates the branch only from the reviewed head", async () => {
    const fetch = respond(202, {
      message: "Updating pull request branch.",
      url: "https://github.com/acme/review/pull/12",
    });
    await new GitHubProvider("test-token").updatePullRequestBranch(input);
    expect(fetch).toHaveBeenCalledOnce();
    const [url, init] = fetch.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe(
      "https://api.github.com/repositories/42/pulls/12/update-branch",
    );
    expect(init.method).toBe("PUT");
    expect(new Headers(init.headers).get("Authorization")).toBe(
      "Bearer test-token",
    );
    expect(JSON.parse(String(init.body))).toEqual({
      expected_head_sha: "reviewed-sha",
    });
  });

  it("reports a moved head as a refresh, not a broken connection", async () => {
    respond(422, {
      message: "expected head sha didn’t match current head ref.",
      documentation_url:
        "https://docs.github.com/rest/pulls/pulls#update-a-pull-request-branch",
    });
    const failure = await updateFailure();
    expect(failure).toBeInstanceOf(ProviderError);
    expect((failure as ProviderError).status).toBe(422);
    expect((failure as ProviderError).message).toContain(
      BRANCH_HEAD_MOVED_FAILURE,
    );
    const mapped = providerOperationError("github", failure, "update_branch");
    expect(mapped).toBeInstanceOf(TRPCError);
    expect(mapped.code).toBe("CONFLICT");
    expect(mapped.message).toBe(
      "The branch changed on GitHub; refresh and try again",
    );
  });

  it("explains other refused updates without blaming the connection", async () => {
    respond(422, { message: "merge conflict between base and head" });
    const mapped = providerOperationError(
      "github",
      await updateFailure(),
      "update_branch",
    );
    expect(mapped.code).toBe("CONFLICT");
    expect(mapped.message).toMatch(/could not update this branch/);
    expect(mapped.message).not.toMatch(/refresh and try again/);
  });

  it("asks for push permission when GitHub refuses the credential", async () => {
    respond(403, { message: "Resource not accessible by integration" });
    const mapped = providerOperationError(
      "github",
      await updateFailure(),
      "update_branch",
    );
    expect(mapped.code).toBe("FORBIDDEN");
    expect(mapped.message).toMatch(/did not allow updating this branch/);
  });

  it("is only offered by the provider whose gate reports a branch behind", () => {
    expect(new GitHubProvider("test-token").updatePullRequestBranch).toBeTypeOf(
      "function",
    );
    expect(
      (
        new GitLabProvider("test-token") as {
          updatePullRequestBranch?: unknown;
        }
      ).updatePullRequestBranch,
    ).toBeUndefined();
    expect(
      (
        new AzureDevOpsProvider("https://dev.azure.com/acme", "test-token") as {
          updatePullRequestBranch?: unknown;
        }
      ).updatePullRequestBranch,
    ).toBeUndefined();
  });
});
