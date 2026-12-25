/**
 * Links to one line of a repository file at an exact revision, on the page its
 * provider shows files on.
 */
export function repositoryFileUrl(input: {
  commitSha: string;
  line: number;
  path: string;
  provider: "azure_devops" | "bitbucket" | "github" | "gitlab";
  repositoryUrl: string;
}) {
  const repositoryUrl = input.repositoryUrl.replace(/\/+$/, "");
  const revision = encodeURIComponent(input.commitSha);
  if (input.provider === "azure_devops") {
    const query = new URLSearchParams({
      path: `/${input.path}`,
      version: `GC${input.commitSha}`,
      line: String(input.line),
      lineEnd: String(input.line + 1),
      lineStartColumn: "1",
      lineEndColumn: "1",
    });
    return `${repositoryUrl}?${query}`;
  }
  const path = input.path.split("/").map(encodeURIComponent).join("/");
  if (input.provider === "bitbucket") {
    return `${repositoryUrl}/src/${revision}/${path}#lines-${input.line}`;
  }
  const files = input.provider === "gitlab" ? "-/blob" : "blob";
  return `${repositoryUrl}/${files}/${revision}/${path}#L${input.line}`;
}
