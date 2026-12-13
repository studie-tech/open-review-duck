import { ZodError } from "zod";

/** Remote-URL policy failures whose wording is already written for people. */
const SAFE_REMOTE_URL_MESSAGES = new Set([
  "Remote URLs cannot contain credentials",
  "Remote base URLs cannot contain a query or fragment",
  "Provider URLs must use HTTPS",
  "Provider URLs must use HTTP or HTTPS",
  "Private provider hosts are disabled",
  "Remote host did not resolve",
  "Cloud metadata and link-local hosts are disabled",
]);

const TLS_ERROR_CODES = new Set([
  "CERT_HAS_EXPIRED",
  "DEPTH_ZERO_SELF_SIGNED_CERT",
  "ERR_TLS_CERT_ALTNAME_INVALID",
  "SELF_SIGNED_CERT_IN_CHAIN",
  "UNABLE_TO_GET_ISSUER_CERT_LOCALLY",
  "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
]);

/** Yields an error and its nested causes, outermost first, within a bounded walk. */
function* causeChain(cause: unknown, maxDepth = 5) {
  let current = cause;
  for (let depth = 0; depth < maxDepth && current; depth += 1) {
    yield current;
    current =
      typeof current === "object" && "cause" in current
        ? current.cause
        : undefined;
  }
}

/** Reads a string property from an unknown error value. */
function stringProperty(value: unknown, key: "code" | "name") {
  if (typeof value !== "object" || value === null) return undefined;
  const property = (value as Record<string, unknown>)[key];
  return typeof property === "string" ? property : undefined;
}

/** Returns the host and port of a URL for use in a message, if it parses. */
function hostOf(baseUrl: string) {
  try {
    return new URL(baseUrl).host;
  } catch {
    return undefined;
  }
}

/**
 * Explains why an AI provider connection test failed in words a person can act
 * on, without passing through socket errors, parser output or internal details.
 */
export function providerTestFailureMessage(cause: unknown, baseUrl: string) {
  const host = hostOf(baseUrl);
  const at = host ? ` at ${host}` : "";
  for (const current of causeChain(cause)) {
    const code = stringProperty(current, "code");
    const name = stringProperty(current, "name");
    if (code === "ECONNREFUSED") {
      return `Nothing is listening${at}. Check that the model server is running and the base URL is correct.`;
    }
    if (code === "ENOTFOUND" || code === "EAI_AGAIN") {
      return host
        ? `The host ${host} could not be found. Check the base URL.`
        : "The provider host could not be found. Check the base URL.";
    }
    if (code === "ECONNRESET" || code === "EPIPE") {
      return `The connection to the provider${at} was interrupted. Try again.`;
    }
    if (
      code === "ETIMEDOUT" ||
      code === "ABORT_ERR" ||
      name === "AbortError" ||
      name === "TimeoutError"
    ) {
      return "The provider did not respond within 10 seconds.";
    }
    if (code && TLS_ERROR_CODES.has(code)) {
      return `The provider's TLS certificate${at} is not trusted.`;
    }
    if (code === "ERR_INVALID_URL") {
      return "Enter the full base URL, starting with http:// or https://.";
    }
    if (current instanceof SyntaxError || current instanceof ZodError) {
      return "The endpoint did not return an OpenAI-compatible model list. Check the base URL; it usually ends in /v1.";
    }
    if (
      current instanceof Error &&
      SAFE_REMOTE_URL_MESSAGES.has(current.message)
    ) {
      return current.message;
    }
  }
  console.error("AI provider connection test failed", cause);
  return "The provider could not be reached. Check the base URL and credentials, then try again.";
}
