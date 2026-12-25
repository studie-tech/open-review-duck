import { isHttpUrl } from "~/lib/http-url";

export type HostedAuthorizationProvider = "github" | "gitlab";

/** Tells whether a provider can be connected without a token of its own. */
export function hasHostedAuthorization(
  provider: string,
): provider is HostedAuthorizationProvider {
  return provider === "github" || provider === "gitlab";
}

export type HostedAuthorizationRequest = {
  purpose?: "workspace" | "user_identity";
  connectionId?: string;
};

const authorizationStartError = "Authorization could not be started";

/** Starts a hosted provider authorization flow and redirects to the provider. */
export async function startHostedProviderAuthorization(
  provider: HostedAuthorizationProvider,
  redirectPath: string,
  navigate: (authorizationUrl: string) => void = (authorizationUrl) =>
    window.location.assign(authorizationUrl),
  request?: HostedAuthorizationRequest,
) {
  const response = await fetch(`/api/integrations/${provider}/start`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      redirectPath,
      ...(request?.purpose ? { purpose: request.purpose } : {}),
      ...(request?.connectionId ? { connectionId: request.connectionId } : {}),
    }),
  });

  let payload: unknown;
  try {
    payload = await response.json();
  } catch {
    throw new Error(authorizationStartError);
  }

  const result =
    typeof payload === "object" && payload !== null
      ? (payload as { authorizationUrl?: unknown; error?: unknown })
      : undefined;
  if (!response.ok) {
    throw new Error(
      typeof result?.error === "string" && result.error.trim()
        ? result.error
        : authorizationStartError,
    );
  }
  if (
    typeof result?.authorizationUrl !== "string" ||
    !isHttpUrl(result.authorizationUrl)
  ) {
    throw new Error(authorizationStartError);
  }

  navigate(result.authorizationUrl);
}
