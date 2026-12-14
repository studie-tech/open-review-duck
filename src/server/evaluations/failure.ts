import {
  APICallError,
  InvalidResponseDataError,
  JSONParseError,
  LoadAPIKeyError,
  NoContentGeneratedError,
  NoSuchModelError,
  RetryError,
  TypeValidationError,
} from "ai";
import type { EvalFailure } from "~/lib/evaluations";

/** Reports whether an error, or one of its causes, is an elapsed time limit. */
function isTimeout(error: unknown): boolean {
  const seen = new Set<unknown>();
  let current = error;
  while (current instanceof Error && !seen.has(current)) {
    seen.add(current);
    if (current.name === "TimeoutError" || current.name === "AbortError")
      return true;
    current = current.cause;
  }
  return false;
}

/** Maps a provider HTTP status onto the category a person can act on. */
function statusFailure(status: number): EvalFailure {
  if (status === 401 || status === 403)
    return { category: "authentication", status };
  if (status === 429) return { category: "rate_limit", status };
  if (status === 408 || status === 504) return { category: "timeout", status };
  return { category: "provider", status };
}

/**
 * Classifies why a case failed without keeping the provider's message.
 *
 * Provider error bodies can echo request content or account details, so only
 * the category and HTTP status are stored with the encrypted result.
 */
export function classifyEvaluationFailure(
  error: unknown,
  stage: "model" | "inference",
): EvalFailure {
  const cause =
    RetryError.isInstance(error) && error.lastError !== undefined
      ? error.lastError
      : error;
  if (isTimeout(cause)) return { category: "timeout" };
  if (APICallError.isInstance(cause))
    return cause.statusCode === undefined
      ? { category: "unreachable" }
      : statusFailure(cause.statusCode);
  if (LoadAPIKeyError.isInstance(cause) || NoSuchModelError.isInstance(cause))
    return { category: "configuration" };
  if (
    InvalidResponseDataError.isInstance(cause) ||
    JSONParseError.isInstance(cause) ||
    TypeValidationError.isInstance(cause) ||
    NoContentGeneratedError.isInstance(cause)
  )
    return { category: "invalid_response" };
  return { category: stage === "model" ? "configuration" : "provider" };
}
