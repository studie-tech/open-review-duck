import {
  describeValidationIssues,
  parseSerializedValidationIssues,
} from "~/lib/validation-messages";

const GENERIC_ERROR_MESSAGE = "Something went wrong. Please try again.";
const NETWORK_ERROR_MESSAGE =
  "ReviewDuck could not be reached. Check your connection and try again.";
const UNEXPECTED_RESPONSE_MESSAGE =
  "ReviewDuck returned an unexpected response. Please try again.";

const CODE_MESSAGES: Record<string, string> = {
  BAD_REQUEST:
    "ReviewDuck could not process this request. Check the values and try again.",
  CONFLICT: "This changed in the meantime. Refresh and try again.",
  FORBIDDEN: "You do not have permission to do that.",
  NOT_FOUND: "This item no longer exists, or you do not have access to it.",
  PAYLOAD_TOO_LARGE: "This request is too large.",
  PRECONDITION_FAILED: "This action is not available right now.",
  TIMEOUT: "The request took too long. Please try again.",
  TOO_MANY_REQUESTS: "Too many requests. Wait a moment and try again.",
  UNAUTHORIZED: "Your session has ended. Sign in again to continue.",
};

const NETWORK_FAILURES = new Set([
  "failed to fetch",
  "fetch failed",
  "load failed",
  "network request failed",
  "networkerror when attempting to fetch resource.",
]);

/** Returns readable copy for a bare tRPC error code, if it is one. */
export function trpcCodeMessage(code: string) {
  return Object.hasOwn(CODE_MESSAGES, code) ? CODE_MESSAGES[code] : undefined;
}

/**
 * Turns any thrown value into a sentence fit for a toast or inline alert:
 * serialized validation issues, bare error codes, transport failures and
 * unparseable responses become readable copy, and other messages pass through.
 */
export function userFacingErrorMessage(
  error: unknown,
  fallback = GENERIC_ERROR_MESSAGE,
) {
  const message = (
    error instanceof Error
      ? error.message
      : typeof error === "string"
        ? error
        : ""
  ).trim();
  if (!message) return fallback;
  const issues = parseSerializedValidationIssues(message);
  if (issues) return describeValidationIssues(issues);
  if (NETWORK_FAILURES.has(message.toLowerCase())) return NETWORK_ERROR_MESSAGE;
  if (
    /is not valid JSON|^Unexpected token|^Unexpected end of JSON/.test(message)
  ) {
    return UNEXPECTED_RESPONSE_MESSAGE;
  }
  return trpcCodeMessage(message) ?? message;
}
