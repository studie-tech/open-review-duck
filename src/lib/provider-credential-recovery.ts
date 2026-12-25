import { hasHostedAuthorization } from "~/lib/hosted-provider-authorization";

const tokenCredentialKinds = new Set(["pat", "local_pat"]);
const managedCredentialKinds = new Set(["github_app", "oauth"]);

/** Returns whether a connection can be repaired by storing a replacement PAT. */
export function supportsTokenReplacement(
  localMode: boolean,
  credentialKind: string,
) {
  return localMode || tokenCredentialKinds.has(credentialKind);
}

/**
 * Returns whether a connection can be repaired through hosted authorization.
 *
 * A provider without it is reached with a token and nothing else, so its
 * connections can only be repaired by replacing that token.
 */
export function supportsManagedReauthorization(
  localMode: boolean,
  credentialKind: string,
  provider: string,
) {
  return (
    !localMode &&
    managedCredentialKinds.has(credentialKind) &&
    hasHostedAuthorization(provider)
  );
}
