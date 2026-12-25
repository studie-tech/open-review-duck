export type PullRequestLink = {
  provider: "github" | "gitlab" | "azure_devops" | "bitbucket";
  repositoryUrl: string;
  number: number;
};

/** Parses a provider PR URL without making a request to the supplied host. */
export function parsePullRequestLink(value: string): PullRequestLink | null {
  try {
    const url = new URL(value);
    if (
      !["https:", "http:"].includes(url.protocol) ||
      url.username ||
      url.password
    )
      return null;
    const match = url.pathname.match(
      /^(.*)\/(pull|-\/merge_requests|pullrequest|pull-requests)\/([1-9]\d*)(?:\/.*)?$/,
    );
    if (!match?.[1]) return null;
    // Bitbucket Data Center has the same word in its links and another API.
    if (match[2] === "pull-requests" && url.hostname !== "bitbucket.org")
      return null;
    const number = Number(match[3]);
    if (!Number.isSafeInteger(number) || number > 2_147_483_647) return null;
    const provider =
      match[2] === "pull"
        ? "github"
        : match[2] === "-/merge_requests"
          ? "gitlab"
          : match[2] === "pull-requests"
            ? "bitbucket"
            : "azure_devops";
    url.pathname = match[1];
    url.search = "";
    url.hash = "";
    return { provider, repositoryUrl: url.toString(), number };
  } catch {
    return null;
  }
}

/** Compares repository identities while retaining the provider host and path. */
export function matchesPullRequestRepository(
  link: PullRequestLink,
  repository: { provider: string; webUrl: string },
) {
  if (repository.provider !== link.provider) return false;
  try {
    const saved = new URL(repository.webUrl);
    const requested = new URL(link.repositoryUrl);
    /** Normalizes repository paths according to provider case conventions. */
    const normalizePath = (path: string) => {
      const trimmed = path.replace(/\/+$/, "");
      return link.provider === "gitlab" ? trimmed : trimmed.toLowerCase();
    };
    return (
      saved.origin === requested.origin &&
      normalizePath(saved.pathname) === normalizePath(requested.pathname)
    );
  } catch {
    return false;
  }
}

const UNSUPPORTED_HOSTS: readonly [RegExp, string][] = [
  [/^(?!bitbucket\.org$)bitbucket\./, "Bitbucket Data Center"],
  [/(^|\.)gitea\.(com|io)$|^gitea\./, "Gitea"],
  [/(^|\.)codeberg\.org$/, "Codeberg"],
  [/(^|\.)sourcehut\.org$|(^|\.)sr\.ht$/, "SourceHut"],
];

/** Names a known code host ReviewDuck cannot import from, if the link is one. */
export function unsupportedPullRequestHost(value: string) {
  try {
    const host = new URL(value).hostname.toLowerCase();
    return UNSUPPORTED_HOSTS.find(([pattern]) => pattern.test(host))?.[1];
  } catch {
    return undefined;
  }
}

/** The in-app path that imports a provider pull request link. */
export function pullRequestImportPath(value: string) {
  return `/review/import?url=${encodeURIComponent(value)}`;
}

/** Accepts only an in-app import path, so a return link cannot leave the app. */
export function safeImportReturnPath(value: string | null | undefined) {
  if (!value?.startsWith("/review/import?")) return undefined;
  try {
    const url = new URL(value, "https://reviewduck.invalid");
    return url.origin === "https://reviewduck.invalid" &&
      url.pathname === "/review/import"
      ? `${url.pathname}${url.search}`
      : undefined;
  } catch {
    return undefined;
  }
}
