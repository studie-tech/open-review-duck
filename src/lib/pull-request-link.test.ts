import { describe, expect, it } from "vitest";
import {
  matchesPullRequestRepository,
  parsePullRequestLink,
  pullRequestImportPath,
  safeImportReturnPath,
  unsupportedPullRequestHost,
} from "./pull-request-link";

describe("pull request links", () => {
  it.each([
    [
      "https://github.com/team/repo/pull/42/files?x=1#diff",
      "github",
      "https://github.com/team/repo",
      42,
    ],
    [
      "https://gitlab.example.com/group/subgroup/repo/-/merge_requests/17",
      "gitlab",
      "https://gitlab.example.com/group/subgroup/repo",
      17,
    ],
    [
      "https://dev.azure.com/org/project/_git/repo/pullrequest/9",
      "azure_devops",
      "https://dev.azure.com/org/project/_git/repo",
      9,
    ],
  ])("parses %s", (url, provider, repositoryUrl, number) => {
    expect(parsePullRequestLink(url)).toEqual({
      provider,
      repositoryUrl,
      number,
    });
  });
  it.each([
    "",
    "not a url",
    "javascript:alert(1)",
    "https://user:password@github.com/team/repo/pull/1",
    "https://github.com/team/repo",
    "https://github.com/team/repo/pull/0",
    "https://github.com/team/repo/pull/-1",
    "https://github.com/team/repo/pull/1.5",
    "https://github.com/team/repo/pull/2147483648",
    "https://github.com/team/repo/pull/9007199254740993",
  ])("rejects %s", (url) => {
    expect(parsePullRequestLink(url)).toBeNull();
  });
  it("requires the same host, repository path, and provider", () => {
    const link = parsePullRequestLink("https://github.com/Team/Repo/pull/1");
    expect(link).not.toBeNull();
    if (!link) return;
    expect(
      matchesPullRequestRepository(link, {
        provider: "github",
        webUrl: "https://github.com/team/repo/",
      }),
    ).toBe(true);
    for (const webUrl of [
      "https://evil.example/team/repo",
      "https://github.com/other/repo",
      "https://github.com/team/repo-extra",
      "http://github.com/team/repo",
    ]) {
      expect(
        matchesPullRequestRepository(link, { provider: "github", webUrl }),
      ).toBe(false);
    }
    expect(
      matchesPullRequestRepository(link, {
        provider: "gitlab",
        webUrl: link.repositoryUrl,
      }),
    ).toBe(false);
  });
  it("preserves GitLab project path case", () => {
    const link = parsePullRequestLink(
      "https://gitlab.example/Team/Repo/-/merge_requests/1",
    );
    if (!link) throw new Error("Missing test link");
    expect(
      matchesPullRequestRepository(link, {
        provider: "gitlab",
        webUrl: "https://gitlab.example/team/repo",
      }),
    ).toBe(false);
  });
});

describe("Bitbucket links", () => {
  it("reads a pull request of Bitbucket Cloud and no other host", () => {
    expect(
      parsePullRequestLink("https://bitbucket.org/acme/shop/pull-requests/3"),
    ).toMatchObject({ provider: "bitbucket", number: 3 });
    expect(
      parsePullRequestLink(
        "https://bitbucket.example.com/projects/FOO/repos/bar/pull-requests/3",
      ),
    ).toBeNull();
  });
});

describe("import link helpers", () => {
  it("names unsupported code hosts", () => {
    expect(
      unsupportedPullRequestHost(
        "https://bitbucket.example.com/projects/FOO/repos/bar/pull-requests/3",
      ),
    ).toBe("Bitbucket Data Center");
    expect(
      unsupportedPullRequestHost("https://bitbucket.org/foo/bar"),
    ).toBeUndefined();
    expect(
      unsupportedPullRequestHost("https://codeberg.org/foo/bar/pulls/3"),
    ).toBe("Codeberg");
    expect(
      unsupportedPullRequestHost("https://github.com/foo/bar/pull/3"),
    ).toBeUndefined();
    expect(unsupportedPullRequestHost("not a url")).toBeUndefined();
  });

  it("builds and accepts only in-app import return paths", () => {
    const path = pullRequestImportPath("https://github.com/a/b/pull/1?x=1&y=2");
    expect(path).toBe(
      "/review/import?url=https%3A%2F%2Fgithub.com%2Fa%2Fb%2Fpull%2F1%3Fx%3D1%26y%3D2",
    );
    expect(safeImportReturnPath(path)).toBe(path);
    for (const unsafe of [
      "https://evil.example/review/import?url=x",
      "//evil.example/review/import?url=x",
      "/review/import/../../settings?x",
      "/settings/providers",
      null,
    ]) {
      expect(safeImportReturnPath(unsafe)).toBeUndefined();
    }
  });
});
