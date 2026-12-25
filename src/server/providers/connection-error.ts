import { providerLabel } from "~/lib/provider-labels";
import { isLocalDeployment } from "~/server/deployment";
import { RemoteUrlError } from "~/server/security/remote-url";
import { classifyProviderFailure } from "./status-class";
import { ProviderError, type ProviderName } from "./types";

const permissionHelp: Record<ProviderName, string> = {
  github:
    "Confirm Contents: Read and write, Pull requests: Read and write, and Commit statuses: Read-only, and approve the token for the organization if required.",
  gitlab:
    "Confirm the token has the api scope and Developer access or higher so its identity can approve merge requests.",
  azure_devops:
    "Confirm the token has Code: Read & write so it can manage code-review votes.",
  bitbucket:
    "Confirm the API token has the read scopes for user, workspace, repository and pullrequest, and write:pullrequest:bitbucket.",
};

/** Explains why the URL guard refused a provider URL before any request. */
function remoteUrlErrorMessage(label: string, cause: RemoteUrlError) {
  const host = cause.hostname ?? "The provider host";
  switch (cause.problem) {
    case "unresolved":
      return `${host} could not be found. Check the host name in the ${label} URL.`;
    case "private":
      return isLocalDeployment()
        ? `${host} is on a private network, and private provider hosts are disabled on this server. Set ALLOW_PRIVATE_PROVIDER_HOSTS=true to connect a self-hosted ${label}.`
        : `${host} is on a private network. ReviewDuck can only reach ${label} hosts on the public internet.`;
    case "metadata":
      return "Cloud metadata and link-local addresses cannot be used as a provider URL.";
    case "insecure":
      return `The ${label} URL must use https://.`;
    case "scheme":
      return `The ${label} URL must start with https:// (or http:// on your network).`;
    case "credentials":
      return `Remove the user name and password from the ${label} URL. The token is the only credential ReviewDuck needs.`;
    case "query":
      return `Remove the query string or # fragment from the ${label} URL.`;
    case "invalid":
      return `Enter the full ${label} URL, including https://.`;
  }
}

/** Where a provider request was aimed, when it concerned one repository. */
type ProviderErrorContext = {
  repository?: { owner: string; name: string };
};

/** Explains a repository the provider no longer returns. */
function missingRepositoryMessage(
  provider: ProviderName,
  label: string,
  repository: { owner: string; name: string },
) {
  const fullName = `${repository.owner}/${repository.name}`;
  const access =
    provider === "github"
      ? "removed from the GitHub App installation's selected repositories, or the token can no longer see it"
      : "or the token can no longer see it";
  return `${label} could not find ${fullName}. It may have been renamed, transferred or deleted, ${access}.`;
}

/** Normalizes provider connection failures into actionable copy. */
export function providerConnectionErrorMessage(
  provider: ProviderName,
  cause: unknown,
  context: ProviderErrorContext = {},
) {
  const label = providerLabel(provider);
  if (cause instanceof RemoteUrlError) {
    return remoteUrlErrorMessage(label, cause);
  }
  const kind = classifyProviderFailure(cause);

  if (kind === "unauthorized") {
    return `${label} rejected this token. Create a new token, copy the complete value, and try again.`;
  }
  if (kind === "rate_limit") {
    return `${label}'s API rate limit is exhausted. Wait for ${label} to reset it before retrying; repeated retries will not help.`;
  }
  if (kind === "sso") {
    return `${label} requires organization SSO authorization for this token. Authorize it with the organization and try again.`;
  }
  if (kind === "forbidden") {
    return `${label} accepted the token but blocked access. ${permissionHelp[provider]}`;
  }
  if (kind === "not_found") {
    if (context.repository) {
      return missingRepositoryMessage(provider, label, context.repository);
    }
    return provider === "github"
      ? "GitHub could not find this API endpoint. Check the Enterprise API URL, or leave it empty for github.com."
      : `${label} could not find this API endpoint. Check the provider URL and try again.`;
  }
  if (kind === "timeout") {
    return `${label} did not respond in time. Check the provider URL and try again.`;
  }
  if (kind === "unexpected") {
    const status = cause instanceof ProviderError ? cause.status : undefined;
    return `${label} returned an unexpected response${status ? ` (${status})` : ""}. Check the token and provider URL, then try again.`;
  }

  if (cause instanceof Error) {
    const message = cause.message.toLowerCase();
    if (
      message.includes("require a personal access token") ||
      message.includes("local provider credential") ||
      message.includes("local credential")
    ) {
      return `${label} cannot use the saved token in this deployment. Replace the token to store a compatible credential here.`;
    }
    if (message.includes("provider authorization is")) {
      return `${label} authorization is no longer active. Reconnect the account before retrying.`;
    }
    if (
      message.includes("decrypt") ||
      message.includes("encrypted token") ||
      message.includes("credential is missing")
    ) {
      return `${label}'s saved token is unavailable or could not be decrypted. Replace the token to restore access.`;
    }
  }

  return `ReviewDuck could not reach ${label}. Check your network and provider URL, then try again.`;
}
