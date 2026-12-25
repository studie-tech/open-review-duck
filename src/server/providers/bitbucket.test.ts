import { afterEach, describe, expect, it, vi } from "vitest";
import { BitbucketProvider } from "./bitbucket";
import { ProviderError } from "./types";

vi.mock("~/server/security/remote-url", () => ({
  safeRemoteFetch: (url: string, init: RequestInit) =>
    globalThis.fetch(url, init),
}));

afterEach(() => vi.unstubAllGlobals());

const API = "https://api.bitbucket.org/2.0";
const repository = "{workspace-1}/{repository-1}";
const root = `${API}/repositories/%7Bworkspace-1%7D/%7Brepository-1%7D`;
const headSha = "a1".repeat(20);
const targetSha = "b2".repeat(20);
const mergeBase = "c3".repeat(20);
const provider = new BitbucketProvider("api-token");

type Route = object | string | Response;

/**
 * Answers requests from a table of "METHOD address" and records them. Anything
 * not in the table is not found, as it is on Bitbucket.
 */
function bitbucket(routes: Record<string, Route>) {
  const requests: Array<{ body: unknown; route: string }> = [];
  const fetchMock = vi.fn(async (url: string, init: RequestInit = {}) => {
    const route = `${init.method ?? "GET"} ${decodeURIComponent(url.replaceAll("+", " ")).replace(decodeURIComponent(root), "")}`;
    requests.push({
      route,
      body: typeof init.body === "string" ? JSON.parse(init.body) : undefined,
    });
    const answer = routes[route];
    if (answer === undefined) return new Response(null, { status: 404 });
    if (answer instanceof Response) return answer;
    return new Response(
      typeof answer === "string" ? answer : JSON.stringify(answer),
    );
  });
  vi.stubGlobal("fetch", fetchMock);
  return { fetchMock, requests };
}

/** Builds a pull request as Bitbucket describes one. */
function pull(changes: object = {}) {
  return {
    id: 7,
    title: "Refund orders",
    summary: { raw: "Adds refunds." },
    state: "OPEN",
    draft: false,
    author: { uuid: "{ada}", display_name: "Ada", nickname: "ada" },
    source: {
      repository: { uuid: "{repository-1}" },
      branch: { name: "feature/refunds" },
      commit: { hash: headSha.slice(0, 12) },
    },
    destination: {
      repository: { uuid: "{repository-1}" },
      branch: { name: "main", default_merge_strategy: "squash" },
      commit: { hash: targetSha.slice(0, 12) },
    },
    reviewers: [{ uuid: "{grace}" }],
    participants: [],
    links: {
      html: { href: "https://bitbucket.org/acme/shop/pull-requests/7" },
    },
    ...changes,
  };
}

/** Routes that complete the short hashes of `pull`. */
const commits = {
  [`GET /commit/${headSha.slice(0, 12)}?fields=hash`]: { hash: headSha },
  [`GET /commit/${targetSha.slice(0, 12)}?fields=hash`]: { hash: targetSha },
};

/** Where a decision or merge about the reviewed revision is aimed. */
const reviewed = {
  repositoryExternalId: repository,
  pullRequestNumber: 7,
  headSha,
};

describe("connections and repositories", () => {
  it("identifies the account behind an API token", async () => {
    const { fetchMock } = bitbucket({
      [`GET ${API}/user`]: { uuid: "{ada}", display_name: "Ada" },
    });
    expect(await provider.getConnectionIdentity()).toEqual({
      externalAccountId: "{ada}",
      displayName: "Ada",
    });
    const headers = new Headers(fetchMock.mock.calls[0]?.[1]?.headers);
    expect(headers.get("authorization")).toBe("Bearer api-token");
  });

  it("lists repositories of every open workspace by lasting ids", async () => {
    /** Names the listing of one workspace. */
    const listing = (workspace: string) =>
      `GET ${API}/repositories/${workspace}?role=member&sort=-updated_on&pagelen=100`;
    bitbucket({
      [`GET ${API}/user/workspaces?pagelen=100`]: {
        values: [
          { workspace: { uuid: "{workspace-1}" } },
          { workspace: { uuid: "{closed}" } },
        ],
      },
      [listing("{workspace-1}")]: {
        values: [
          {
            uuid: "{repository-1}",
            full_name: "acme/shop",
            is_private: true,
            mainbranch: { name: "trunk" },
            links: { html: { href: "https://bitbucket.org/acme/shop" } },
          },
        ],
      },
      [listing("{closed}")]: new Response(null, { status: 403 }),
    });
    expect(await provider.listRepositories()).toEqual([
      {
        externalId: repository,
        owner: "acme",
        name: "shop",
        defaultBranch: "trunk",
        webUrl: "https://bitbucket.org/acme/shop",
        isPrivate: true,
      },
    ]);
  });

  it("follows pages, but never to another host", async () => {
    const first = `GET /refs/branches?pagelen=100`;
    const about = {
      uuid: "{repository-1}",
      full_name: "acme/shop",
      mainbranch: { name: "main" },
      links: {},
    };
    const main = { name: "main", target: { hash: targetSha }, links: {} };
    const next = { name: "a/b", target: { hash: headSha }, links: {} };
    bitbucket({
      "GET ": about,
      [first]: { values: [main], next: `${root}/refs/branches?page=2` },
      "GET /refs/branches?page=2": { values: [next] },
    });
    expect(await provider.listBranches(repository)).toEqual([
      {
        name: "main",
        sha: targetSha,
        webUrl: "https://bitbucket.org/acme/shop/branch/main",
        isDefault: true,
      },
      {
        name: "a/b",
        sha: headSha,
        webUrl: "https://bitbucket.org/acme/shop/branch/a/b",
        isDefault: false,
      },
    ]);
    bitbucket({
      "GET ": about,
      [first]: { values: [], next: "https://example.com/2.0/steal" },
    });
    await expect(provider.listBranches(repository)).rejects.toThrow(
      "invalid pagination link",
    );
  });

  it("keeps one hook and repairs it", async () => {
    const callbackUrl = "https://reviewduck.test/api/webhooks/bitbucket?hook=1";
    const input = { repositoryExternalId: repository, callbackUrl };
    const { requests } = bitbucket({
      "GET /hooks?pagelen=100": {
        values: [
          { uuid: "{other}", url: "https://example.com" },
          { uuid: "{ours}", url: callbackUrl },
        ],
      },
      "PUT /hooks/{ours}": { uuid: "{ours}", url: callbackUrl },
    });
    expect(
      await provider.ensureRepositoryWebhook({ ...input, secret: "secret" }),
    ).toEqual(["{ours}"]);
    expect(requests.at(-1)?.body).toMatchObject({
      url: callbackUrl,
      active: true,
      secret: "secret",
      events: expect.arrayContaining(["pullrequest:fulfilled"]),
    });
    await provider.removeRepositoryWebhook({
      ...input,
      remoteHookIds: ["{gone}"],
    });
    expect(requests.at(-1)?.route).toBe("DELETE /hooks/{gone}");
  });
});

describe("pull requests", () => {
  it("completes the short hashes Bitbucket gives", async () => {
    bitbucket({ "GET /pullrequests/7": pull(), ...commits });
    expect(await provider.getPullRequest(repository, 7)).toEqual({
      externalId: "7",
      number: 7,
      title: "Refund orders",
      description: "Adds refunds.",
      authorLogin: "ada",
      authorAvatarUrl: undefined,
      authorExternalId: "{ada}",
      reviewerExternalIds: ["{grace}"],
      sourceBranch: "feature/refunds",
      targetBranch: "main",
      headSha,
      baseSha: targetSha,
      state: "open",
      webUrl: "https://bitbucket.org/acme/shop/pull-requests/7",
      additions: 0,
      deletions: 0,
      changedFiles: 0,
      labels: [],
    });
  });

  it("asks for the branches of many pull requests together", async () => {
    const second = pull({
      id: 8,
      draft: true,
      source: {
        repository: { uuid: "{repository-1}" },
        branch: { name: 'say-"hi"' },
        commit: { hash: "d4d4d4d4d4d4" },
      },
    });
    const { requests } = bitbucket({
      'GET /pullrequests?q=state = "OPEN" AND reviewers.uuid = "{grace}"&fields=+values.reviewers,+values.participants&pagelen=50':
        { values: [pull(), second, fromFork()] },
      'GET /refs/branches?q=name = "feature/refunds" OR name = "main" OR name = "say-\\"hi\\""&fields=next,values.target.hash&pagelen=100':
        {
          values: [
            { target: { hash: headSha } },
            { target: { hash: targetSha } },
            { target: { hash: "e5".repeat(20) } },
          ],
        },
      "GET /commit/d4d4d4d4d4d4?fields=hash": { hash: "d4".repeat(20) },
    });
    const found = await provider.listOpenPullRequests(repository, {
      reviewerExternalAccountId: "{grace}",
    });
    expect(
      found.map(({ headSha: head, number, state }) => [number, state, head]),
    ).toEqual([
      [7, "open", headSha],
      [8, "draft", "d4".repeat(20)],
    ]);
    expect(requests).toHaveLength(3);
  });

  it("says that it cannot read a fork", async () => {
    bitbucket({ "GET /pullrequests/9": fromFork() });
    await expect(provider.getPullRequest(repository, 9)).rejects.toThrow(
      "Bitbucket keeps the code of a fork's pull request in the fork",
    );
  });

  it("reads changed files against the commit the branch left from", async () => {
    /** Names a file at one revision. */
    const source = (sha: string, path: string) => `GET /src/${sha}/${path}`;
    bitbucket({
      "GET /pullrequests/7": pull(),
      ...commits,
      [`GET /merge-base/${headSha}..${targetSha}`]: { hash: mergeBase },
      [`GET /diffstat/${headSha}..${mergeBase}?topic=true&pagelen=500`]: {
        values: [
          { status: "added", old: null, new: { path: "src/new file.ts" } },
          {
            status: "renamed",
            old: { path: "src/old.ts" },
            new: { path: "src/renamed.ts" },
          },
          { status: "removed", old: { path: "src/gone.ts" }, new: null },
          {
            status: "modified",
            old: { path: "vendor", attributes: ["subrepository"] },
            new: { path: "vendor", attributes: ["subrepository"] },
          },
          {
            status: "added",
            old: null,
            new: { path: "model.ts", attributes: ["lfs"] },
          },
        ],
      },
      [source(headSha, "src/new file.ts")]: "new",
      [source(headSha, "src/renamed.ts")]: "after",
      [source(mergeBase, "src/old.ts")]: "before",
      [source(mergeBase, "src/gone.ts")]: "gone",
      [source(headSha, "model.ts")]: new Response(null, {
        status: 301,
        headers: { location: "https://media.example.com/model.ts" },
      }),
    });
    const files = await provider.getChangedFiles(repository, 7);
    expect(files).toHaveLength(4);
    expect(files.slice(0, 3)).toMatchObject([
      { path: "src/new file.ts", changeType: "added", content: "new" },
      {
        path: "src/renamed.ts",
        previousPath: "src/old.ts",
        changeType: "renamed",
        content: "after",
        previousContent: "before",
      },
      { path: "src/gone.ts", changeType: "deleted" },
    ]);
  });

  it("descends into folders below the depth of one listing", async () => {
    const deep = "a/b/c/d/e/f/g/h/i/j";
    const query =
      "?max_depth=10&pagelen=100&fields=next,values.type,values.path,values.attributes";
    bitbucket({
      [`GET /src/${headSha}/${query}`]: {
        values: [
          { type: "commit_directory", path: "a" },
          { type: "commit_file", path: "a/index.ts" },
          { type: "commit_file", path: "sub", attributes: "subrepository" },
          { type: "commit_directory", path: deep },
        ],
      },
      [`GET /src/${headSha}/${deep}/${query}`]: {
        values: [{ type: "commit_file", path: `${deep}/k.ts` }],
      },
    });
    expect(await provider.listRepositoryFiles(repository, headSha)).toEqual([
      "a/index.ts",
      `${deep}/k.ts`,
    ]);
  });

  it("searches one repository of its workspace", async () => {
    const { requests } = bitbucket({
      "GET ": { full_name: "acme/shop" },
      [`POST ${API}/workspaces/acme/codesearch`]: {
        matched_files: [{ path: "src/a.ts" }, { path: "src/a.ts" }],
        pagination: { has_more: true },
      },
    });
    expect(
      await provider.searchCode({
        repositoryExternalId: repository,
        names: ["refund"],
        ref: headSha,
      }),
    ).toEqual({ complete: false, paths: ["src/a.ts"] });
    expect(requests.at(-1)?.body).toMatchObject({
      query: {
        search_term: "refund",
        filters: { attribute: "repository", eq: "shop" },
      },
    });
  });

  it("lists the commits that touched a file with their hunks", async () => {
    /** Builds a commit by Ada. */
    const commit = (hash: string, parents: string[]) => ({
      hash,
      date: "2026-12-01T10:00:00+00:00",
      message: `Commit ${hash}`,
      author: { raw: "Ada <ada@example.com>" },
      parents: parents.map((parent) => ({ hash: parent })),
    });
    bitbucket({
      "GET /pullrequests/7/commits?pagelen=100": {
        values: [
          commit("three", ["two", "main"]),
          commit("two", ["one"]),
          commit("one", ["base"]),
        ],
      },
      [`GET /commits/${headSha}?path=src/a.ts&pagelen=100&exclude=main&exclude=base`]:
        {
          values: [{ hash: "three" }, { hash: "one" }],
        },
      "GET /diff/one?path=src/a.ts":
        "diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1 @@\n-a\n+b\n",
    });
    const history = await provider.listPullRequestFileCommits({
      ...reviewed,
      path: "src/a.ts",
    });
    expect(history).toMatchObject({
      truncated: false,
      commits: [
        {
          sha: "one",
          author: "Ada",
          merge: false,
          patch: "@@ -1 +1 @@\n-a\n+b\n",
        },
        { sha: "three", merge: true, patch: null },
      ],
    });
  });
});

describe("decisions and merging", () => {
  const actor = { [`GET ${API}/user`]: { uuid: "{ada}", display_name: "Ada" } };

  it("counts decisions and withdraws the one that was made", async () => {
    const { requests } = bitbucket({
      ...actor,
      "GET /pullrequests/7": pull({
        participants: [
          { user: { uuid: "{ada}" }, state: "changes_requested" },
          { user: { uuid: "{grace}" }, state: "approved" },
          { user: { uuid: "{linus}" }, state: null },
        ],
      }),
      "DELETE /pullrequests/7/request-changes": "",
    });
    expect(
      await provider.getPullRequestReviewState(repository, 7),
    ).toMatchObject({
      decision: "changes_requested",
      approvedCount: 1,
      changesRequestedCount: 1,
      canApprove: true,
      canRequestChanges: false,
      canClear: true,
    });
    await provider.setPullRequestReviewDecision({
      ...reviewed,
      action: "clear",
    });
    expect(requests.at(-1)?.route).toBe(
      "DELETE /pullrequests/7/request-changes",
    );
  });

  it("posts the reason for requested changes as a comment", async () => {
    const { requests } = bitbucket({
      "GET /pullrequests/7": pull(),
      "POST /pullrequests/7/request-changes": {},
      "POST /pullrequests/7/comments": { id: 1 },
    });
    await provider.setPullRequestReviewDecision({
      ...reviewed,
      action: "request_changes",
      body: "Refunds need a test.",
    });
    expect(requests.map(({ route }) => route)).toEqual([
      "GET /pullrequests/7",
      "POST /pullrequests/7/comments",
      "POST /pullrequests/7/request-changes",
    ]);
    expect(requests[1]?.body).toEqual({
      content: { raw: "Refunds need a test." },
    });
  });

  it("takes the reason back when the decision fails", async () => {
    const { requests } = bitbucket({
      "GET /pullrequests/7": pull(),
      "POST /pullrequests/7/approve": new Response(null, { status: 503 }),
      "POST /pullrequests/7/comments": { id: 41 },
      "DELETE /pullrequests/7/comments/41": {},
    });
    await expect(
      provider.setPullRequestReviewDecision({
        ...reviewed,
        action: "approve",
        body: "Looks right.",
      }),
    ).rejects.toMatchObject({ status: 503 });
    expect(requests.at(-1)?.route).toBe("DELETE /pullrequests/7/comments/41");
  });

  it("publishes a draft and keeps its text and reviewers", async () => {
    const { requests } = bitbucket({
      "GET /pullrequests/7": pull({ draft: true }),
      "PUT /pullrequests/7": pull(),
    });
    await provider.markPullRequestReadyForReview(reviewed);
    expect(requests.at(-1)?.body).toEqual({
      title: "Refund orders",
      description: "Adds refunds.",
      reviewers: [{ uuid: "{grace}" }],
      draft: false,
    });
  });

  it("neither approves nor merges a revision nobody reviewed", async () => {
    const { requests } = bitbucket({ "GET /pullrequests/7": pull() });
    const other = { ...reviewed, headSha: "f6".repeat(20) };
    await expect(
      provider.setPullRequestReviewDecision({ ...other, action: "approve" }),
    ).rejects.toThrow("pull request head moved");
    await expect(provider.mergePullRequest(other)).rejects.toThrow(
      "pull request head moved",
    );
    expect(requests.map(({ route }) => route)).toEqual([
      "GET /pullrequests/7",
      "GET /pullrequests/7",
    ]);
  });

  it("merges with the strategy of the target branch", async () => {
    const { requests } = bitbucket({
      "GET /pullrequests/7": pull(),
      "POST /pullrequests/7/merge": new Response(null, { status: 202 }),
    });
    await provider.mergePullRequest(reviewed);
    expect(requests.at(-1)?.body).toEqual({
      type: "pullrequest_merge_parameters",
      merge_strategy: "squash",
    });
  });

  it("reads builds and what blocks a merge", async () => {
    bitbucket({
      "GET /pullrequests/7": pull(),
      ...commits,
      "GET /pullrequests/7/statuses?pagelen=100": {
        values: [
          {
            key: "unit",
            name: "Unit tests",
            state: "FAILED",
            url: "https://ci",
          },
          { key: "lint", state: "INPROGRESS" },
        ],
      },
      "GET /pullrequests/7/mergeability/checks": {
        values: [
          {
            type: "git_mergeability_check",
            status: "PASSED",
            blocking: false,
            reason: "clean",
          },
          {
            type: "standard_merge_check",
            status: "FAILED",
            blocking: true,
            check: { kind: "require_passing_builds_to_merge" },
          },
        ],
      },
    });
    expect(await provider.getPullRequestLifecycle(repository, 7)).toMatchObject(
      {
        headSha,
        pullRequestState: "open",
        checksUnavailable: false,
        checks: [
          { name: "Unit tests", state: "failure", webUrl: "https://ci" },
          { name: "lint", state: "in_progress" },
        ],
        mergeable: true,
        canMerge: false,
        mergeBlockedReason: "Required builds have not passed",
        mergeBlockedFix: "fix_checks",
        hasMergePermission: true,
      },
    );
  });

  it("still answers when builds are off limits and checks have no result", async () => {
    bitbucket({
      "GET /pullrequests/7": pull(),
      ...commits,
      "GET /pullrequests/7/statuses?pagelen=100": new Response(null, {
        status: 403,
      }),
    });
    expect(await provider.getPullRequestLifecycle(repository, 7)).toMatchObject(
      {
        checks: [],
        checksUnavailable: true,
        canMerge: false,
        mergeBlockedReason: "Bitbucket could not evaluate the merge checks",
      },
    );
  });

  it("reports a build status that links somewhere", async () => {
    const { requests } = bitbucket({
      [`POST /commit/${headSha}/statuses/build`]: {},
    });
    await provider.reportStatus({
      ...reviewed,
      name: "ReviewDuck",
      state: "pending",
      description: "2 units are not signed off",
    });
    expect(requests[0]?.body).toEqual({
      key: "ReviewDuck",
      name: "ReviewDuck",
      state: "INPROGRESS",
      description: "2 units are not signed off",
      url: "https://bitbucket.org/%7Bworkspace-1%7D/%7Brepository-1%7D/pull-requests/7",
    });
  });
});

describe("comments", () => {
  const marker = "reviewduck-comment:11111111-1111-4111-8111-111111111111";
  const ada = { type: "user", display_name: "Ada" };
  const created_on = "2026-12-01T10:00:00+00:00";

  it("hides its identifiers from readers and finds them again", async () => {
    const { requests } = bitbucket({
      "POST /pullrequests/7/comments": { id: 41 },
      "GET /pullrequests/7/comments?pagelen=100": {
        values: [
          {
            id: 41,
            content: { raw: `Check this.\n\n[//]: # (${marker})` },
            user: ada,
            created_on,
            inline: { path: "src/a.ts", from: null, to: 9 },
          },
        ],
      },
    });
    const body = `Check this.\n\n<!-- ${marker} -->`;
    expect(
      await provider.publishInlineComment({
        ...reviewed,
        path: "src/a.ts",
        line: 5,
        endLine: 9,
        side: "right",
        body,
      }),
    ).toEqual({ externalId: "41" });
    expect(requests[0]?.body).toEqual({
      content: { raw: `Check this.\n\n[//]: # (${marker})` },
      inline: { path: "src/a.ts", to: 9, start_to: 5 },
    });
    const [thread] = await provider.listInlineCommentThreads(repository, 7);
    expect(thread?.comments[0]?.body).toBe(body);
  });

  it("groups replies under the comment a conversation started with", async () => {
    bitbucket({
      "GET /pullrequests/7/comments?pagelen=100": {
        values: [
          {
            id: 1,
            deleted: true,
            content: { raw: "" },
            user: ada,
            created_on,
            inline: { path: "src/a.ts", from: 3, to: null },
            resolution: { type: "comment_resolution" },
          },
          {
            id: 2,
            content: { raw: "Done." },
            user: { type: "app_user", display_name: "Fixer" },
            created_on,
            parent: { id: 1 },
          },
          {
            id: 3,
            content: { raw: "Thanks." },
            user: null,
            created_on,
            parent: { id: 2 },
          },
          { id: 4, content: { raw: "Nice work." }, user: ada, created_on },
          {
            id: 5,
            pending: true,
            content: { raw: "A draft." },
            user: ada,
            created_on,
          },
        ],
      },
    });
    expect(
      await provider.listInlineCommentThreads(repository, 7),
    ).toMatchObject([
      {
        externalId: "1",
        path: "src/a.ts",
        line: 3,
        side: "left",
        status: "resolved",
        comments: [
          { externalId: "2", author: "Fixer", authorIsBot: true },
          { externalId: "3", author: "Former user" },
        ],
      },
    ]);
    expect(await provider.listPullRequestComments(repository, 7)).toMatchObject(
      [{ externalId: "4", body: "Nice work.", kind: "comment" }],
    );
  });

  it("accepts a conversation or comment that is already as asked", async () => {
    const { requests } = bitbucket({
      "POST /pullrequests/7/comments/1/resolve": new Response(null, {
        status: 409,
      }),
    });
    const thread = { ...reviewed, threadExternalId: "1" };
    await provider.setInlineThreadResolution({ ...thread, resolved: true });
    await provider.setInlineThreadResolution({ ...thread, resolved: false });
    await provider.deleteInlineComment({ ...thread, commentExternalId: "2" });
    expect(requests.map(({ route }) => route)).toEqual([
      "POST /pullrequests/7/comments/1/resolve",
      "DELETE /pullrequests/7/comments/1/resolve",
      "DELETE /pullrequests/7/comments/2",
    ]);
  });

  it("replies to the conversation and rewrites a comment", async () => {
    const { requests } = bitbucket({
      "POST /pullrequests/7/comments": { id: 6 },
      "PUT /pullrequests/7/comments/6": {},
    });
    await provider.replyToInlineThread({
      ...reviewed,
      threadExternalId: "1",
      body: "Fixed.",
    });
    await provider.editInlineComment({
      ...reviewed,
      commentExternalId: "6",
      body: "Fixed now.",
    });
    expect(requests.map(({ body }) => body)).toEqual([
      { content: { raw: "Fixed." }, parent: { id: 1 } },
      { content: { raw: "Fixed now." } },
    ]);
  });

  it("reports what Bitbucket refused", async () => {
    bitbucket({});
    await expect(
      provider.createPullRequestComment({ ...reviewed, body: "Hello" }),
    ).rejects.toBeInstanceOf(ProviderError);
  });
});

/** Builds a pull request whose code is in another repository. */
function fromFork() {
  return pull({
    id: 9,
    source: {
      repository: { uuid: "{fork}" },
      branch: { name: "main" },
      commit: { hash: "f6f6f6f6f6f6" },
    },
  });
}
