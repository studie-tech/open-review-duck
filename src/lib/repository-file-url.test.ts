import { describe, expect, it } from "vitest";
import { repositoryFileUrl } from "./repository-file-url";

const file = { commitSha: "abc", line: 7, path: "src/a b.ts" };

describe("links to a line of a repository file", () => {
  it("follows each provider's address for files", () => {
    expect(
      repositoryFileUrl({
        ...file,
        provider: "github",
        repositoryUrl: "https://github.com/acme/shop",
      }),
    ).toBe("https://github.com/acme/shop/blob/abc/src/a%20b.ts#L7");
    expect(
      repositoryFileUrl({
        ...file,
        provider: "gitlab",
        repositoryUrl: "https://gitlab.com/acme/shop/",
      }),
    ).toBe("https://gitlab.com/acme/shop/-/blob/abc/src/a%20b.ts#L7");
    expect(
      repositoryFileUrl({
        ...file,
        provider: "azure_devops",
        repositoryUrl: "https://dev.azure.com/acme/shop/_git/shop",
      }),
    ).toContain("_git/shop?path=%2Fsrc%2Fa+b.ts&version=GCabc&line=7");
    expect(
      repositoryFileUrl({
        ...file,
        provider: "bitbucket",
        repositoryUrl: "https://bitbucket.org/acme/shop",
      }),
    ).toBe("https://bitbucket.org/acme/shop/src/abc/src/a%20b.ts#lines-7");
  });
});
