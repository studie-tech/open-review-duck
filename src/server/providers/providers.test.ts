import { afterEach, describe, expect, it, vi } from "vitest";
import { AzureDevOpsProvider } from "./azure-devops";
import { GitHubProvider } from "./github";
import { GitLabProvider } from "./gitlab";

vi.mock("~/server/security/remote-url", () => ({
  safeRemoteFetch: (url: string, init: RequestInit) =>
    globalThis.fetch(url, init),
}));

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

/** Stubs fetch with a successful JSON response for provider tests. */
function mockJson(body: unknown) {
  vi.stubGlobal(
    "fetch",
    vi.fn().mockResolvedValue(
      new Response(JSON.stringify(body), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    ),
  );
}

/** Creates a successful JSON response with optional additional headers. */
function jsonResponse(body: unknown, headers?: HeadersInit) {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "Content-Type": "application/json", ...headers },
  });
}

/** Extracts a comparable URL string from any supported fetch input. */
function requestUrl(input: string | URL | Request) {
  return typeof input === "string"
    ? input
    : input instanceof URL
      ? input.href
      : input.url;
}

describe("provider normalization", () => {
  it("reads binary and empty file sizes from tree metadata without content requests", async () => {
    mockJson({
      truncated: true,
      tree: [
        { path: "blocks.parquet", type: "blob", size: 120_000_000 },
        { path: "empty.txt", type: "blob", size: 0 },
        { path: "folder", type: "tree", size: 12 },
        { path: "submodule", type: "commit", size: 5 },
        { path: "unknown.bin", type: "blob" },
        { path: "invalid.bin", type: "blob", size: -1 },
      ],
    });
    const provider = new GitHubProvider("token");
    expect(await provider.getRepositoryFileSizes("42", "reviewed-sha")).toEqual(
      new Map([
        ["blocks.parquet", 120_000_000],
        ["empty.txt", 0],
      ]),
    );
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(vi.mocked(fetch).mock.calls[0]?.[0]).toBe(
      "https://api.github.com/repositories/42/git/trees/reviewed-sha?recursive=1",
    );
  });

  it("lists and resolves GitHub branches with slash-safe links", async () => {
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = requestUrl(input);
      if (url.endsWith("/repositories/42")) {
        return jsonResponse({
          id: 42,
          name: "review-duck",
          full_name: "acme/review-duck",
          private: true,
          html_url: "https://github.com/acme/review-duck",
          default_branch: "main",
        });
      }
      if (url.includes("/branches/feature%2Freader")) {
        return jsonResponse({
          name: "feature/reader",
          commit: { sha: "feature-sha" },
        });
      }
      return jsonResponse([
        { name: "main", commit: { sha: "main-sha" } },
        { name: "feature/reader", commit: { sha: "feature-sha" } },
      ]);
    });
    vi.stubGlobal("fetch", fetchMock);
    const provider = new GitHubProvider("token");

    expect(await provider.listBranches("42")).toEqual([
      {
        name: "main",
        sha: "main-sha",
        webUrl: "https://github.com/acme/review-duck/tree/main",
        isDefault: true,
      },
      {
        name: "feature/reader",
        sha: "feature-sha",
        webUrl: "https://github.com/acme/review-duck/tree/feature/reader",
        isDefault: false,
      },
    ]);
    expect((await provider.getBranch("42", "feature/reader")).sha).toBe(
      "feature-sha",
    );
    expect(
      fetchMock.mock.calls.some(([input]) =>
        requestUrl(input).includes("feature%2Freader"),
      ),
    ).toBe(true);
  });

  it("normalizes GitLab branches and identifies the default", async () => {
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = requestUrl(input);
      return url.includes("/repository/branches")
        ? jsonResponse([
            {
              name: "main",
              commit: { id: "main-sha" },
              web_url: "https://gitlab.com/acme/app/-/tree/main",
            },
          ])
        : jsonResponse({
            id: 9,
            path: "app",
            path_with_namespace: "acme/app",
            visibility: "private",
            web_url: "https://gitlab.com/acme/app",
            default_branch: "main",
          });
    });
    vi.stubGlobal("fetch", fetchMock);
    expect(await new GitLabProvider("token").listBranches("9")).toEqual([
      {
        name: "main",
        sha: "main-sha",
        webUrl: "https://gitlab.com/acme/app/-/tree/main",
        isDefault: true,
      },
    ]);
  });

  it("rejects an Azure prefix match when resolving an exact branch", async () => {
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = requestUrl(input);
      return url.includes("/refs?")
        ? jsonResponse({
            value: [{ name: "refs/heads/main-old", objectId: "old-sha" }],
          })
        : jsonResponse({
            id: "repo",
            name: "app",
            webUrl: "https://dev.azure.com/acme/project/_git/app",
            defaultBranch: "refs/heads/main",
            project: { name: "project" },
          });
    });
    vi.stubGlobal("fetch", fetchMock);
    await expect(
      new AzureDevOpsProvider("token", "https://dev.azure.com/acme").getBranch(
        "repo",
        "main",
      ),
    ).rejects.toThrow("Branch main was not found");
  });

  it("normalizes GitHub repositories", async () => {
    mockJson([
      {
        id: 42,
        name: "review-duck",
        full_name: "acme/review-duck",
        private: true,
        html_url: "https://github.com/acme/review-duck",
        default_branch: "main",
      },
    ]);
    const repositories = await new GitHubProvider("token").listRepositories();
    expect(repositories[0]).toMatchObject({
      externalId: "42",
      owner: "acme",
      name: "review-duck",
      isPrivate: true,
    });
  });

  it("normalizes GitLab draft merge requests", async () => {
    mockJson([
      {
        id: 81,
        iid: 9,
        title: "Safer sync",
        description: null,
        state: "opened",
        draft: true,
        web_url: "https://gitlab.com/acme/review/-/merge_requests/9",
        source_branch: "sync",
        target_branch: "main",
        sha: "head",
        diff_refs: { base_sha: "base", head_sha: "head" },
        author: { username: "reviewer", avatar_url: null },
        changes_count: "4",
      },
    ]);
    const pulls = await new GitLabProvider("token").listOpenPullRequests("1");
    expect(pulls[0]).toMatchObject({
      number: 9,
      state: "draft",
      headSha: "head",
      baseSha: "base",
      changedFiles: 4,
    });
  });

  it("filters GitHub assignment without fetching every PR detail", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      jsonResponse([
        {
          id: 11,
          number: 7,
          title: "Review me",
          body: null,
          state: "open",
          html_url: "https://github.com/acme/review/pull/7",
          user: { id: 1, login: "author", avatar_url: "" },
          requested_reviewers: [{ id: 42, login: "reviewer" }],
          assignees: [],
          head: { ref: "feature", sha: "head" },
          base: { ref: "main", sha: "base" },
        },
        {
          id: 12,
          number: 8,
          title: "Someone else",
          body: null,
          state: "open",
          html_url: "https://github.com/acme/review/pull/8",
          user: { id: 2, login: "other", avatar_url: "" },
          requested_reviewers: [{ id: 99, login: "someone-else" }],
          assignees: [],
          head: { ref: "other", sha: "other-head" },
          base: { ref: "main", sha: "base" },
        },
      ]),
    );
    vi.stubGlobal("fetch", fetchMock);

    const pulls = await new GitHubProvider("token").listOpenPullRequests("1", {
      reviewerExternalAccountId: "42",
    });

    expect(pulls.map((pull) => pull.number)).toEqual([7]);
    expect(pulls[0]).toMatchObject({
      authorExternalId: "1",
      reviewerExternalIds: ["42"],
      assigneeExternalIds: [],
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("uses provider-native reviewer filters for GitLab and Azure", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse([]))
      .mockResolvedValueOnce(jsonResponse({ value: [] }));
    vi.stubGlobal("fetch", fetchMock);

    await new GitLabProvider("token").listOpenPullRequests("1", {
      reviewerExternalAccountId: "42",
    });
    await new AzureDevOpsProvider(
      "token",
      "https://dev.azure.com/acme",
    ).listOpenPullRequests("repo", {
      reviewerExternalAccountId: "reviewer-id",
    });

    expect(requestUrl(fetchMock.mock.calls[0]?.[0])).toContain(
      "reviewer_id=42",
    );
    expect(requestUrl(fetchMock.mock.calls[0]?.[0])).toContain(
      "with_labels_details=true",
    );
    expect(requestUrl(fetchMock.mock.calls[1]?.[0])).toContain(
      "searchCriteria.reviewerId=reviewer-id",
    );
  });

  it("normalizes pull request labels from each provider", async () => {
    mockJson([
      {
        id: 11,
        number: 7,
        title: "Review me",
        body: null,
        state: "open",
        html_url: "https://github.com/acme/review/pull/7",
        user: { id: 1, login: "author", avatar_url: "" },
        labels: [
          { name: "size:XXL", color: "b60205", description: "Huge" },
          { name: "feat", color: "0e8a16" },
        ],
        head: { ref: "feature", sha: "head" },
        base: { ref: "main", sha: "base" },
      },
    ]);
    const github = await new GitHubProvider("token").listOpenPullRequests("1");
    expect(github[0]?.labels).toEqual([
      { name: "size:XXL", color: "b60205", description: "Huge" },
      { name: "feat", color: "0e8a16" },
    ]);

    mockJson([
      {
        id: 81,
        iid: 9,
        title: "Safer sync",
        description: null,
        state: "opened",
        draft: false,
        web_url: "https://gitlab.com/acme/review/-/merge_requests/9",
        source_branch: "sync",
        target_branch: "main",
        sha: "head",
        diff_refs: { base_sha: "base", head_sha: "head" },
        author: { username: "reviewer", avatar_url: null },
        labels: [{ name: "bug", color: "#d73a4a", description: "Broken" }],
        changes_count: "4",
      },
    ]);
    const gitlab = await new GitLabProvider("token").listOpenPullRequests("1");
    expect(gitlab[0]?.labels).toEqual([
      { name: "bug", color: "d73a4a", description: "Broken" },
    ]);

    mockJson({
      pullRequestId: 12,
      title: "Complete review",
      status: "active",
      isDraft: false,
      sourceRefName: "refs/heads/feature",
      targetRefName: "refs/heads/main",
      lastMergeSourceCommit: { commitId: "head" },
      lastMergeTargetCommit: { commitId: "base" },
      repository: {
        id: "repo",
        name: "reviewduck",
        project: { name: "platform" },
      },
      createdBy: { displayName: "Alex Reviewer" },
      labels: [
        { name: "hotfix", active: true },
        { name: "old", active: false },
      ],
    });
    const azure = await new AzureDevOpsProvider(
      "token",
      "https://dev.azure.com/acme",
    ).getPullRequest("repo", 12);
    expect(azure.labels).toEqual([{ name: "hotfix" }]);
  });

  it("normalizes merged Azure DevOps pull requests", async () => {
    mockJson({
      pullRequestId: 12,
      title: "Complete review",
      status: "completed",
      isDraft: false,
      sourceRefName: "refs/heads/feature",
      targetRefName: "refs/heads/main",
      lastMergeSourceCommit: { commitId: "head" },
      lastMergeTargetCommit: { commitId: "base" },
      repository: {
        id: "repo",
        name: "reviewduck",
        project: { name: "platform" },
      },
      createdBy: { displayName: "Alex Reviewer" },
    });
    const pull = await new AzureDevOpsProvider(
      "token",
      "https://dev.azure.com/acme",
    ).getPullRequest("repo", 12);
    expect(pull).toMatchObject({
      state: "merged",
      sourceBranch: "feature",
      targetBranch: "main",
      authorLogin: "Alex Reviewer",
      webUrl:
        "https://dev.azure.com/acme/platform/_git/reviewduck/pullrequest/12",
    });
  });

  it("creates and removes GitLab merge-request webhooks idempotently", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse([]))
      .mockResolvedValueOnce(
        jsonResponse({ id: 91, url: "https://app.test/hook" }),
      )
      .mockResolvedValueOnce(new Response(null, { status: 404 }));
    vi.stubGlobal("fetch", fetchMock);
    const provider = new GitLabProvider("token");

    await provider.ensureRepositoryWebhook({
      repositoryExternalId: "42",
      callbackUrl: "https://app.test/hook",
      secret: "signed-secret",
    });
    await provider.removeRepositoryWebhook({
      repositoryExternalId: "42",
      callbackUrl: "https://app.test/hook",
      remoteHookIds: ["91"],
    });

    const create = fetchMock.mock.calls[1];
    expect(create?.[1]).toMatchObject({ method: "POST" });
    expect(JSON.parse(String(create?.[1]?.body))).toMatchObject({
      signing_token: "signed-secret",
      merge_requests_events: true,
      enable_ssl_verification: true,
    });
    expect(fetchMock.mock.calls[2]?.[1]).toMatchObject({ method: "DELETE" });
    expect(requestUrl(fetchMock.mock.calls[2]?.[0])).toContain("/hooks/91");
  });

  it("keeps a working GitLab hook when duplicate cleanup fails", async () => {
    const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        jsonResponse([
          { id: 91, url: "https://app.test/hook" },
          { id: 92, url: "https://app.test/hook" },
        ]),
      )
      .mockResolvedValueOnce(
        jsonResponse({ id: 91, url: "https://app.test/hook" }),
      )
      .mockResolvedValueOnce(new Response(null, { status: 503 }));
    vi.stubGlobal("fetch", fetchMock);

    await expect(
      new GitLabProvider("token").ensureRepositoryWebhook({
        repositoryExternalId: "42",
        callbackUrl: "https://app.test/hook",
        secret: "signed-secret",
      }),
    ).resolves.toEqual(["91"]);

    expect(warning).toHaveBeenCalledWith(
      "Duplicate GitLab webhook cleanup failed",
      expect.objectContaining({ hookId: 92 }),
    );
  });

  it("creates the three required Azure pull-request service hooks", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse({ value: [] }))
      .mockImplementation(() =>
        Promise.resolve(jsonResponse({ id: "subscription" })),
      );
    vi.stubGlobal("fetch", fetchMock);

    await new AzureDevOpsProvider(
      "token",
      "https://dev.azure.com/acme",
    ).ensureRepositoryWebhook({
      repositoryExternalId: "repository",
      callbackUrl: "https://app.test/api/webhooks/azure_devops",
      secret: "signed-secret",
    });

    const creations = fetchMock.mock.calls.slice(1);
    expect(creations).toHaveLength(3);
    expect(
      creations.map((call) => JSON.parse(String(call[1]?.body)).eventType),
    ).toEqual([
      "git.pullrequest.created",
      "git.pullrequest.updated",
      "git.pullrequest.merged",
    ]);
    for (const call of creations) {
      expect(JSON.parse(String(call[1]?.body)).consumerInputs).toEqual({
        url: "https://app.test/api/webhooks/azure_devops",
        basicAuthUsername: "reviewduck",
        basicAuthPassword: "signed-secret",
      });
    }
  });

  it("replaces disabled Azure subscriptions instead of reusing them", async () => {
    const callbackUrl = "https://app.test/api/webhooks/azure_devops";
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        jsonResponse({
          value: [
            {
              id: "created-active",
              status: "enabled",
              eventType: "git.pullrequest.created",
              consumerInputs: { url: callbackUrl },
              publisherInputs: { repository: "repository" },
            },
            {
              id: "updated-probation",
              status: "onProbation",
              eventType: "git.pullrequest.updated",
              consumerInputs: { url: callbackUrl },
              publisherInputs: { repository: "repository" },
            },
            {
              id: "merged-disabled",
              status: "disabledBySystem",
              eventType: "git.pullrequest.merged",
              consumerInputs: { url: callbackUrl },
              publisherInputs: { repository: "repository" },
            },
          ],
        }),
      )
      .mockResolvedValueOnce(jsonResponse({ id: "merged-replacement" }));
    vi.stubGlobal("fetch", fetchMock);

    await expect(
      new AzureDevOpsProvider(
        "token",
        "https://dev.azure.com/acme",
      ).ensureRepositoryWebhook({
        repositoryExternalId: "repository",
        callbackUrl,
        secret: "signed-secret",
      }),
    ).resolves.toEqual([
      "created-active",
      "updated-probation",
      "merged-replacement",
    ]);

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(
      JSON.parse(String(fetchMock.mock.calls[1]?.[1]?.body)),
    ).toMatchObject({
      eventType: "git.pullrequest.merged",
    });
  });

  it("removes only recorded Azure service hooks and tolerates missing hooks", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
      .mockResolvedValueOnce(new Response(null, { status: 404 }));
    vi.stubGlobal("fetch", fetchMock);

    await new AzureDevOpsProvider(
      "token",
      "https://dev.azure.com/acme",
    ).removeRepositoryWebhook({
      repositoryExternalId: "repository",
      callbackUrl: "https://app.test/api/webhooks/azure_devops?hook=opaque",
      remoteHookIds: ["first", "second"],
    });

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(requestUrl(fetchMock.mock.calls[0]?.[0])).toContain(
      "/subscriptions/first?",
    );
    expect(requestUrl(fetchMock.mock.calls[1]?.[0])).toContain(
      "/subscriptions/second?",
    );
  });

  it("follows GitHub Link pagination without guessing a page limit", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        jsonResponse(
          [
            {
              id: 1,
              name: "first",
              full_name: "acme/first",
              private: false,
              html_url: "https://github.com/acme/first",
              default_branch: "main",
            },
          ],
          {
            Link: '<https://api.github.com/user/repos?per_page=100&page=2>; rel="next"',
          },
        ),
      )
      .mockResolvedValueOnce(
        jsonResponse([
          {
            id: 2,
            name: "second",
            full_name: "acme/second",
            private: true,
            html_url: "https://github.com/acme/second",
            default_branch: "trunk",
          },
        ]),
      );
    vi.stubGlobal("fetch", fetchMock);

    const repositories = await new GitHubProvider("token").listRepositories();

    expect(repositories.map(({ name }) => name)).toEqual(["first", "second"]);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[0]?.[0]).toBe(
      "https://api.github.com/user/repos?affiliation=owner%2Ccollaborator%2Corganization_member&sort=updated&direction=desc&per_page=100",
    );
    expect(fetchMock.mock.calls[1]?.[0]).toBe(
      "https://api.github.com/user/repos?per_page=100&page=2",
    );
  });

  it("includes newly authorized GitHub App repositories beyond the first 100", async () => {
    const repositories = Array.from({ length: 101 }, (_, index) => ({
      id: index + 1,
      name: `repo-${index + 1}`,
      full_name: `acme/repo-${index + 1}`,
      private: true,
      html_url: `https://github.com/acme/repo-${index + 1}`,
      default_branch: "main",
    }));
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        jsonResponse(
          { total_count: 101, repositories: repositories.slice(0, 100) },
          {
            Link: '<https://api.github.com/installation/repositories?per_page=100&page=2>; rel="next"',
          },
        ),
      )
      .mockResolvedValueOnce(
        jsonResponse({
          total_count: 101,
          repositories: repositories.slice(100),
        }),
      );
    vi.stubGlobal("fetch", fetchMock);

    const result = await new GitHubProvider(
      "installation-token",
      undefined,
      true,
    ).listRepositories();

    expect(result).toHaveLength(101);
    expect(result[100]).toMatchObject({
      externalId: "101",
      owner: "acme",
      name: "repo-101",
      isPrivate: true,
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[0]?.[0]).toBe(
      "https://api.github.com/installation/repositories?per_page=100",
    );
    expect(fetchMock.mock.calls[1]?.[0]).toBe(
      "https://api.github.com/installation/repositories?per_page=100&page=2",
    );
  });

  it.each([false, true])(
    "never forwards GitHub credentials to another pagination origin (installation: %s)",
    async (installation) => {
      vi.stubGlobal(
        "fetch",
        vi.fn().mockResolvedValue(
          jsonResponse(installation ? { repositories: [] } : [], {
            Link: '<https://attacker.example/collect>; rel="next"',
          }),
        ),
      );

      await expect(
        new GitHubProvider("token", undefined, installation).listRepositories(),
      ).rejects.toThrow("unsafe pagination URL");
      expect(globalThis.fetch).toHaveBeenCalledTimes(1);
    },
  );

  it("rejects repeated GitHub App repository pagination URLs", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      jsonResponse(
        { repositories: [] },
        {
          Link: '<https://api.github.com/installation/repositories?per_page=100>; rel="next"',
        },
      ),
    );
    vi.stubGlobal("fetch", fetchMock);
    await expect(
      new GitHubProvider("token", undefined, true).listRepositories(),
    ).rejects.toThrow("pagination exceeded its safety limit");
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it("follows Azure DevOps continuation tokens", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        jsonResponse(
          {
            value: [
              {
                id: "one",
                name: "first",
                defaultBranch: "refs/heads/main",
                webUrl: "https://dev.azure.com/acme/project/_git/first",
                project: { name: "project" },
              },
            ],
          },
          { "x-ms-continuationtoken": "next cursor" },
        ),
      )
      .mockResolvedValueOnce(
        jsonResponse({
          value: [
            {
              id: "two",
              name: "second",
              defaultBranch: "refs/heads/main",
              webUrl: "https://dev.azure.com/acme/project/_git/second",
              project: { name: "project" },
            },
          ],
        }),
      );
    vi.stubGlobal("fetch", fetchMock);

    const repositories = await new AzureDevOpsProvider(
      "token",
      "https://dev.azure.com/acme",
    ).listRepositories();

    expect(repositories.map(({ externalId }) => externalId)).toEqual([
      "one",
      "two",
    ]);
    expect(String(fetchMock.mock.calls[1]?.[0])).toContain(
      "continuationToken=next+cursor",
    );
  });

  it("retrieves deleted GitHub source from the base revision", async () => {
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = requestUrl(input);
      if (url.includes("/compare/")) {
        return jsonResponse({ merge_base_commit: { sha: "base-sha" } });
      }
      if (url.includes("/files?")) {
        return jsonResponse([{ filename: "src/legacy.ts", status: "removed" }]);
      }
      if (url.includes("/contents/")) {
        return new Response("export function legacy() { return true }");
      }
      return jsonResponse({
        id: 11,
        number: 7,
        title: "Remove legacy code",
        body: null,
        state: "open",
        html_url: "https://github.com/acme/review/pull/7",
        user: { login: "reviewer", avatar_url: "" },
        head: { ref: "cleanup", sha: "head-sha" },
        base: { ref: "main", sha: "target-sha" },
      });
    });
    vi.stubGlobal("fetch", fetchMock);

    const files = await new GitHubProvider("token").getChangedFiles("42", 7);

    expect(files).toEqual([
      expect.objectContaining({
        path: "src/legacy.ts",
        changeType: "deleted",
        content: "export function legacy() { return true }",
      }),
    ]);
    expect(
      fetchMock.mock.calls.some(([url]) =>
        requestUrl(url).includes("ref=base-sha"),
      ),
    ).toBe(true);
  });

  it("records where a renamed GitHub file came from", async () => {
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = requestUrl(input);
      if (url.includes("/compare/")) {
        return jsonResponse({ merge_base_commit: { sha: "base-sha" } });
      }
      if (url.includes("/files?")) {
        return jsonResponse([
          {
            filename: "app/[shell]/academy/layout.tsx",
            previous_filename: "app/academy/layout.tsx",
            status: "renamed",
          },
          {
            filename: "app/academy/page.tsx",
            previous_filename: "app/academy/page.tsx",
            status: "modified",
          },
        ]);
      }
      if (url.includes("/contents/")) {
        return new Response("export default function Layout() {}");
      }
      return jsonResponse({
        id: 12,
        number: 8,
        title: "Move the academy under the shell",
        body: null,
        state: "open",
        html_url: "https://github.com/acme/review/pull/8",
        user: { login: "reviewer", avatar_url: "" },
        head: { ref: "shell", sha: "head-sha" },
        base: { ref: "main", sha: "target-sha" },
      });
    });
    vi.stubGlobal("fetch", fetchMock);

    const files = await new GitHubProvider("token").getChangedFiles("42", 8);

    expect(files).toEqual([
      expect.objectContaining({
        path: "app/[shell]/academy/layout.tsx",
        previousPath: "app/academy/layout.tsx",
        changeType: "renamed",
        content: "export default function Layout() {}",
        previousContent: "export default function Layout() {}",
      }),
      expect.objectContaining({
        path: "app/academy/page.tsx",
        changeType: "modified",
      }),
    ]);
    expect(files[1]).not.toHaveProperty("previousPath", expect.any(String));
    expect(
      fetchMock.mock.calls.some(
        ([url]) =>
          requestUrl(url).includes("/contents/app/academy/layout.tsx") &&
          requestUrl(url).includes("ref=base-sha"),
      ),
    ).toBe(true);
  });

  it("loads a repository file at an exact provider revision", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response("export const review = true;", {
        headers: { "Content-Length": "27" },
      }),
    );
    vi.stubGlobal("fetch", fetchMock);

    await expect(
      new GitHubProvider("token").getFileContent(
        "42",
        "src/review helpers.ts",
        "head sha",
        150_000,
      ),
    ).resolves.toBe("export const review = true;");
    expect(requestUrl(fetchMock.mock.calls[0]?.[0])).toBe(
      "https://api.github.com/repositories/42/contents/src/review%20helpers.ts?ref=head%20sha",
    );
  });

  it("loads repository sources in size-bounded GitHub GraphQL batches", async () => {
    const fetchMock = vi.fn(
      async (input: string | URL | Request, init?: RequestInit) => {
        const url = requestUrl(input);
        if (url.includes("/git/trees/")) {
          return jsonResponse({
            truncated: false,
            tree: [
              { path: "src/one.ts", type: "blob", size: 18 },
              { path: "src/two.ts", type: "blob", size: 18 },
              { path: "assets/logo.dat", type: "blob", size: 12 },
            ],
          });
        }
        if (url.endsWith("/repositories/42")) {
          return jsonResponse({
            id: 42,
            name: "review-duck",
            full_name: "acme/review-duck",
            private: true,
            html_url: "https://github.com/acme/review-duck",
            default_branch: "main",
          });
        }
        if (url.endsWith("/graphql")) {
          const body = JSON.parse(String(init?.body));
          expect(body.variables).toMatchObject({
            owner: "acme",
            name: "review-duck",
            expression0: "head-sha:src/one.ts",
            expression1: "head-sha:src/two.ts",
            expression2: "head-sha:assets/logo.dat",
          });
          return jsonResponse({
            data: {
              repository: {
                file0: {
                  byteSize: 18,
                  isBinary: false,
                  isTruncated: false,
                  text: "export const one=1",
                },
                file1: {
                  byteSize: 18,
                  isBinary: false,
                  isTruncated: false,
                  text: "export const two=2",
                },
                file2: {
                  byteSize: 12,
                  isBinary: true,
                  isTruncated: false,
                  text: null,
                },
              },
            },
          });
        }
        throw new Error(`Unexpected GitHub request: ${url}`);
      },
    );
    vi.stubGlobal("fetch", fetchMock);
    const provider = new GitHubProvider("token");
    const paths = await provider.listRepositoryFiles("42", "head-sha");

    await expect(
      provider.getFileContents("42", paths, "head-sha", 150_000),
    ).resolves.toEqual([
      { path: "src/one.ts", content: "export const one=1" },
      { path: "src/two.ts", content: "export const two=2" },
      { path: "assets/logo.dat", isBinary: true },
    ]);
    expect(
      fetchMock.mock.calls.filter(([input]) =>
        requestUrl(input).endsWith("/graphql"),
      ),
    ).toHaveLength(1);
    expect(
      fetchMock.mock.calls.some(([input]) =>
        requestUrl(input).includes("/contents/"),
      ),
    ).toBe(false);
  });

  it("falls back to the raw endpoint for a truncated GitHub blob", async () => {
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = requestUrl(input);
      if (url.endsWith("/repositories/42")) {
        return jsonResponse({
          id: 42,
          name: "review-duck",
          full_name: "acme/review-duck",
          private: true,
          html_url: "https://github.com/acme/review-duck",
          default_branch: "main",
        });
      }
      if (url.endsWith("/graphql")) {
        return jsonResponse({
          data: {
            repository: {
              file0: {
                byteSize: 120_000,
                isBinary: false,
                isTruncated: true,
                text: "partial",
              },
            },
          },
        });
      }
      if (url.includes("/contents/")) {
        return new Response("complete source");
      }
      throw new Error(`Unexpected GitHub request: ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    await expect(
      new GitHubProvider("token").getFileContents(
        "42",
        ["src/large.ts"],
        "head-sha",
        150_000,
      ),
    ).resolves.toEqual([{ path: "src/large.ts", content: "complete source" }]);
  });

  it("keeps GitHub base content for precise first-revision comparison", async () => {
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = requestUrl(input);
      if (url.includes("/compare/")) {
        return jsonResponse({ merge_base_commit: { sha: "base-sha" } });
      }
      if (url.includes("/files?")) {
        return jsonResponse([
          { filename: "src/format.ts", status: "modified" },
        ]);
      }
      if (url.includes("/contents/") && url.includes("ref=base-sha")) {
        return new Response("export const format = () => 'before';");
      }
      if (url.includes("/contents/") && url.includes("ref=head-sha")) {
        return new Response("export const format = () => 'after';");
      }
      return jsonResponse({
        id: 12,
        number: 8,
        title: "Update formatter",
        body: null,
        state: "open",
        html_url: "https://github.com/acme/review/pull/8",
        user: { login: "reviewer", avatar_url: "" },
        head: { ref: "format", sha: "head-sha" },
        base: { ref: "main", sha: "target-sha" },
      });
    });
    vi.stubGlobal("fetch", fetchMock);

    const [file] = await new GitHubProvider("token").getChangedFiles("42", 8);

    expect(file).toMatchObject({
      changeType: "modified",
      content: "export const format = () => 'after';",
      previousContent: "export const format = () => 'before';",
    });
  });

  it("keeps smaller GitHub sources when the pull request exceeds its budget", async () => {
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = requestUrl(input);
      if (url.includes("/compare/")) {
        return jsonResponse({ merge_base_commit: { sha: "base-sha" } });
      }
      if (url.includes("/files?")) {
        return jsonResponse(
          ["one.ts", "two.ts", "three.ts"].map((filename) => ({
            filename,
            status: "added",
            sha: `sha-${filename}`,
          })),
        );
      }
      if (url.includes("/contents/")) {
        return new Response(
          url.includes("/one.ts?")
            ? "1234"
            : url.includes("/two.ts?")
              ? "12"
              : "1",
        );
      }
      return jsonResponse({
        id: 13,
        number: 9,
        title: "Large change",
        body: null,
        state: "open",
        html_url: "https://github.com/acme/review/pull/9",
        user: { login: "reviewer", avatar_url: "" },
        head: { ref: "large", sha: "head-sha" },
        base: { ref: "main", sha: "target-sha" },
      });
    });
    vi.stubGlobal("fetch", fetchMock);

    const files = await new GitHubProvider("token").getChangedFiles("42", 9, {
      maximumSourceBytes: 4,
    });

    expect(files).toEqual([
      expect.objectContaining({
        path: "one.ts",
        content: "",
        skipReason: "too_large",
      }),
      expect.objectContaining({ path: "two.ts", content: "12" }),
      expect.objectContaining({ path: "three.ts", content: "1" }),
    ]);
  });

  it("publishes GitHub comments on the selected current-revision line", async () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse({ id: 901 }));
    vi.stubGlobal("fetch", fetchMock);

    await expect(
      new GitHubProvider("token").publishInlineComment({
        repositoryExternalId: "42",
        pullRequestNumber: 8,
        headSha: "head-sha",
        path: "src/format.ts",
        line: 17,
        side: "right",
        body: "Could this retain the previous behavior?",
        idempotencyKey: "github-attempt",
      }),
    ).resolves.toEqual({ externalId: "901" });

    const request = fetchMock.mock.calls[0];
    expect(request?.[0]).toBe(
      "https://api.github.com/repositories/42/pulls/8/comments",
    );
    expect(new Headers(request?.[1]?.headers).get("idempotency-key")).toBe(
      "github-attempt",
    );
    expect(JSON.parse(String(request?.[1]?.body))).toMatchObject({
      commit_id: "head-sha",
      path: "src/format.ts",
      line: 17,
      side: "RIGHT",
    });
  });

  it("publishes a GitHub comment about several lines as a range", async () => {
    const fetchMock = vi
      .fn()
      .mockImplementation(async () => jsonResponse({ id: 901 }));
    vi.stubGlobal("fetch", fetchMock);
    const comment = {
      repositoryExternalId: "42",
      pullRequestNumber: 8,
      headSha: "head-sha",
      path: "src/format.ts",
      line: 17,
      side: "right" as const,
      body: "```suggestion\nreturn value;\n```",
      idempotencyKey: "github-attempt",
    };
    const provider = new GitHubProvider("token");
    await provider.publishInlineComment({ ...comment, endLine: 19 });
    await provider.publishInlineComment({ ...comment, endLine: 17 });

    const [range, single] = fetchMock.mock.calls.map((call) =>
      JSON.parse(String(call[1]?.body)),
    );
    expect(range).toMatchObject({
      start_line: 17,
      start_side: "RIGHT",
      line: 19,
      side: "RIGHT",
    });
    expect(single).toMatchObject({ line: 17 });
    expect(single).not.toHaveProperty("start_line");
  });

  it("replies to an existing GitHub review conversation", async () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse({ id: 902 }));
    vi.stubGlobal("fetch", fetchMock);

    await expect(
      new GitHubProvider("token").replyToInlineThread({
        repositoryExternalId: "42",
        pullRequestNumber: 8,
        threadExternalId: "901",
        parentCommentExternalId: "901",
        body: "I agree; the retry path should retain the original error.",
      }),
    ).resolves.toEqual({ externalId: "902" });

    expect(fetchMock.mock.calls[0]?.[0]).toBe(
      "https://api.github.com/repositories/42/pulls/8/comments/901/replies",
    );
    expect(JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body))).toEqual({
      body: "I agree; the retry path should retain the original error.",
    });
  });

  it("groups GitHub review comment replies into inline conversations", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        jsonResponse([
          {
            id: 901,
            body: "Could this retain the previous behavior?",
            path: "src/format.ts",
            line: 17,
            side: "RIGHT",
            created_at: "2026-07-20T10:00:00Z",
            html_url: "https://github.com/acme/review/pull/8#discussion_r901",
            user: {
              login: "reviewer",
              avatar_url: "https://avatars/1",
              type: "Bot",
            },
          },
          {
            id: 902,
            in_reply_to_id: 901,
            body: "Yes, I restored that behavior.",
            path: "src/format.ts",
            line: 17,
            side: "RIGHT",
            created_at: "2026-07-20T10:05:00Z",
            html_url: "https://github.com/acme/review/pull/8#discussion_r902",
            user: { login: "author", avatar_url: "https://avatars/2" },
          },
        ]),
      ),
    );

    await expect(
      new GitHubProvider("token").listInlineCommentThreads("42", 8),
    ).resolves.toEqual([
      expect.objectContaining({
        externalId: "901",
        path: "src/format.ts",
        line: 17,
        comments: [
          expect.objectContaining({
            externalId: "901",
            author: "reviewer",
            authorIsBot: true,
          }),
          expect.not.objectContaining({ authorIsBot: true }),
        ],
      }),
    ]);
  });

  it("enriches GitHub conversations with GraphQL resolution state", async () => {
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = requestUrl(input);
      if (url.endsWith("/pulls/8/comments?per_page=100")) {
        return jsonResponse([
          {
            id: 901,
            body: "Could this retain the previous behavior?",
            path: "src/format.ts",
            line: 17,
            side: "RIGHT",
            created_at: "2026-07-20T10:00:00Z",
            html_url: "https://github.com/acme/review/pull/8#discussion_r901",
            user: { login: "reviewer" },
          },
        ]);
      }
      if (url.endsWith("/repositories/42")) {
        return jsonResponse({
          id: 42,
          node_id: "R_kgDOReviewDuck",
          name: "review",
          full_name: "acme/review",
          private: false,
          html_url: "https://github.com/acme/review",
          default_branch: "main",
        });
      }
      if (url === "https://api.github.com/graphql") {
        return jsonResponse({
          data: {
            node: {
              pullRequest: {
                reviewThreads: {
                  nodes: [
                    {
                      isResolved: true,
                      comments: {
                        // The connection is not documented to be ordered, so
                        // this hands back a reply rather than the root.
                        nodes: [
                          {
                            fullDatabaseId: "902",
                            replyTo: { fullDatabaseId: "901" },
                          },
                        ],
                      },
                    },
                  ],
                  pageInfo: {
                    hasNextPage: false,
                    endCursor: null,
                  },
                },
              },
            },
          },
        });
      }
      throw new Error(`Unexpected provider request: ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    await expect(
      new GitHubProvider("token").listInlineCommentThreads("42", 8),
    ).resolves.toEqual([
      expect.objectContaining({
        externalId: "901",
        status: "resolved",
      }),
    ]);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("normalizes GitLab repositories and authenticated identity", async () => {
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = requestUrl(input);
      if (url.endsWith("/user")) {
        return jsonResponse({ id: 42, username: "duck", name: "" });
      }
      return jsonResponse([
        {
          id: 9,
          path: "review",
          path_with_namespace: "acme/platform/review",
          default_branch: "trunk",
          web_url: "https://gitlab.example/acme/platform/review",
          visibility: "public",
        },
      ]);
    });
    vi.stubGlobal("fetch", fetchMock);
    const provider = new GitLabProvider(
      "token",
      "https://gitlab.example/api/v4",
    );

    await expect(provider.getConnectionIdentity()).resolves.toEqual({
      externalAccountId: "42",
      displayName: "duck",
    });
    await expect(provider.listRepositories()).resolves.toEqual([
      expect.objectContaining({
        externalId: "9",
        owner: "acme/platform",
        name: "review",
        defaultBranch: "trunk",
        isPrivate: false,
      }),
    ]);
  });

  it("retrieves renamed GitLab content from both revisions", async () => {
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = requestUrl(input);
      if (url.includes("/diffs?")) {
        return jsonResponse([
          {
            old_path: "src/old.ts",
            new_path: "src/new.ts",
            deleted_file: false,
            renamed_file: true,
          },
          {
            old_path: "assets/logo.png",
            new_path: "assets/logo.png",
            deleted_file: false,
          },
        ]);
      }
      if (url.includes("/repository/files/")) {
        return new Response(url.includes("old.ts") ? "before" : "after");
      }
      return jsonResponse({
        id: 81,
        iid: 9,
        title: "Rename utility",
        description: null,
        state: "opened",
        draft: false,
        web_url: "https://gitlab.example/review/9",
        source_branch: "rename",
        target_branch: "main",
        sha: "head",
        diff_refs: { base_sha: "base", head_sha: "head" },
        author: { username: "duck", avatar_url: null },
      });
    });
    vi.stubGlobal("fetch", fetchMock);

    const files = await new GitLabProvider(
      "token",
      "https://gitlab.example/api/v4",
    ).getChangedFiles("group%2Freview", 9);

    expect(files).toEqual([
      expect.objectContaining({
        path: "src/new.ts",
        previousPath: "src/old.ts",
        content: "after",
        previousContent: "before",
        changeType: "renamed",
      }),
      expect.objectContaining({
        path: "assets/logo.png",
        content: "",
        changeType: "modified",
      }),
    ]);
  });

  it("keeps smaller GitLab sources when the merge request exceeds its budget", async () => {
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = requestUrl(input);
      if (url.includes("/diffs?")) {
        return jsonResponse(
          ["one.ts", "two.ts", "three.ts"].map((path) => ({
            old_path: path,
            new_path: path,
            deleted_file: false,
            new_file: true,
          })),
        );
      }
      if (url.includes("/repository/files/")) {
        return new Response(
          url.includes("/one.ts/")
            ? "1234"
            : url.includes("/two.ts/")
              ? "12"
              : "1",
        );
      }
      return jsonResponse({
        id: 82,
        iid: 10,
        title: "Large change",
        description: null,
        state: "opened",
        draft: false,
        web_url: "https://gitlab.example/review/10",
        source_branch: "large",
        target_branch: "main",
        sha: "head",
        diff_refs: { base_sha: "base", head_sha: "head" },
        author: { username: "duck", avatar_url: null },
      });
    });
    vi.stubGlobal("fetch", fetchMock);

    const files = await new GitLabProvider(
      "token",
      "https://gitlab.example/api/v4",
    ).getChangedFiles("group%2Freview", 10, { maximumSourceBytes: 4 });

    expect(files).toEqual([
      expect.objectContaining({
        path: "one.ts",
        content: "",
        skipReason: "too_large",
      }),
      expect.objectContaining({ path: "two.ts", content: "12" }),
      expect.objectContaining({ path: "three.ts", content: "1" }),
    ]);
  });

  it("rejects an invalid GitLab pagination cursor", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        jsonResponse([], {
          "x-next-page": "not-a-page",
        }),
      ),
    );

    await expect(
      new GitLabProvider("token").listRepositories(),
    ).rejects.toThrow("invalid pagination cursor");
  });

  it("publishes GitLab discussions with a diff position", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        jsonResponse({
          diff_refs: {
            base_sha: "base",
            start_sha: "start",
            head_sha: "head",
          },
        }),
      )
      .mockResolvedValueOnce(jsonResponse({ id: "discussion-1" }));
    vi.stubGlobal("fetch", fetchMock);

    await expect(
      new GitLabProvider("token").publishInlineComment({
        repositoryExternalId: "9",
        pullRequestNumber: 4,
        headSha: "head",
        path: "src/check.ts",
        line: 21,
        side: "right",
        body: "This condition looks inverted.",
        idempotencyKey: "gitlab-attempt",
      }),
    ).resolves.toEqual({ externalId: "discussion-1" });
    expect(
      JSON.parse(String(fetchMock.mock.calls[1]?.[1]?.body)),
    ).toMatchObject({
      position: {
        base_sha: "base",
        start_sha: "start",
        head_sha: "head",
        new_path: "src/check.ts",
        new_line: 21,
      },
    });
    expect(
      new Headers(fetchMock.mock.calls[1]?.[1]?.headers).get("idempotency-key"),
    ).toBe("gitlab-attempt");
  });

  it("replies inside an existing GitLab discussion", async () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse({ id: 17 }));
    vi.stubGlobal("fetch", fetchMock);

    await expect(
      new GitLabProvider("token").replyToInlineThread({
        repositoryExternalId: "9",
        pullRequestNumber: 4,
        threadExternalId: "discussion-1",
        parentCommentExternalId: "16",
        body: "Updated—the condition now preserves the previous behavior.",
      }),
    ).resolves.toEqual({ externalId: "17" });

    expect(fetchMock.mock.calls[0]?.[0]).toBe(
      "https://gitlab.com/api/v4/projects/9/merge_requests/4/discussions/discussion-1/notes",
    );
    expect(JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body))).toEqual({
      body: "Updated—the condition now preserves the previous behavior.",
    });
  });

  it("normalizes GitLab diff discussions and replies", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        jsonResponse([
          {
            id: "discussion-1",
            notes: [
              {
                id: 1,
                body: "This condition looks inverted.",
                created_at: "2026-07-20T10:00:00Z",
                author: { name: "Reviewer", username: "project_9_bot_a1b2" },
                resolvable: true,
                resolved: false,
                position: {
                  new_path: "src/check.ts",
                  new_line: 21,
                },
              },
              {
                id: 2,
                body: "Fixed in the latest push.",
                created_at: "2026-07-20T10:05:00Z",
                author: { name: "Author", username: "author" },
              },
              {
                id: 3,
                body: "**High Severity**",
                created_at: "2026-07-20T10:10:00Z",
                author: {
                  name: "Gemini Code Assist",
                  username: "gemini-code-assist",
                },
              },
            ],
          },
        ]),
      ),
    );

    await expect(
      new GitLabProvider(
        "token",
        "https://gitlab.example/api/v4",
      ).listInlineCommentThreads("9", 4),
    ).resolves.toEqual([
      expect.objectContaining({
        externalId: "discussion-1",
        path: "src/check.ts",
        line: 21,
        status: "open",
        comments: [
          expect.objectContaining({ author: "Reviewer", authorIsBot: true }),
          expect.not.objectContaining({ authorIsBot: true }),
          expect.objectContaining({
            author: "Gemini Code Assist",
            authorIsBot: true,
          }),
        ],
      }),
    ]);
  });

  it("handles Azure identity and a pull request with no changes", async () => {
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = requestUrl(input);
      if (url.includes("connectionData")) {
        return jsonResponse({
          authenticatedUser: { id: "user-1", providerDisplayName: "Duck" },
        });
      }
      if (url.includes("/pullrequests/12?")) {
        return jsonResponse({
          pullRequestId: 12,
          title: "Update sync",
          status: "active",
          isDraft: false,
          sourceRefName: "refs/heads/sync",
          targetRefName: "refs/heads/main",
          lastMergeSourceCommit: { commitId: "head-sha" },
          lastMergeTargetCommit: { commitId: "base-sha" },
          repository: { webUrl: "https://dev.azure.com/acme/repo" },
          createdBy: { displayName: "Duck", uniqueName: "duck@example.com" },
        });
      }
      return jsonResponse({ value: [] });
    });
    vi.stubGlobal("fetch", fetchMock);
    const provider = new AzureDevOpsProvider(
      "token",
      "https://dev.azure.com/acme",
    );

    await expect(provider.getConnectionIdentity()).resolves.toEqual({
      externalAccountId: "user-1",
      displayName: "Duck",
    });
    await expect(provider.getChangedFiles("repo", 12)).resolves.toEqual([]);
  });

  it("retrieves modified Azure source from both revisions", async () => {
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = requestUrl(input);
      if (url.includes("/diffs/commits?")) {
        return jsonResponse({ commonCommit: "base-sha" });
      }
      if (url.includes("/iterations?")) {
        return jsonResponse({ value: [{ id: 3 }] });
      }
      if (url.includes("/iterations/3/changes?")) {
        return jsonResponse({
          changeEntries: [
            {
              item: {
                path: null,
                gitObjectType: "blob",
              },
              changeType: "edit",
            },
            {
              item: {
                path: "/src/sync.py",
                gitObjectType: "blob",
              },
              changeType: "edit",
            },
          ],
        });
      }
      if (url.includes("/items?")) {
        return new Response(
          url.includes("version=base-sha") ? "before()" : "after()",
        );
      }
      return jsonResponse({
        pullRequestId: 12,
        title: "Update sync",
        status: "active",
        isDraft: false,
        sourceRefName: "refs/heads/sync",
        targetRefName: "refs/heads/main",
        lastMergeSourceCommit: { commitId: "head-sha" },
        lastMergeTargetCommit: { commitId: "target-sha" },
        repository: { webUrl: "https://dev.azure.com/acme/repo" },
        createdBy: { displayName: "Duck", uniqueName: "duck@example.com" },
      });
    });
    vi.stubGlobal("fetch", fetchMock);

    const files = await new AzureDevOpsProvider(
      "token",
      "https://dev.azure.com/acme",
    ).getChangedFiles("repo", 12);

    expect(files).toEqual([
      expect.objectContaining({
        path: "src/sync.py",
        content: "after()",
        previousContent: "before()",
        changeType: "modified",
      }),
    ]);
  });

  it("loads the previous Azure source from a renamed file's original path", async () => {
    const sourceRequests: Array<{
      path: string | null;
      revision: string | null;
    }> = [];
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = requestUrl(input);
      if (url.includes("/diffs/commits?")) {
        return jsonResponse({ commonCommit: "base-sha" });
      }
      if (url.includes("/iterations?")) {
        return jsonResponse({ value: [{ id: 3 }] });
      }
      if (url.includes("/iterations/3/changes?")) {
        return jsonResponse({
          changeEntries: [
            {
              item: {
                path: "/shared/worker/worker-messages.ts",
                gitObjectType: "blob",
              },
              originalPath: "/app/_shared/utils/worker/worker-messages.ts",
              changeType: "edit, rename",
            },
          ],
        });
      }
      if (url.includes("/items?")) {
        const request = new URL(url);
        const path = request.searchParams.get("path");
        const revision = request.searchParams.get("versionDescriptor.version");
        sourceRequests.push({ path, revision });
        if (
          path === "/app/_shared/utils/worker/worker-messages.ts" &&
          revision === "base-sha"
        ) {
          return new Response("beforeRename()");
        }
        if (
          path === "/shared/worker/worker-messages.ts" &&
          revision === "head-sha"
        ) {
          return new Response("afterRename()");
        }
        return new Response("missing", { status: 404 });
      }
      return jsonResponse({
        pullRequestId: 12,
        title: "Move worker messages",
        status: "active",
        isDraft: false,
        sourceRefName: "refs/heads/worker-move",
        targetRefName: "refs/heads/main",
        lastMergeSourceCommit: { commitId: "head-sha" },
        lastMergeTargetCommit: { commitId: "target-sha" },
        repository: { webUrl: "https://dev.azure.com/acme/repo" },
        createdBy: { displayName: "Duck" },
      });
    });
    vi.stubGlobal("fetch", fetchMock);

    await expect(
      new AzureDevOpsProvider(
        "token",
        "https://dev.azure.com/acme",
      ).getChangedFiles("repo", 12),
    ).resolves.toEqual([
      expect.objectContaining({
        path: "shared/worker/worker-messages.ts",
        previousPath: "app/_shared/utils/worker/worker-messages.ts",
        content: "afterRename()",
        previousContent: "beforeRename()",
        changeType: "renamed",
      }),
    ]);
    expect(sourceRequests).toEqual([
      {
        path: "/shared/worker/worker-messages.ts",
        revision: "head-sha",
      },
      {
        path: "/app/_shared/utils/worker/worker-messages.ts",
        revision: "base-sha",
      },
    ]);
  });

  it("keeps smaller Azure sources when the pull request exceeds its budget", async () => {
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = requestUrl(input);
      if (url.includes("/diffs/commits?")) {
        return jsonResponse({ commonCommit: "base-sha" });
      }
      if (url.includes("/iterations?")) {
        return jsonResponse({ value: [{ id: 3 }] });
      }
      if (url.includes("/iterations/3/changes?")) {
        return jsonResponse({
          changeEntries: ["one.ts", "two.ts", "three.ts"].map((path) => ({
            item: { path: `/${path}`, gitObjectType: "blob" },
            changeType: "add",
          })),
        });
      }
      if (url.includes("/items?")) {
        const path = new URL(url).searchParams.get("path");
        return new Response(
          path === "/one.ts" ? "1234" : path === "/two.ts" ? "12" : "1",
        );
      }
      return jsonResponse({
        pullRequestId: 12,
        title: "Large change",
        status: "active",
        isDraft: false,
        sourceRefName: "refs/heads/large",
        targetRefName: "refs/heads/main",
        lastMergeSourceCommit: { commitId: "head-sha" },
        lastMergeTargetCommit: { commitId: "base-sha" },
        repository: { webUrl: "https://dev.azure.com/acme/repo" },
        createdBy: { displayName: "Duck" },
      });
    });
    vi.stubGlobal("fetch", fetchMock);

    const files = await new AzureDevOpsProvider(
      "token",
      "https://dev.azure.com/acme",
    ).getChangedFiles("repo", 12, { maximumSourceBytes: 4 });

    expect(files).toEqual([
      expect.objectContaining({
        path: "one.ts",
        content: "",
        skipReason: "too_large",
      }),
      expect.objectContaining({ path: "two.ts", content: "12" }),
      expect.objectContaining({ path: "three.ts", content: "1" }),
    ]);
    expect(
      fetchMock.mock.calls.filter(([input]) =>
        requestUrl(input).includes("/items?"),
      ),
    ).toHaveLength(3);
  });

  it("publishes Azure DevOps threads on the selected line", async () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse({ id: 71 }));
    vi.stubGlobal("fetch", fetchMock);

    await expect(
      new AzureDevOpsProvider(
        "token",
        "https://dev.azure.com/acme",
      ).publishInlineComment({
        repositoryExternalId: "repo",
        pullRequestNumber: 12,
        headSha: "head",
        path: "src/sync.py",
        line: 8,
        side: "right",
        body: "Should this be awaited?",
        idempotencyKey: "azure-attempt",
      }),
    ).resolves.toEqual({ externalId: "71" });
    expect(
      JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body)),
    ).toMatchObject({
      threadContext: {
        filePath: "/src/sync.py",
        rightFileStart: { line: 8, offset: 1 },
      },
    });
    expect(
      new Headers(fetchMock.mock.calls[0]?.[1]?.headers).get("idempotency-key"),
    ).toBe("azure-attempt");
  });

  it("replies inside an existing Azure DevOps pull-request thread", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      jsonResponse({
        id: 2,
        content: "It is awaited now.",
        commentType: "text",
        publishedDate: "2026-07-20T10:05:00Z",
        author: { displayName: "Author" },
      }),
    );
    vi.stubGlobal("fetch", fetchMock);

    await expect(
      new AzureDevOpsProvider(
        "token",
        "https://dev.azure.com/acme",
      ).replyToInlineThread({
        repositoryExternalId: "repo",
        pullRequestNumber: 12,
        threadExternalId: "71",
        parentCommentExternalId: "1",
        body: "It is awaited now.",
      }),
    ).resolves.toEqual({ externalId: "2" });

    expect(fetchMock.mock.calls[0]?.[0]).toBe(
      "https://dev.azure.com/acme/_apis/git/repositories/repo/pullRequests/12/threads/71/comments?api-version=7.1",
    );
    expect(JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body))).toEqual({
      content: "It is awaited now.",
      parentCommentId: 1,
      commentType: 1,
    });
  });

  it("normalizes Azure DevOps inline threads and replies", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        jsonResponse({
          value: [
            {
              id: 71,
              status: "active",
              threadContext: {
                filePath: "/src/sync.py",
                rightFileStart: { line: 8, offset: 1 },
              },
              comments: [
                {
                  id: 1,
                  content: "Should this be awaited?",
                  commentType: "text",
                  publishedDate: "2026-07-20T10:00:00Z",
                  author: { displayName: "Reviewer" },
                },
                {
                  id: 2,
                  content: "It is awaited now.",
                  commentType: "text",
                  publishedDate: "2026-07-20T10:05:00Z",
                  author: { displayName: "Author" },
                },
              ],
            },
          ],
        }),
      ),
    );

    await expect(
      new AzureDevOpsProvider(
        "token",
        "https://dev.azure.com/acme",
      ).listInlineCommentThreads("repo", 12),
    ).resolves.toEqual([
      expect.objectContaining({
        externalId: "71",
        path: "src/sync.py",
        line: 8,
        status: "open",
        comments: [
          expect.objectContaining({ author: "Reviewer" }),
          expect.objectContaining({ author: "Author" }),
        ],
      }),
    ]);
  });

  it("synchronizes and submits GitHub user review decisions at an exact commit", async () => {
    const fetchMock = vi.fn(
      async (input: string | URL | Request, init?: RequestInit) => {
        const url = requestUrl(input);
        if (url.endsWith("/reviews?per_page=100")) {
          return jsonResponse([
            { id: 1, state: "APPROVED", user: { id: 7, login: "duck" } },
            {
              id: 2,
              state: "CHANGES_REQUESTED",
              user: { id: 8, login: "goose" },
            },
          ]);
        }
        if (url.endsWith("/pulls/12")) {
          return jsonResponse({
            id: 12,
            number: 12,
            title: "Review decisions",
            body: null,
            state: "open",
            html_url: "https://github.com/acme/review/pull/12",
            user: { id: 9, login: "author", avatar_url: "" },
            head: { ref: "feature", sha: "head-sha" },
            base: { ref: "main", sha: "base-sha" },
          });
        }
        if (url.endsWith("/user")) {
          return jsonResponse({ id: 7, login: "duck", name: "Duck Reviewer" });
        }
        if (url.endsWith("/reviews") && init?.method === "POST") {
          return jsonResponse({
            id: 3,
            state: "CHANGES_REQUESTED",
            user: { id: 7, login: "duck" },
          });
        }
        throw new Error(`Unexpected request: ${url}`);
      },
    );
    vi.stubGlobal("fetch", fetchMock);
    const provider = new GitHubProvider("token");

    await expect(
      provider.getPullRequestReviewState("42", 12),
    ).resolves.toMatchObject({
      decision: "approved",
      actorName: "Duck Reviewer",
      approvedCount: 1,
      changesRequestedCount: 1,
      canApprove: false,
      canRequestChanges: true,
      requestChangesRequiresBody: true,
    });
    await provider.setPullRequestReviewDecision({
      repositoryExternalId: "42",
      pullRequestNumber: 12,
      headSha: "head-sha",
      action: "request_changes",
      body: "Please cover the failure path.",
    });

    const reviewRequest = fetchMock.mock.calls.find(
      ([input, init]) =>
        requestUrl(input).endsWith("/reviews") && init?.method === "POST",
    );
    expect(JSON.parse(String(reviewRequest?.[1]?.body))).toEqual({
      commit_id: "head-sha",
      event: "REQUEST_CHANGES",
      body: "Please cover the failure path.",
    });
  });

  it("keeps GitHub App installations read-only for personal decisions", async () => {
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = requestUrl(input);
      if (url.endsWith("/reviews?per_page=100")) return jsonResponse([]);
      if (url.endsWith("/pulls/12")) {
        return jsonResponse({
          id: 12,
          number: 12,
          title: "Review decisions",
          body: null,
          state: "open",
          html_url: "https://github.com/acme/review/pull/12",
          user: { id: 9, login: "author", avatar_url: "" },
          head: { ref: "feature", sha: "head-sha" },
          base: { ref: "main", sha: "base-sha" },
        });
      }
      throw new Error(`Unexpected request: ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);
    const provider = new GitHubProvider(
      "token",
      "https://api.github.com",
      true,
    );

    await expect(
      provider.getPullRequestReviewState("42", 12),
    ).resolves.toMatchObject({
      decision: "none",
      canApprove: false,
      canRequestChanges: false,
      actorName: "connected GitHub App",
    });
    expect(
      fetchMock.mock.calls.map(([input]) => requestUrl(input)),
    ).not.toContain("https://api.github.com/installation");
    await expect(
      provider.setPullRequestReviewDecision({
        repositoryExternalId: "42",
        pullRequestNumber: 12,
        headSha: "head-sha",
        action: "approve",
      }),
    ).rejects.toThrow("personal review decision");
  });

  it("synchronizes GitLab approval requirements and sends the exact head SHA", async () => {
    const fetchMock = vi.fn(
      async (input: string | URL | Request, init?: RequestInit) => {
        const url = requestUrl(input);
        if (url.endsWith("/approvals")) {
          return jsonResponse({
            approvals_required: 2,
            approvals_left: 1,
            approved_by: [
              { user: { id: 8, name: "Goose", username: "goose" } },
            ],
          });
        }
        if (url.endsWith("/user")) {
          return jsonResponse({ id: 7, name: "Duck", username: "duck" });
        }
        if (url.endsWith("/merge_requests/12")) {
          return jsonResponse({
            id: 12,
            iid: 12,
            title: "Review decisions",
            description: null,
            state: "opened",
            draft: false,
            web_url: "https://gitlab.com/acme/review/-/merge_requests/12",
            source_branch: "feature",
            target_branch: "main",
            sha: "head-sha",
            diff_refs: { base_sha: "base-sha", head_sha: "head-sha" },
            author: { id: 9, username: "author", avatar_url: null },
          });
        }
        if (url.endsWith("/approve") && init?.method === "POST") {
          return new Response(null, { status: 204 });
        }
        throw new Error(`Unexpected request: ${url}`);
      },
    );
    vi.stubGlobal("fetch", fetchMock);
    const provider = new GitLabProvider("token");

    await expect(
      provider.getPullRequestReviewState("42", 12),
    ).resolves.toMatchObject({
      decision: "none",
      actorName: "Duck",
      approvedCount: 1,
      requiredApprovals: 2,
      approvalsRemaining: 1,
      canApprove: true,
      canRequestChanges: false,
    });
    await provider.setPullRequestReviewDecision({
      repositoryExternalId: "42",
      pullRequestNumber: 12,
      headSha: "head-sha",
      action: "approve",
    });
    const approvalRequest = fetchMock.mock.calls.find(([input]) =>
      requestUrl(input).endsWith("/approve"),
    );
    expect(JSON.parse(String(approvalRequest?.[1]?.body))).toEqual({
      sha: "head-sha",
    });
  });

  it("normalizes and changes the connected Azure DevOps reviewer vote", async () => {
    const fetchMock = vi.fn(
      async (input: string | URL | Request, init?: RequestInit) => {
        const url = requestUrl(input);
        if (url.includes("connectionData")) {
          return jsonResponse({
            authenticatedUser: {
              id: "reviewer-1",
              providerDisplayName: "Duck",
            },
          });
        }
        if (url.includes("/reviewers?")) {
          return jsonResponse({
            value: [
              { id: "reviewer-1", displayName: "Duck", vote: -5 },
              { id: "reviewer-2", displayName: "Goose", vote: 10 },
            ],
          });
        }
        if (url.includes("/reviewers/reviewer-1") && init?.method === "PUT") {
          return new Response(null, { status: 204 });
        }
        if (url.includes("/pullRequests/12?")) {
          return jsonResponse({
            pullRequestId: 12,
            title: "Review decisions",
            status: "active",
            isDraft: false,
            sourceRefName: "refs/heads/feature",
            targetRefName: "refs/heads/main",
            lastMergeSourceCommit: { commitId: "head-sha" },
            lastMergeTargetCommit: { commitId: "base-sha" },
            repository: { webUrl: "https://dev.azure.com/acme/repo" },
            createdBy: { id: "author-1", displayName: "Author" },
          });
        }
        throw new Error(`Unexpected request: ${url}`);
      },
    );
    vi.stubGlobal("fetch", fetchMock);
    const provider = new AzureDevOpsProvider(
      "token",
      "https://dev.azure.com/acme",
    );

    await expect(
      provider.getPullRequestReviewState("repo", 12),
    ).resolves.toMatchObject({
      decision: "waiting",
      actorName: "Duck",
      approvedCount: 1,
      canApprove: true,
      canRequestChanges: true,
      canClear: true,
    });
    await provider.setPullRequestReviewDecision({
      repositoryExternalId: "repo",
      pullRequestNumber: 12,
      headSha: "head-sha",
      action: "request_changes",
    });
    const voteRequest = fetchMock.mock.calls.find(
      ([input, init]) =>
        requestUrl(input).includes("/reviewers/reviewer-1") &&
        init?.method === "PUT",
    );
    expect(JSON.parse(String(voteRequest?.[1]?.body))).toEqual({
      id: "reviewer-1",
      vote: -10,
    });
  });

  it("normalizes GitHub checks and merges the reviewed commit", async () => {
    const fetchMock = vi.fn(
      async (input: string | URL | Request, init?: RequestInit) => {
        const url = requestUrl(input);
        if (url.endsWith("/pulls/12")) {
          return jsonResponse({
            id: 12,
            number: 12,
            title: "Checks",
            body: null,
            state: "open",
            html_url: "https://github.com/acme/review/pull/12",
            user: { id: 9, login: "author", avatar_url: "" },
            head: { ref: "feature", sha: "head-sha" },
            base: { ref: "main", sha: "base-sha" },
            mergeable: true,
            mergeable_state: "unstable",
          });
        }
        if (url.includes("/check-runs")) {
          return jsonResponse({
            check_runs: [
              {
                id: 1,
                name: "ci / test",
                status: "completed",
                conclusion: "success",
                html_url: "https://github.com/acme/review/actions/1",
                output: { title: "12 passed" },
              },
              {
                id: 2,
                name: "lint",
                status: "completed",
                conclusion: "failure",
                output: { title: "Process completed with exit code 1" },
              },
            ],
          });
        }
        if (url.endsWith("/status")) {
          return jsonResponse({
            statuses: [
              {
                id: 9,
                context: "ci / test",
                state: "success",
                description: "duplicate",
              },
              {
                id: 10,
                context: "coverage",
                state: "pending",
                description: "Uploading",
                target_url: "https://codecov.example/10",
              },
            ],
          });
        }
        if (url.endsWith("/repositories/42")) {
          return jsonResponse({
            id: 42,
            name: "review",
            full_name: "acme/review",
            private: false,
            html_url: "https://github.com/acme/review",
            default_branch: "main",
            allow_merge_commit: false,
            allow_squash_merge: true,
            allow_rebase_merge: false,
          });
        }
        if (url.endsWith("/merge") && init?.method === "PUT") {
          return jsonResponse({ merged: true, sha: "merge-sha" });
        }
        throw new Error(`Unexpected request: ${url}`);
      },
    );
    vi.stubGlobal("fetch", fetchMock);
    const provider = new GitHubProvider("token");

    await expect(provider.getPullRequestLifecycle("42", 12)).resolves.toEqual({
      mergeBypassPermission: "unknown",
      canBypassMergeRequirements: false,
      checks: [
        {
          id: "check-1",
          name: "ci / test",
          state: "success",
          description: "12 passed",
          webUrl: "https://github.com/acme/review/actions/1",
        },
        {
          id: "check-2",
          name: "lint",
          state: "failure",
          description: "Process completed with exit code 1",
          webUrl: undefined,
        },
        {
          id: "status-10",
          name: "coverage",
          state: "in_progress",
          description: "Uploading",
          webUrl: "https://codecov.example/10",
        },
      ],
      summary: "failing",
      pullRequestState: "open",
      headSha: "head-sha",
      mergeable: true,
      canMerge: true,
      mergeBlockedReason: undefined,
      mergeActionLabel: "Merge",
      hasMergePermission: true,
    });
    await provider.mergePullRequest({
      repositoryExternalId: "42",
      pullRequestNumber: 12,
      headSha: "head-sha",
    });
    const mergeRequest = fetchMock.mock.calls.find(
      ([input, init]) =>
        requestUrl(input).endsWith("/merge") && init?.method === "PUT",
    );
    expect(JSON.parse(String(mergeRequest?.[1]?.body))).toEqual({
      sha: "head-sha",
      merge_method: "squash",
    });
  });

  it("flags GitHub CI status the token is not allowed to read", async () => {
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = requestUrl(input);
      if (url.endsWith("/pulls/12")) {
        return jsonResponse({
          id: 12,
          number: 12,
          title: "Checks",
          body: null,
          state: "open",
          html_url: "https://github.com/acme/review/pull/12",
          user: { id: 9, login: "author", avatar_url: "" },
          head: { ref: "feature", sha: "head-sha" },
          base: { ref: "main", sha: "base-sha" },
          mergeable: true,
          mergeable_state: "clean",
        });
      }
      if (url.includes("/check-runs")) {
        return jsonResponse({ check_runs: [] });
      }
      if (url.endsWith("/status")) {
        return new Response(
          JSON.stringify({ message: "Resource not accessible" }),
          { status: 403, statusText: "Forbidden" },
        );
      }
      if (url.endsWith("/repositories/42")) {
        return jsonResponse({
          id: 42,
          name: "review",
          full_name: "acme/review",
          private: false,
          html_url: "https://github.com/acme/review",
          default_branch: "main",
        });
      }
      throw new Error(`Unexpected request: ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);
    const provider = new GitHubProvider("token");

    await expect(
      provider.getPullRequestLifecycle("42", 12),
    ).resolves.toMatchObject({ checks: [], checksUnavailable: true });
  });

  it("allows GitHub merge when required checks passed and optional checks are queued", async () => {
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = requestUrl(input);
      if (url.endsWith("/pulls/12")) {
        return jsonResponse({
          id: 12,
          number: 12,
          title: "Checks",
          body: null,
          state: "open",
          html_url: "https://github.com/acme/review/pull/12",
          user: { id: 9, login: "author", avatar_url: "" },
          head: { ref: "feature", sha: "head-sha" },
          base: { ref: "main", sha: "base-sha" },
          mergeable: true,
          mergeable_state: "blocked",
        });
      }
      if (url.includes("/check-runs")) {
        return jsonResponse({
          check_runs: [
            {
              id: 1,
              name: "ci / test",
              status: "completed",
              conclusion: "success",
            },
            {
              id: 2,
              name: "deploy preview",
              status: "queued",
              conclusion: null,
            },
            {
              id: 3,
              name: "notify",
              status: "completed",
              conclusion: "skipped",
            },
          ],
        });
      }
      if (url.endsWith("/status")) {
        return jsonResponse({ statuses: [] });
      }
      if (url.endsWith("/repositories/42")) {
        return jsonResponse({
          id: 42,
          name: "review",
          full_name: "acme/review",
          private: false,
          html_url: "https://github.com/acme/review",
          default_branch: "main",
        });
      }
      if (url.endsWith("/graphql")) {
        return jsonResponse({
          data: {
            repository: {
              pullRequest: {
                reviewDecision: "APPROVED",
                statusCheckRollup: {
                  contexts: {
                    nodes: [
                      {
                        __typename: "CheckRun",
                        databaseId: 1,
                        name: "ci / test",
                        isRequired: true,
                      },
                      {
                        __typename: "CheckRun",
                        databaseId: 2,
                        name: "deploy preview",
                        isRequired: false,
                      },
                      {
                        __typename: "CheckRun",
                        databaseId: 3,
                        name: "notify",
                        isRequired: false,
                      },
                    ],
                  },
                },
              },
            },
          },
        });
      }
      throw new Error(`Unexpected request: ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);
    const provider = new GitHubProvider("token");

    await expect(provider.getPullRequestLifecycle("42", 12)).resolves.toEqual({
      mergeBypassPermission: "unknown",
      canBypassMergeRequirements: false,
      checks: [
        {
          id: "check-1",
          name: "ci / test",
          state: "success",
          description: undefined,
          webUrl: undefined,
          required: true,
        },
        {
          id: "check-2",
          name: "deploy preview",
          state: "queued",
          description: undefined,
          webUrl: undefined,
          required: false,
        },
        {
          id: "check-3",
          name: "notify",
          state: "skipped",
          description: undefined,
          webUrl: undefined,
          required: false,
        },
      ],
      summary: "passing",
      pullRequestState: "open",
      headSha: "head-sha",
      mergeable: true,
      canMerge: true,
      mergeBlockedReason: undefined,
      mergeActionLabel: "Merge",
      hasMergePermission: true,
    });
  });

  it("blocks GitHub merge when the token cannot write repository contents", async () => {
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = requestUrl(input);
      if (url.endsWith("/pulls/12")) {
        return jsonResponse({
          id: 12,
          number: 12,
          title: "Checks",
          body: null,
          state: "open",
          html_url: "https://github.com/acme/review/pull/12",
          user: { id: 9, login: "author", avatar_url: "" },
          head: { ref: "feature", sha: "head-sha" },
          base: { ref: "main", sha: "base-sha" },
          mergeable: true,
          mergeable_state: "clean",
        });
      }
      if (url.includes("/check-runs")) {
        return jsonResponse({ check_runs: [] });
      }
      if (url.includes("/status")) {
        return jsonResponse({ statuses: [] });
      }
      if (url.includes("graphql")) {
        return jsonResponse({
          data: {
            repository: {
              pullRequest: {
                reviewDecision: "APPROVED",
                statusCheckRollup: { contexts: { nodes: [] } },
              },
            },
          },
        });
      }
      if (url.endsWith("/repositories/42")) {
        return jsonResponse({
          id: 42,
          name: "review",
          full_name: "acme/review",
          private: false,
          html_url: "https://github.com/acme/review",
          default_branch: "main",
          permissions: { pull: true, push: false },
        });
      }
      throw new Error(`Unexpected request: ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);
    const provider = new GitHubProvider("token");

    await expect(
      provider.getPullRequestLifecycle("42", 12),
    ).resolves.toMatchObject({
      canMerge: false,
      hasMergePermission: false,
      mergeable: true,
      pullRequestState: "open",
    });
  });

  it("uses the minted GitHub App Contents grant for merge permission", async () => {
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = requestUrl(input);
      if (url.endsWith("/pulls/12")) {
        return jsonResponse({
          id: 12,
          number: 12,
          title: "Checks",
          body: null,
          state: "open",
          html_url: "https://github.com/acme/review/pull/12",
          user: { id: 9, login: "author", avatar_url: "" },
          head: { ref: "feature", sha: "head-sha" },
          base: { ref: "main", sha: "base-sha" },
          mergeable: true,
          mergeable_state: "clean",
        });
      }
      if (url.includes("/check-runs")) {
        return jsonResponse({ check_runs: [] });
      }
      if (url.includes("/status")) {
        return jsonResponse({ statuses: [] });
      }
      if (url.includes("graphql")) {
        return jsonResponse({
          data: {
            repository: {
              pullRequest: {
                reviewDecision: "APPROVED",
                statusCheckRollup: { contexts: { nodes: [] } },
              },
            },
          },
        });
      }
      if (url.endsWith("/repositories/42")) {
        return jsonResponse({
          id: 42,
          name: "review",
          full_name: "acme/review",
          private: false,
          html_url: "https://github.com/acme/review",
          default_branch: "main",
          permissions: { pull: true, push: false },
        });
      }
      throw new Error(`Unexpected request: ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);
    const provider = new GitHubProvider(
      "token",
      "https://api.github.com",
      true,
      "write",
    );

    await expect(
      provider.getPullRequestLifecycle("42", 12),
    ).resolves.toMatchObject({
      canMerge: true,
      hasMergePermission: true,
      mergeable: true,
      pullRequestState: "open",
    });
  });

  it("blocks a rebase-only GitHub repository when the pull request is not rebaseable", async () => {
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = requestUrl(input);
      if (url.endsWith("/pulls/12")) {
        return jsonResponse({
          id: 12,
          number: 12,
          title: "Conflicted rebase",
          body: null,
          state: "open",
          html_url: "https://github.com/acme/review/pull/12",
          user: { id: 9, login: "author", avatar_url: "" },
          head: { ref: "feature", sha: "head-sha" },
          base: { ref: "main", sha: "base-sha" },
          mergeable: true,
          mergeable_state: "clean",
          rebaseable: false,
        });
      }
      if (url.includes("/check-runs")) {
        return jsonResponse({ check_runs: [] });
      }
      if (url.endsWith("/status")) {
        return jsonResponse({ statuses: [] });
      }
      if (url.includes("graphql")) {
        return jsonResponse({
          data: {
            repository: {
              pullRequest: {
                reviewDecision: "APPROVED",
                statusCheckRollup: { contexts: { nodes: [] } },
              },
            },
          },
        });
      }
      if (url.endsWith("/repositories/42")) {
        return jsonResponse({
          id: 42,
          name: "review",
          full_name: "acme/review",
          private: false,
          html_url: "https://github.com/acme/review",
          default_branch: "main",
          allow_merge_commit: false,
          allow_squash_merge: false,
          allow_rebase_merge: true,
          permissions: { pull: true, push: true },
        });
      }
      throw new Error(`Unexpected request: ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);
    const provider = new GitHubProvider("token");

    await expect(
      provider.getPullRequestLifecycle("42", 12),
    ).resolves.toMatchObject({
      canMerge: false,
      hasMergePermission: true,
      mergeable: false,
      mergeBlockedReason:
        "The repository requires rebase merges, but this pull request cannot be rebased because its commits conflict with the target branch. Resolve the conflicts on GitHub, then refresh.",
    });
  });

  it("surfaces GitLab pipeline failures and merge blockers", async () => {
    const fetchMock = vi.fn(
      async (input: string | URL | Request, init?: RequestInit) => {
        const url = requestUrl(input);
        if (url.endsWith("/merge_requests/12")) {
          return jsonResponse({
            id: 12,
            iid: 12,
            title: "Pipelines",
            description: null,
            state: "opened",
            draft: false,
            web_url: "https://gitlab.com/acme/review/-/merge_requests/12",
            source_branch: "feature",
            target_branch: "main",
            sha: "head-sha",
            diff_refs: { base_sha: "base-sha", head_sha: "head-sha" },
            author: { id: 9, username: "author", avatar_url: null },
            detailed_merge_status: "ci_must_pass",
          });
        }
        if (url.includes("/pipelines?") && !url.includes("/jobs")) {
          return jsonResponse([
            {
              id: 80,
              status: "failed",
              name: "merge request",
              web_url: "https://gitlab.com/acme/review/-/pipelines/80",
            },
            {
              id: 70,
              status: "success",
              name: "merge request",
              web_url: "https://gitlab.com/acme/review/-/pipelines/70",
            },
          ]);
        }
        if (url.includes("/pipelines/80/jobs")) {
          return jsonResponse([
            {
              id: 3,
              name: "test",
              stage: "verify",
              status: "failed",
              failure_reason: "script_failure",
              web_url: "https://gitlab.com/acme/review/-/jobs/3",
            },
            {
              id: 4,
              name: "optional",
              status: "failed",
              allow_failure: true,
              failure_reason: "script_failure",
            },
          ]);
        }
        if (url.endsWith("/merge") && init?.method === "PUT") {
          return jsonResponse({
            id: 12,
            iid: 12,
            title: "Pipelines",
            description: null,
            state: "merged",
            draft: false,
            web_url: "https://gitlab.com/acme/review/-/merge_requests/12",
            source_branch: "feature",
            target_branch: "main",
            sha: "head-sha",
            diff_refs: { base_sha: "base-sha", head_sha: "head-sha" },
            author: { id: 9, username: "author", avatar_url: null },
          });
        }
        throw new Error(`Unexpected request: ${url}`);
      },
    );
    vi.stubGlobal("fetch", fetchMock);
    const provider = new GitLabProvider("token");

    await expect(provider.getPullRequestLifecycle("42", 12)).resolves.toEqual({
      mergeBypassPermission: "unsupported",
      canBypassMergeRequirements: false,
      checks: [
        {
          id: "pipeline-80",
          name: "merge request",
          state: "failure",
          webUrl: "https://gitlab.com/acme/review/-/pipelines/80",
          required: true,
        },
        {
          id: "job-3",
          name: "verify / test",
          state: "failure",
          description: "Script failed",
          webUrl: "https://gitlab.com/acme/review/-/jobs/3",
          required: true,
        },
        {
          id: "job-4",
          name: "optional",
          state: "skipped",
          description: "Script failed",
          webUrl: undefined,
          required: false,
        },
      ],
      summary: "failing",
      pullRequestState: "open",
      headSha: "head-sha",
      mergeable: null,
      canMerge: false,
      mergeBlockedReason: "Pipeline must succeed before this can be merged",
      mergeBlockedFix: "fix_checks",
      mergeActionLabel: "Merge",
      hasMergePermission: true,
    });
    await provider.mergePullRequest({
      repositoryExternalId: "42",
      pullRequestNumber: 12,
      headSha: "head-sha",
    });
    const mergeRequest = fetchMock.mock.calls.find(
      ([input, init]) =>
        requestUrl(input).endsWith("/merge") && init?.method === "PUT",
    );
    expect(JSON.parse(String(mergeRequest?.[1]?.body))).toEqual({
      sha: "head-sha",
      should_remove_source_branch: false,
    });
  });

  it("allows GitLab merge when optional jobs are still running", async () => {
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = requestUrl(input);
      if (url.endsWith("/merge_requests/12")) {
        return jsonResponse({
          id: 12,
          iid: 12,
          title: "Pipelines",
          description: null,
          state: "opened",
          draft: false,
          web_url: "https://gitlab.com/acme/review/-/merge_requests/12",
          source_branch: "feature",
          target_branch: "main",
          sha: "head-sha",
          diff_refs: { base_sha: "base-sha", head_sha: "head-sha" },
          author: { id: 9, username: "author", avatar_url: null },
          detailed_merge_status: "mergeable",
        });
      }
      if (url.includes("/pipelines?") && !url.includes("/jobs")) {
        return jsonResponse([
          {
            id: 80,
            status: "running",
            name: "merge request",
            web_url: "https://gitlab.com/acme/review/-/pipelines/80",
          },
        ]);
      }
      if (url.includes("/pipelines/80/jobs")) {
        return jsonResponse([
          {
            id: 4,
            name: "optional",
            status: "running",
            allow_failure: true,
          },
        ]);
      }
      throw new Error(`Unexpected request: ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);
    const provider = new GitLabProvider("token");

    await expect(provider.getPullRequestLifecycle("42", 12)).resolves.toEqual({
      mergeBypassPermission: "unsupported",
      canBypassMergeRequirements: false,
      checks: [
        {
          id: "pipeline-80",
          name: "merge request",
          state: "in_progress",
          webUrl: "https://gitlab.com/acme/review/-/pipelines/80",
          required: false,
        },
        {
          id: "job-4",
          name: "optional",
          state: "in_progress",
          description: undefined,
          webUrl: undefined,
          required: false,
        },
      ],
      summary: "passing",
      pullRequestState: "open",
      headSha: "head-sha",
      mergeable: true,
      canMerge: true,
      mergeBlockedReason: undefined,
      mergeActionLabel: "Merge",
      hasMergePermission: true,
    });
  });

  it("normalizes Azure statuses and completes the reviewed commit", async () => {
    const fetchMock = vi.fn(
      async (input: string | URL | Request, init?: RequestInit) => {
        const url = requestUrl(input);
        if (url.includes("/statuses?")) {
          return jsonResponse({
            value: [
              {
                id: 1,
                state: "failed",
                description: "Build failed",
                context: { name: "Build" },
                targetUrl: "https://dev.azure.com/acme/build/1",
                creationDate: "2026-08-30T08:00:00Z",
              },
              {
                id: 2,
                state: "succeeded",
                description: "Build recovered",
                context: { name: "Build" },
                creationDate: "2026-08-30T09:00:00Z",
              },
              {
                id: 3,
                state: "succeeded",
                description: "Policy succeeded",
                context: { genre: "policy", name: "Build" },
                creationDate: "2026-08-30T09:30:00Z",
              },
              {
                id: 4,
                state: "pending",
                description: "Policy A",
                context: { genre: "policy" },
                creationDate: "2026-08-30T09:40:00Z",
              },
              {
                id: 5,
                state: "succeeded",
                description: "Policy B",
                context: { genre: "policy" },
                creationDate: "2026-08-30T09:45:00Z",
              },
            ],
          });
        }
        if (url.includes("/pullRequests/12?") && init?.method === "PATCH") {
          return jsonResponse({
            pullRequestId: 12,
            title: "Checks",
            status: "completed",
            isDraft: false,
            sourceRefName: "refs/heads/feature",
            targetRefName: "refs/heads/main",
            lastMergeSourceCommit: { commitId: "head-sha" },
            lastMergeTargetCommit: { commitId: "base-sha" },
            repository: { webUrl: "https://dev.azure.com/acme/repo" },
            createdBy: { id: "author-1", displayName: "Author" },
          });
        }
        if (url.includes("/pullRequests/12?")) {
          return jsonResponse({
            pullRequestId: 12,
            title: "Checks",
            status: "active",
            isDraft: false,
            mergeStatus: "succeeded",
            sourceRefName: "refs/heads/feature",
            targetRefName: "refs/heads/main",
            lastMergeSourceCommit: { commitId: "head-sha" },
            lastMergeTargetCommit: { commitId: "base-sha" },
            repository: { webUrl: "https://dev.azure.com/acme/repo" },
            createdBy: { id: "author-1", displayName: "Author" },
          });
        }
        throw new Error(`Unexpected request: ${url}`);
      },
    );
    vi.stubGlobal("fetch", fetchMock);
    const provider = new AzureDevOpsProvider(
      "token",
      "https://dev.azure.com/acme",
    );

    await expect(provider.getPullRequestLifecycle("repo", 12)).resolves.toEqual(
      {
        mergeBypassPermission: "unknown",
        canBypassMergeRequirements: false,
        checks: [
          {
            id: "status-2",
            name: "Build",
            state: "success",
            description: "Build recovered",
            webUrl: undefined,
          },
          {
            id: "status-3",
            name: "Build",
            state: "success",
            description: "Policy succeeded",
            webUrl: undefined,
          },
          {
            id: "status-4",
            name: "Status 4",
            state: "in_progress",
            description: "Policy A",
            webUrl: undefined,
          },
          {
            id: "status-5",
            name: "Status 5",
            state: "success",
            description: "Policy B",
            webUrl: undefined,
          },
        ],
        summary: "pending",
        pullRequestState: "open",
        headSha: "head-sha",
        mergeable: true,
        canMerge: true,
        mergeBlockedReason: undefined,
        mergeActionLabel: "Complete",
        hasMergePermission: true,
      },
    );
    await provider.mergePullRequest({
      repositoryExternalId: "repo",
      pullRequestNumber: 12,
      headSha: "head-sha",
    });
    const completeRequest = fetchMock.mock.calls.find(
      ([input, init]) =>
        requestUrl(input).includes("/pullRequests/12?") &&
        init?.method === "PATCH",
    );
    expect(JSON.parse(String(completeRequest?.[1]?.body))).toEqual({
      status: "completed",
      lastMergeSourceCommit: { commitId: "head-sha" },
      completionOptions: {
        mergeStrategy: "noFastForward",
        deleteSourceBranch: false,
      },
    });
  });

  it("allows Azure complete when blocking policies passed and optional statuses are pending", async () => {
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = requestUrl(input);
      if (url.includes("/policy/evaluations")) {
        return jsonResponse({
          value: [
            {
              evaluationId: "eval-1",
              status: "approved",
              configuration: {
                id: "policy-build",
                isEnabled: true,
                isBlocking: true,
                type: { displayName: "Build" },
              },
            },
            {
              evaluationId: "eval-2",
              status: "running",
              configuration: {
                id: "policy-optional",
                isEnabled: true,
                isBlocking: false,
                type: { displayName: "Optional status" },
              },
            },
          ],
        });
      }
      if (url.includes("/statuses?")) {
        return jsonResponse({
          value: [
            {
              id: 4,
              state: "pending",
              description: "Preview",
              context: { name: "Preview" },
              creationDate: "2026-08-30T09:40:00Z",
            },
          ],
        });
      }
      if (url.includes("/pullRequests/12?")) {
        return jsonResponse({
          pullRequestId: 12,
          title: "Checks",
          status: "active",
          isDraft: false,
          mergeStatus: "succeeded",
          sourceRefName: "refs/heads/feature",
          targetRefName: "refs/heads/main",
          lastMergeSourceCommit: { commitId: "head-sha" },
          lastMergeTargetCommit: { commitId: "base-sha" },
          repository: {
            webUrl: "https://dev.azure.com/acme/repo",
            project: { id: "project-1", name: "acme" },
          },
          createdBy: { id: "author-1", displayName: "Author" },
        });
      }
      throw new Error(`Unexpected request: ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);
    const provider = new AzureDevOpsProvider(
      "token",
      "https://dev.azure.com/acme",
    );

    await expect(provider.getPullRequestLifecycle("repo", 12)).resolves.toEqual(
      {
        mergeBypassPermission: "unknown",
        canBypassMergeRequirements: false,
        checks: [
          {
            id: "status-4",
            name: "Preview",
            state: "in_progress",
            description: "Preview",
            webUrl: undefined,
            required: false,
          },
          {
            id: "policy-policy-build",
            name: "Build",
            state: "success",
            required: true,
          },
          {
            id: "policy-policy-optional",
            name: "Optional status",
            state: "in_progress",
            required: false,
          },
        ],
        summary: "passing",
        pullRequestState: "open",
        headSha: "head-sha",
        mergeable: true,
        canMerge: true,
        mergeBlockedReason: undefined,
        mergeActionLabel: "Complete",
        hasMergePermission: true,
      },
    );
  });

  it("keeps Azure statuses required when only deleted or disabled policies exist", async () => {
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = requestUrl(input);
      if (url.includes("/policy/evaluations")) {
        return jsonResponse({
          value: [
            {
              evaluationId: "eval-deleted",
              status: "approved",
              configuration: {
                id: "policy-deleted",
                isEnabled: true,
                isBlocking: true,
                isDeleted: true,
                type: { displayName: "Deleted build" },
              },
            },
            {
              evaluationId: "eval-disabled",
              status: "approved",
              configuration: {
                id: "policy-disabled",
                isEnabled: false,
                isBlocking: true,
                type: { displayName: "Disabled build" },
              },
            },
          ],
        });
      }
      if (url.includes("/statuses?")) {
        return jsonResponse({
          value: [
            {
              id: 4,
              state: "failed",
              description: "Build failed",
              context: { name: "Build" },
              creationDate: "2026-08-30T09:40:00Z",
            },
          ],
        });
      }
      if (url.includes("/pullRequests/12?")) {
        return jsonResponse({
          pullRequestId: 12,
          title: "Checks",
          status: "active",
          isDraft: false,
          mergeStatus: "succeeded",
          sourceRefName: "refs/heads/feature",
          targetRefName: "refs/heads/main",
          lastMergeSourceCommit: { commitId: "head-sha" },
          lastMergeTargetCommit: { commitId: "base-sha" },
          repository: {
            webUrl: "https://dev.azure.com/acme/repo",
            project: { id: "project-1", name: "acme" },
          },
          createdBy: { id: "author-1", displayName: "Author" },
        });
      }
      throw new Error(`Unexpected request: ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);
    const provider = new AzureDevOpsProvider(
      "token",
      "https://dev.azure.com/acme",
    );

    await expect(provider.getPullRequestLifecycle("repo", 12)).resolves.toEqual(
      {
        mergeBypassPermission: "unknown",
        canBypassMergeRequirements: false,
        checks: [
          {
            id: "status-4",
            name: "Build",
            state: "failure",
            description: "Build failed",
            webUrl: undefined,
          },
        ],
        summary: "failing",
        pullRequestState: "open",
        headSha: "head-sha",
        mergeable: true,
        canMerge: true,
        mergeBlockedReason: undefined,
        mergeActionLabel: "Complete",
        hasMergePermission: true,
      },
    );
  });

  it("resolves a GitHub conversation through its review-thread node", async () => {
    const requests: Array<{ url: string; body?: string }> = [];
    const fetchMock = vi.fn(async (input: string | URL | Request, init) => {
      const url = requestUrl(input);
      requests.push({ url, body: init?.body?.toString() });
      if (url.endsWith("/repositories/42")) {
        return jsonResponse({
          id: 42,
          node_id: "R_kgDOReviewDuck",
          name: "review",
          full_name: "acme/review",
          private: false,
          html_url: "https://github.com/acme/review",
          default_branch: "main",
        });
      }
      if (url === "https://api.github.com/graphql") {
        const body = init?.body?.toString() ?? "";
        if (body.includes("ReviewDuckSetReviewThreadResolution")) {
          return jsonResponse({
            data: { resolveReviewThread: { thread: { isResolved: true } } },
          });
        }
        return jsonResponse({
          data: {
            node: {
              pullRequest: {
                reviewThreads: {
                  nodes: [
                    {
                      id: "PRRT_thread",
                      isResolved: false,
                      comments: {
                        nodes: [{ fullDatabaseId: "901", replyTo: null }],
                      },
                    },
                  ],
                  pageInfo: { hasNextPage: false, endCursor: null },
                },
              },
            },
          },
        });
      }
      throw new Error(`Unexpected provider request: ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    await expect(
      new GitHubProvider("token").setInlineThreadResolution({
        repositoryExternalId: "42",
        pullRequestNumber: 8,
        threadExternalId: "901",
        resolved: true,
      }),
    ).resolves.toBeUndefined();

    const mutation = requests.at(-1);
    expect(mutation?.body).toContain("resolveReviewThread");
    expect(mutation?.body).toContain("PRRT_thread");
  });

  it("reports a failed thread lookup rather than a missing conversation", async () => {
    // A refused GraphQL request must not read as "no such conversation".
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request) => {
        const url = requestUrl(input);
        if (url.endsWith("/repositories/42")) {
          return jsonResponse({
            id: 42,
            node_id: "R_kgDOReviewDuck",
            name: "review",
            full_name: "acme/review",
            private: false,
            html_url: "https://github.com/acme/review",
            default_branch: "main",
          });
        }
        // The walk itself is what fails: its result is what a missing thread
        // would otherwise be read from.
        if (url === "https://api.github.com/graphql") {
          return new Response(JSON.stringify({ message: "Bad credentials" }), {
            status: 401,
            headers: { "Content-Type": "application/json" },
          });
        }
        throw new Error(`Unexpected provider request: ${url}`);
      }),
    );

    await expect(
      new GitHubProvider("token").setInlineThreadResolution({
        repositoryExternalId: "42",
        pullRequestNumber: 8,
        threadExternalId: "901",
        resolved: true,
      }),
    ).rejects.toMatchObject({ status: 401 });
  });

  it("edits and deletes GitHub review comments on the documented route", async () => {
    const requests: Array<{ method: string; url: string }> = [];
    const fetchMock = vi.fn(async (input: string | URL | Request, init) => {
      const url = requestUrl(input);
      requests.push({ method: init?.method ?? "GET", url });
      if (url.endsWith("/repositories/42")) {
        return jsonResponse({
          id: 42,
          name: "review",
          full_name: "acme/review",
          private: false,
          html_url: "https://github.com/acme/review",
          default_branch: "main",
        });
      }
      if (url.includes("/repos/acme/review/pulls/comments/901")) {
        return init?.method === "DELETE"
          ? new Response(null, { status: 204 })
          : jsonResponse({ id: 901, body: "Rewritten." });
      }
      throw new Error(`Unexpected provider request: ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    const provider = new GitHubProvider("token");
    await provider.editInlineComment({
      repositoryExternalId: "42",
      pullRequestNumber: 8,
      threadExternalId: "901",
      commentExternalId: "901",
      body: "Rewritten.",
    });
    await provider.deleteInlineComment({
      repositoryExternalId: "42",
      pullRequestNumber: 8,
      threadExternalId: "901",
      commentExternalId: "901",
    });

    expect(requests.map(({ method, url }) => `${method} ${url}`)).toEqual([
      "GET https://api.github.com/repositories/42",
      "PATCH https://api.github.com/repos/acme/review/pulls/comments/901",
      "DELETE https://api.github.com/repos/acme/review/pulls/comments/901",
    ]);
  });

  it("passes over a comment a retried delete finds already gone", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request) => {
        const url = requestUrl(input);
        if (url.endsWith("/repositories/42")) {
          return jsonResponse({
            id: 42,
            name: "review",
            full_name: "acme/review",
            private: false,
            html_url: "https://github.com/acme/review",
            default_branch: "main",
          });
        }
        if (url.includes("/pulls/comments/901")) {
          return new Response(JSON.stringify({ message: "Not Found" }), {
            status: 404,
            headers: { "Content-Type": "application/json" },
          });
        }
        throw new Error(`Unexpected provider request: ${url}`);
      }),
    );

    // A conversation is deleted one comment at a time, so a retry after a
    // partial failure asks again for comments that already left.
    await expect(
      new GitHubProvider("token").deleteInlineComment({
        repositoryExternalId: "42",
        pullRequestNumber: 8,
        threadExternalId: "901",
        commentExternalId: "901",
      }),
    ).resolves.toBeUndefined();
  });

  it("resolves an Azure DevOps conversation as fixed", async () => {
    let patched: string | undefined;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request, init) => {
        const url = requestUrl(input);
        if (url.includes("/threads/77")) {
          patched = init?.body?.toString();
          return jsonResponse({ id: 77, status: "fixed" });
        }
        throw new Error(`Unexpected provider request: ${url}`);
      }),
    );

    await new AzureDevOpsProvider(
      "token",
      "https://dev.azure.com/acme",
    ).setInlineThreadResolution({
      repositoryExternalId: "repo",
      pullRequestNumber: 12,
      threadExternalId: "77",
      resolved: true,
    });

    expect(patched).toBe(JSON.stringify({ status: "fixed" }));
  });

  it("resolves a GitLab discussion through its discussion route", async () => {
    let resolved: string | undefined;
    let method: string | undefined;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request, init) => {
        const url = requestUrl(input);
        if (url.includes("/discussions/abc123")) {
          resolved = init?.body?.toString();
          method = init?.method;
          return jsonResponse({ id: "abc123", notes: [] });
        }
        throw new Error(`Unexpected provider request: ${url}`);
      }),
    );

    await new GitLabProvider("token").setInlineThreadResolution({
      repositoryExternalId: "9",
      pullRequestNumber: 4,
      threadExternalId: "abc123",
      resolved: true,
    });

    expect(method).toBe("PUT");
    expect(resolved).toBe(JSON.stringify({ resolved: true }));
  });
});

describe("native comment attachments", () => {
  it("uploads Azure bytes to the scoped pull request with a unique filename", async () => {
    mockJson({ url: "https://dev.azure.com/acme/attachment" });
    const file = new File(["bytes"], "image-unique.png", { type: "image/png" });
    expect(
      await new AzureDevOpsProvider(
        "secret",
        "https://dev.azure.com/acme",
      ).uploadCommentImage({
        repositoryExternalId: "repo",
        pullRequestNumber: 4,
        file,
      }),
    ).toBe("https://dev.azure.com/acme/attachment");
    expect(vi.mocked(fetch).mock.calls[0]?.[0]).toContain(
      "/repositories/repo/pullRequests/4/attachments/image-unique.png?",
    );
    expect(vi.mocked(fetch).mock.calls[0]?.[1]?.body).toEqual(
      new TextEncoder().encode("bytes"),
    );
  });
  it("uploads GitLab multipart data and returns an absolute native URL", async () => {
    mockJson({ full_path: "/-/project/4/uploads/secret/image.png" });
    expect(
      await new GitLabProvider("secret").uploadCommentImage({
        repositoryExternalId: "4",
        pullRequestNumber: 2,
        file: new File(["bytes"], "image.png"),
      }),
    ).toBe("https://gitlab.com/-/project/4/uploads/secret/image.png");
    const request = vi.mocked(fetch).mock.calls[0]?.[1];
    expect(request?.body).toBeInstanceOf(Uint8Array);
    expect(new Headers(request?.headers).get("content-type")).toMatch(
      /^multipart\/form-data; boundary=/,
    );
    expect(new TextDecoder().decode(request?.body as Uint8Array)).toContain(
      'name="file"; filename="image.png"',
    );
  });
  it("uses GitHub's user-attachment endpoint and rejects installation tokens", async () => {
    mockJson({ url: "https://github.com/user-attachments/assets/image" });
    const input = {
      repositoryExternalId: "42",
      pullRequestNumber: 2,
      file: new File(["bytes"], "image.png", { type: "image/png" }),
    };
    await expect(
      new GitHubProvider("secret").uploadCommentImage(input),
    ).resolves.toContain("user-attachments");
    expect(String(vi.mocked(fetch).mock.calls[0]?.[0])).toContain(
      "https://uploads.github.com/user-attachments/assets?",
    );
    expect(String(vi.mocked(fetch).mock.calls[0]?.[0])).toContain(
      "repository_id=42",
    );
    await expect(
      new GitHubProvider(
        "secret",
        "https://api.github.com",
        true,
      ).uploadCommentImage(input),
    ).rejects.toThrow("personal GitHub.com connection");
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});

describe("code search", () => {
  it("asks GitHub for files with every name in one repository", async () => {
    const fetchMock = vi.fn(async (input: string | URL | Request) =>
      requestUrl(input).includes("/search/code")
        ? jsonResponse({
            incomplete_results: false,
            items: [{ path: "src/a.ts" }],
            total_count: 101,
          })
        : jsonResponse({ full_name: "acme/shop" }),
    );
    vi.stubGlobal("fetch", fetchMock);

    expect(
      await new GitHubProvider("token").searchCode({
        repositoryExternalId: "42",
        names: ["Cart", "total"],
        ref: "abc",
      }),
    ).toEqual({ complete: false, paths: ["src/a.ts"] });
    const [url] = fetchMock.mock.calls.at(-1) ?? [];
    expect(new URL(requestUrl(url ?? "")).searchParams.get("q")).toBe(
      '"Cart" "total" in:file repo:acme/shop',
    );
  });

  it("asks GitLab for the lines of one revision", async () => {
    const fetchMock = vi.fn(async (_input: string | URL | Request) =>
      jsonResponse([{ path: "src/a.ts" }, { path: "src/a.ts" }]),
    );
    vi.stubGlobal("fetch", fetchMock);

    expect(
      await new GitLabProvider("token").searchCode({
        repositoryExternalId: "9",
        names: ["Cart", "total"],
        ref: "abc",
      }),
    ).toEqual({ complete: true, paths: ["src/a.ts"] });
    expect(requestUrl(fetchMock.mock.calls[0]?.[0] ?? "")).toContain(
      "/projects/9/search?scope=blobs&per_page=100&ref=abc&search=Cart",
    );
  });
});

describe("pull request file commits", () => {
  it("keeps GitHub patches for commits that belong to the pull request", async () => {
    const listedCommit = {
      sha: "aaa1111",
      html_url: "https://github.com/acme/review-duck/commit/aaa1111",
      commit: {
        message: "Add flag\n\nBody",
        author: { name: "Ada", date: "2026-09-01T00:00:00Z" },
      },
      author: { login: "ada" },
      parents: [{ sha: "base" }],
    };
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request) => {
        const url = requestUrl(input);
        if (url.includes("/pulls/7/commits"))
          return jsonResponse([listedCommit]);
        if (url.includes("/commits?")) {
          return jsonResponse([
            listedCommit,
            {
              ...listedCommit,
              sha: "not-in-pr",
              parents: [{ sha: "older" }],
            },
          ]);
        }
        return jsonResponse({
          files: [
            {
              filename: "src/auth/session.ts",
              patch: "@@ -1,1 +1,1 @@\n-old\n+new\n",
            },
          ],
        });
      }),
    );

    const listed = await new GitHubProvider("token").listPullRequestFileCommits(
      {
        repositoryExternalId: "42",
        pullRequestNumber: 7,
        path: "src/auth/session.ts",
        headSha: "headsha",
      },
    );

    expect(listed.truncated).toBe(false);
    expect(listed.commits).toEqual([
      {
        sha: "aaa1111",
        author: "ada",
        authoredAt: "2026-09-01T00:00:00Z",
        message: "Add flag\n\nBody",
        url: "https://github.com/acme/review-duck/commit/aaa1111",
        patch: "@@ -1,1 +1,1 @@\n-old\n+new\n",
        merge: false,
      },
    ]);
  });
});

describe("pull request comments", () => {
  const comment = {
    repositoryExternalId: "42",
    pullRequestNumber: 7,
    body: "Summary",
  };

  /** Answers every request with one body and returns what was requested. */
  function answerWith(body: unknown) {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockImplementation(async () => Response.json(body));
    vi.stubGlobal("fetch", fetchMock);
    return () =>
      fetchMock.mock.calls.map(([url, init]) => ({
        url: String(url),
        method: init?.method,
        body: JSON.parse(String(init?.body)) as unknown,
      }));
  }

  it("keeps GitHub's in the conversation rather than on a line", async () => {
    const requests = answerWith({ id: 71 });
    const provider = new GitHubProvider("token");
    await expect(provider.createPullRequestComment(comment)).resolves.toEqual({
      externalId: "71",
    });
    await provider.editPullRequestComment({
      ...comment,
      commentExternalId: "71",
      body: "Updated",
    });
    expect(requests()).toEqual([
      {
        url: "https://api.github.com/repositories/42/issues/7/comments",
        method: "POST",
        body: { body: "Summary" },
      },
      {
        url: "https://api.github.com/repositories/42/issues/comments/71",
        method: "PATCH",
        body: { body: "Updated" },
      },
    ]);
  });

  it("posts GitLab's as a note that needs no resolution", async () => {
    const requests = answerWith({ id: 71 });
    const provider = new GitLabProvider("token");
    await expect(provider.createPullRequestComment(comment)).resolves.toEqual({
      externalId: "71",
    });
    await provider.editPullRequestComment({
      ...comment,
      commentExternalId: "71",
      body: "Updated",
    });
    expect(requests()).toEqual([
      {
        url: "https://gitlab.com/api/v4/projects/42/merge_requests/7/notes",
        method: "POST",
        body: { body: "Summary" },
      },
      {
        url: "https://gitlab.com/api/v4/projects/42/merge_requests/7/notes/71",
        method: "PUT",
        body: { body: "Updated" },
      },
    ]);
  });

  it("opens Azure DevOps's in a closed thread so it blocks nothing", async () => {
    const requests = answerWith({ id: 71 });
    const provider = new AzureDevOpsProvider(
      "token",
      "https://dev.azure.com/acme",
    );
    await expect(provider.createPullRequestComment(comment)).resolves.toEqual({
      externalId: "71",
    });
    await provider.editPullRequestComment({
      ...comment,
      commentExternalId: "71",
      body: "Updated",
    });
    const threads =
      "https://dev.azure.com/acme/_apis/git/repositories/42/pullRequests/7/threads";
    expect(requests()).toEqual([
      {
        url: `${threads}?api-version=7.1`,
        method: "POST",
        body: {
          comments: [
            { parentCommentId: 0, content: "Summary", commentType: 1 },
          ],
          status: 4,
        },
      },
      {
        url: `${threads}/71/comments/1?api-version=7.1`,
        method: "PATCH",
        body: { content: "Updated" },
      },
    ]);
  });
});

describe("reporting a status", () => {
  const report = {
    repositoryExternalId: "42",
    pullRequestNumber: 7,
    headSha: "a".repeat(40),
    name: "ReviewDuck",
    state: "failure",
    description: "1 open finding: 1 critical",
    targetUrl: "https://reviewduck.example/import",
  } as const;

  /** Answers every request alike and hands back what was sent. */
  function answerWith(answer: () => Response) {
    const fetchMock = vi.fn<typeof fetch>().mockImplementation(async () => {
      return answer();
    });
    vi.stubGlobal("fetch", fetchMock);
    return () =>
      fetchMock.mock.calls.map(([url, init]) => ({
        url: String(url),
        body: init?.body ? (JSON.parse(String(init.body)) as unknown) : null,
      }));
  }

  it("names the commit on GitHub", async () => {
    const requests = answerWith(() => Response.json({ id: 1 }));
    await new GitHubProvider("token").reportStatus(report);
    expect(requests()).toEqual([
      {
        url: `https://api.github.com/repositories/42/statuses/${report.headSha}`,
        body: {
          state: "failure",
          context: "ReviewDuck",
          description: report.description,
          target_url: report.targetUrl,
        },
      },
    ]);
  });

  it("uses GitLab's states and accepts one that did not change", async () => {
    const requests = answerWith(() =>
      Response.json(
        { message: { state: ["Cannot transition status via :drop"] } },
        { status: 400 },
      ),
    );
    await new GitLabProvider("token").reportStatus(report);
    expect(requests()).toEqual([
      {
        url: `https://gitlab.com/api/v4/projects/42/statuses/${report.headSha}`,
        body: {
          state: "failed",
          name: "ReviewDuck",
          description: report.description,
          target_url: report.targetUrl,
        },
      },
    ]);

    answerWith(() => Response.json({ message: "bad name" }, { status: 400 }));
    await expect(
      new GitLabProvider("token").reportStatus(report),
    ).rejects.toThrow("400");
  });

  it("ties Azure DevOps's to the iteration of the revision", async () => {
    const requests = answerWith(() =>
      Response.json({
        value: [
          { id: 1, sourceRefCommit: { commitId: report.headSha } },
          { id: 2, sourceRefCommit: { commitId: "b".repeat(40) } },
        ],
      }),
    );
    const provider = new AzureDevOpsProvider(
      "token",
      "https://dev.azure.com/acme",
    );
    await provider.reportStatus(report);
    const pullRequest =
      "https://dev.azure.com/acme/_apis/git/repositories/42/pullRequests/7";
    expect(requests()).toEqual([
      { url: `${pullRequest}/iterations?api-version=7.1`, body: null },
      {
        url: `${pullRequest}/iterations/1/statuses?api-version=7.1`,
        body: {
          state: "failed",
          description: report.description,
          targetUrl: report.targetUrl,
          context: { genre: "reviewduck", name: "ReviewDuck" },
        },
      },
    ]);

    await provider.reportStatus({ ...report, headSha: "c".repeat(40) });
    expect(requests()).toHaveLength(3);
  });
});
