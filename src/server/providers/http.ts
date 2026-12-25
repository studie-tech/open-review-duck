import { safeRemoteFetch } from "~/server/security/remote-url";
import {
  ProviderError,
  type ProviderName,
  type ProviderRequestPolicy,
} from "./types";

const PROVIDER_REQUEST_TIMEOUT_MS = 20_000;
const PROVIDER_JSON_MAXIMUM_BYTES = 10_000_000;
const PROVIDER_TEXT_MAXIMUM_BYTES = 2_000_000;
/**
 * One short try for a credential check a person is waiting on: an unreachable
 * host should answer within seconds, not after three full request timeouts.
 */
export const interactiveVerificationPolicy = {
  attempts: 1,
  timeoutMilliseconds: 10_000,
} as const satisfies ProviderRequestPolicy;
const PROVIDER_USER_AGENT =
  "ReviewDuck.ai (+https://github.com/studie-tech/open-review-duck)";

/** Performs a DNS-pinned provider request with a bounded lifetime. */
async function requestProvider(
  url: string,
  init: RequestInit,
  policy: ProviderRequestPolicy = {},
) {
  const headers = new Headers(init.headers);
  if (!headers.has("User-Agent")) {
    headers.set("User-Agent", PROVIDER_USER_AGENT);
  }
  const method = (init.method ?? "GET").toUpperCase();
  const retryableMethod = method === "GET" || method === "HEAD";
  const attempts = Math.max(1, policy.attempts ?? 3);
  const lastAttempt = attempts - 1;
  for (let attempt = 0; attempt < attempts; attempt++) {
    init.signal?.throwIfAborted();
    const timeout = AbortSignal.timeout(
      policy.timeoutMilliseconds ?? PROVIDER_REQUEST_TIMEOUT_MS,
    );
    const signal = init.signal
      ? AbortSignal.any([init.signal, timeout])
      : timeout;
    try {
      const response = await safeRemoteFetch(
        url,
        { ...init, headers, redirect: "manual", signal },
        process.env.ALLOW_PRIVATE_PROVIDER_HOSTS === "true",
      );
      if (
        !retryableMethod ||
        attempt === lastAttempt ||
        ![408, 425, 429, 500, 502, 503, 504].includes(response.status)
      ) {
        return response;
      }
      const retryAfter = Number(response.headers.get("retry-after"));
      await response.body?.cancel();
      await retryDelay(
        Number.isFinite(retryAfter)
          ? Math.min(5_000, retryAfter * 1_000)
          : 100 * 2 ** attempt,
        init.signal,
      );
    } catch (cause) {
      if (!retryableMethod || attempt === lastAttempt || init.signal?.aborted)
        throw cause;
      await retryDelay(100 * 2 ** attempt, init.signal);
    }
  }
  throw new Error("Provider retry loop ended unexpectedly");
}

/** Waits for one bounded exponential provider retry interval. */
function retryDelay(milliseconds: number, signal?: AbortSignal | null) {
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
      return;
    }
    /** Cancels the pending delay without leaving an abort listener behind. */
    const abort = () => {
      clearTimeout(timeout);
      reject(signal?.reason ?? new DOMException("Aborted", "AbortError"));
    };
    const timeout = setTimeout(() => {
      signal?.removeEventListener("abort", abort);
      resolve();
    }, milliseconds);
    signal?.addEventListener("abort", abort, { once: true });
  });
}

export interface ProviderResponse<T> {
  data: T;
  headers: Headers;
}

/**
 * Names a refused inline comment whose line no hunk of the diff shows.
 *
 * GitHub answers such a comment with a bare 422, which on its own reads as a
 * broken connection, and retrying it can never succeed.
 */
export const LINE_OUTSIDE_DIFF_FAILURE =
  "line is outside the pull request diff";

/**
 * Names a refused branch update whose expected head is no longer the branch tip.
 *
 * GitHub answers it with a bare 422 that would otherwise read like any other
 * validation failure, though a refresh is all the reviewer needs.
 */
export const BRANCH_HEAD_MOVED_FAILURE = "pull request head moved";

/** Names GitLab's refusal to report a status in the state it already has. */
export const STATUS_UNCHANGED_FAILURE = "status already has this state";

/** Classifies a provider failure without exposing its raw response body. */
async function providerFailureMessage(
  provider: ProviderName,
  response: Response,
) {
  const status = `${response.status} ${response.statusText}`.trim();
  const content = (await boundedResponseText(response, 16_000)) ?? "";
  const normalized = content.toLowerCase();
  if (response.status === 403 || response.status === 429) {
    if (
      response.headers.has("retry-after") ||
      normalized.includes("secondary rate limit") ||
      normalized.includes("abuse detection")
    ) {
      return `${status}: secondary rate limit exceeded`;
    }
    if (
      response.headers.get("x-ratelimit-remaining") === "0" ||
      normalized.includes("rate limit")
    ) {
      return `${status}: rate limit exceeded`;
    }
  }
  if (
    provider === "github" &&
    response.status === 403 &&
    (response.headers.has("x-github-sso") ||
      normalized.includes("single sign-on") ||
      normalized.includes("saml"))
  ) {
    return `${status}: organization single sign-on authorization required`;
  }
  if (
    provider === "github" &&
    response.status === 422 &&
    (normalized.includes("must be part of the diff") ||
      normalized.includes("line could not be resolved"))
  ) {
    return `${status}: ${LINE_OUTSIDE_DIFF_FAILURE}`;
  }
  if (
    provider === "github" &&
    response.status === 422 &&
    normalized.includes("expected head sha")
  ) {
    return `${status}: ${BRANCH_HEAD_MOVED_FAILURE}`;
  }
  if (
    provider === "gitlab" &&
    response.status === 400 &&
    normalized.includes("cannot transition status")
  ) {
    return `${status}: ${STATUS_UNCHANGED_FAILURE}`;
  }
  return status;
}

/** Reads a response body without buffering more than the configured limit. */
async function boundedResponseText(
  response: Response,
  maximumBytes: number,
): Promise<string | undefined> {
  const declaredLength = Number(response.headers.get("content-length") ?? 0);
  if (declaredLength > maximumBytes) {
    await response.body?.cancel();
    return undefined;
  }
  if (!response.body) return "";
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let bytesRead = 0;
  let content = "";
  while (true) {
    const chunk = await reader.read();
    if (chunk.done) break;
    bytesRead += chunk.value.byteLength;
    if (bytesRead > maximumBytes) {
      await reader.cancel();
      return undefined;
    }
    content += decoder.decode(chunk.value, { stream: true });
  }
  return content + decoder.decode();
}

/** Performs a provider request and returns the validated response. */
export async function providerResponse<T>(
  provider: ProviderName,
  url: string,
  init: RequestInit,
  policy?: ProviderRequestPolicy,
): Promise<ProviderResponse<T>> {
  const response = await requestProvider(url, init, policy);
  if (response.status >= 300 && response.status < 400) {
    await response.body?.cancel();
    throw new ProviderError(
      provider,
      "Provider redirects are disabled to prevent requests to unvalidated hosts",
      response.status,
    );
  }
  if (!response.ok) {
    throw new ProviderError(
      provider,
      await providerFailureMessage(provider, response),
      response.status,
    );
  }
  const content = await boundedResponseText(
    response,
    PROVIDER_JSON_MAXIMUM_BYTES,
  );
  if (content === undefined) {
    throw new ProviderError(
      provider,
      "Provider response exceeded the safe size limit",
      response.status,
    );
  }
  let data: T;
  try {
    data = JSON.parse(content) as T;
  } catch (cause) {
    throw new ProviderError(
      provider,
      "Provider returned an invalid JSON response",
      response.status,
      { cause },
    );
  }
  return {
    data,
    headers: response.headers,
  };
}

/** Performs a provider request and parses its JSON body. */
export async function providerFetch<T>(
  provider: ProviderName,
  url: string,
  init: RequestInit,
  policy?: ProviderRequestPolicy,
): Promise<T> {
  return (await providerResponse<T>(provider, url, init, policy)).data;
}

/** Performs a provider request whose successful response has no useful body. */
export async function providerVoid(
  provider: ProviderName,
  url: string,
  init: RequestInit,
  acceptedStatuses: readonly number[] = [],
): Promise<void> {
  const response = await requestProvider(url, init);
  if (response.status >= 300 && response.status < 400) {
    await response.body?.cancel();
    throw new ProviderError(
      provider,
      "Provider redirects are disabled to prevent requests to unvalidated hosts",
      response.status,
    );
  }
  if (!response.ok && !acceptedStatuses.includes(response.status)) {
    throw new ProviderError(
      provider,
      await providerFailureMessage(provider, response),
      response.status,
    );
  }
  await response.body?.cancel();
}

/**
 * Fetches optional JSON, treating a missing resource as absent and reporting
 * whether the credential lacked permission to read it.
 */
export async function permissionAwareProviderFetch<T>(
  provider: ProviderName,
  url: string,
  init: RequestInit,
): Promise<{ data: T | undefined; forbidden: boolean }> {
  try {
    return {
      data: await providerFetch<T>(provider, url, init),
      forbidden: false,
    };
  } catch (cause) {
    if (cause instanceof ProviderError && cause.status === 404) {
      return { data: undefined, forbidden: false };
    }
    if (cause instanceof ProviderError && cause.status === 403) {
      if (/rate limit|single sign-on/i.test(cause.message)) throw cause;
      return { data: undefined, forbidden: true };
    }
    throw cause;
  }
}

/** Fetches JSON and treats missing or forbidden resources as absent. */
export async function optionalProviderFetch<T>(
  provider: ProviderName,
  url: string,
  init: RequestInit,
): Promise<T | undefined> {
  return (await permissionAwareProviderFetch<T>(provider, url, init)).data;
}

/** Performs a provider request and returns its text body within the size limit. */
export async function providerText(
  provider: ProviderName,
  url: string,
  init: RequestInit,
  maximumBytes = PROVIDER_TEXT_MAXIMUM_BYTES,
): Promise<string | undefined> {
  const response = await requestProvider(url, init);
  if (response.status >= 300 && response.status < 400) {
    await response.body?.cancel();
    throw new ProviderError(
      provider,
      "Provider redirects are disabled to prevent requests to unvalidated hosts",
      response.status,
    );
  }
  if (!response.ok) {
    throw new ProviderError(
      provider,
      await providerFailureMessage(provider, response),
      response.status,
    );
  }
  return boundedResponseText(response, maximumBytes);
}

/** Reads a binary body without buffering more than the configured limit. */
async function boundedResponseBytes(
  response: Response,
  maximumBytes: number,
): Promise<Uint8Array | undefined> {
  const declaredLength = Number(response.headers.get("content-length") ?? 0);
  if (declaredLength > maximumBytes) {
    await response.body?.cancel();
    return undefined;
  }
  if (!response.body) return new Uint8Array();
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let bytesRead = 0;
  while (true) {
    const chunk = await reader.read();
    if (chunk.done) break;
    bytesRead += chunk.value.byteLength;
    if (bytesRead > maximumBytes) {
      await reader.cancel();
      return undefined;
    }
    chunks.push(chunk.value);
  }
  const bytes = new Uint8Array(bytesRead);
  let offset = 0;
  for (const part of chunks) {
    bytes.set(part, offset);
    offset += part.byteLength;
  }
  return bytes;
}

/** Performs a provider request and returns its bytes within the size limit. */
export async function providerBytes(
  provider: ProviderName,
  url: string,
  init: RequestInit,
  maximumBytes = PROVIDER_TEXT_MAXIMUM_BYTES,
): Promise<Uint8Array | undefined> {
  const response = await requestProvider(url, init);
  if (response.status >= 300 && response.status < 400) {
    await response.body?.cancel();
    throw new ProviderError(
      provider,
      "Provider redirects are disabled to prevent requests to unvalidated hosts",
      response.status,
    );
  }
  if (!response.ok) {
    throw new ProviderError(
      provider,
      await providerFailureMessage(provider, response),
      response.status,
    );
  }
  return boundedResponseBytes(response, maximumBytes);
}
