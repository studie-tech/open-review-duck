import { z } from "zod";
import {
  aiProviderCanVerifyModelFromList,
  aiProviderCredentialCheckPath,
} from "~/lib/ai-provider-presets";
import { providerTestFailureMessage } from "~/server/ai/provider-test-errors";

const providerModelsSchema = z.object({
  data: z.array(z.object({ id: z.string().min(1) })),
});

const PROVIDER_CHECK_TIMEOUT_MS = 10_000;

/**
 * How much the connection test proved about the credentials:
 * - `verified`: an endpoint that rejects invalid credentials accepted them.
 * - `unchecked`: the endpoints the test can call without spending inference
 *   tokens also answer anonymous requests, so the credentials are only
 *   exercised by the first model request.
 * - `none`: no API key or custom headers were sent.
 */
export type ProviderCredentialCheck = "verified" | "unchecked" | "none";

export type ProviderCheckResult =
  | { ok: false; error: string }
  | {
      ok: true;
      model: string;
      modelVerified: boolean;
      credentials: ProviderCredentialCheck;
      latencyMs: number;
    };

type ProviderFetch = (url: string, init: RequestInit) => Promise<Response>;

/** Explains a failed provider response in terms of what the user can change. */
export function describeProviderHttpError(
  status: number,
  resource: "models" | "credentials",
) {
  if (status === 401 || status === 403) {
    return `The provider rejected the credentials (HTTP ${status}). Check the API key and any custom headers.`;
  }
  if (status === 404) {
    return resource === "models"
      ? "This base URL has no model list (HTTP 404). Use the provider's OpenAI-compatible API root, which usually ends in /v1."
      : "This base URL has no key-status endpoint (HTTP 404). Use the provider's documented API root.";
  }
  if (status === 429) {
    return "The provider is rate limiting requests (HTTP 429). Try again in a moment.";
  }
  return `The provider returned HTTP ${status}.`;
}

/**
 * Checks that an OpenAI-compatible endpoint is reachable, accepts the
 * credentials, and lists the selected model, without spending inference
 * tokens. A model list that also answers anonymous requests proves nothing
 * about the key, so the result says when the credentials remain unchecked.
 */
export async function checkProviderConnection(
  input: {
    provider: string;
    model: string;
    baseUrl: string;
    apiKey?: string;
    headers: Record<string, string>;
  },
  fetchRemote: ProviderFetch,
): Promise<ProviderCheckResult> {
  const root = input.baseUrl.endsWith("/")
    ? input.baseUrl
    : `${input.baseUrl}/`;
  const hasCredentials =
    Boolean(input.apiKey) || Object.keys(input.headers).length > 0;
  const credentialHeaders = input.apiKey
    ? { ...input.headers, authorization: `Bearer ${input.apiKey}` }
    : input.headers;
  /** Issues one bounded GET relative to the provider's API root. */
  const get = (path: string, headers: Record<string, string>) =>
    fetchRemote(new URL(path, root).toString(), {
      headers,
      signal: AbortSignal.timeout(PROVIDER_CHECK_TIMEOUT_MS),
    });

  const startedAt = performance.now();
  const credentialCheckPath = aiProviderCredentialCheckPath(input.provider);
  try {
    return await checkWith({
      ...input,
      credentialCheckPath: hasCredentials ? credentialCheckPath : undefined,
      credentialHeaders,
      hasCredentials,
      get,
      startedAt,
    });
  } catch (cause) {
    return {
      ok: false,
      error: providerTestFailureMessage(cause, input.baseUrl),
    };
  }
}

/** Runs the credential, model-list, and anonymous probes in order. */
async function checkWith({
  provider,
  model,
  credentialCheckPath,
  credentialHeaders,
  hasCredentials,
  get,
  startedAt,
}: {
  provider: string;
  model: string;
  credentialCheckPath: string | undefined;
  credentialHeaders: Record<string, string>;
  hasCredentials: boolean;
  get: (path: string, headers: Record<string, string>) => Promise<Response>;
  startedAt: number;
}): Promise<ProviderCheckResult> {
  if (credentialCheckPath) {
    const response = await get(credentialCheckPath, credentialHeaders);
    await response.body?.cancel();
    if (!response.ok) {
      return {
        ok: false,
        error: describeProviderHttpError(response.status, "credentials"),
      };
    }
  }

  const response = await get("models", credentialHeaders);
  if (!response.ok) {
    await response.body?.cancel();
    return {
      ok: false,
      error: describeProviderHttpError(response.status, "models"),
    };
  }
  const models = providerModelsSchema.safeParse(
    await response.json().catch(() => null),
  );
  if (!models.success) {
    return {
      ok: false,
      error:
        "The provider's model list is not in the OpenAI-compatible format. Check the base URL.",
    };
  }
  const latencyMs = Math.max(1, Math.round(performance.now() - startedAt));
  const modelVerified = aiProviderCanVerifyModelFromList(provider);
  if (modelVerified && !models.data.data.some(({ id }) => id === model)) {
    return {
      ok: false,
      error: `The provider does not list the model ${model}. Model IDs are case-sensitive.`,
    };
  }

  let credentials: ProviderCredentialCheck = "none";
  if (hasCredentials) {
    credentials = credentialCheckPath
      ? "verified"
      : await anonymousModelListCheck(get);
  }
  return { ok: true, model, modelVerified, credentials, latencyMs };
}

/**
 * Repeats the model-list request without credentials. Only an explicit
 * authentication refusal shows that the earlier success depended on the key.
 */
async function anonymousModelListCheck(
  get: (path: string, headers: Record<string, string>) => Promise<Response>,
): Promise<ProviderCredentialCheck> {
  try {
    const response = await get("models", {});
    await response.body?.cancel();
    return response.status === 401 || response.status === 403
      ? "verified"
      : "unchecked";
  } catch {
    return "unchecked";
  }
}
