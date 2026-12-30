import { AI_PROVIDER_REQUIRED_MESSAGE } from "~/lib/ai-availability";
import { MONTHLY_ALLOWANCE_USED_MESSAGE } from "~/server/ai/monthly-usage";
import {
  AI_ASSISTANCE_OFF_MESSAGE,
  DEEP_REVIEW_UNENTITLED_MESSAGE,
  MONTHLY_ALLOWANCE_RESERVED_MESSAGE,
} from "~/server/ai/service";

/**
 * Policy failures `ai.start` and `repoReviews.startRun` may surface verbatim.
 *
 * Imported rather than repeated: the set matches on exact text, so a copy
 * that drifted from the thrown message would be laundered into the generic
 * "could not start" reply and the caller would never learn it needs a plan.
 */
export const SAFE_AI_START_MESSAGES = new Set([
  DEEP_REVIEW_UNENTITLED_MESSAGE,
  AI_ASSISTANCE_OFF_MESSAGE,
  "Pull request not found",
  "The managed SaaS model is not configured",
  "No review snapshot found",
  "No review context found",
  "Daily managed AI request limit reached",
  "Daily user AI request limit reached",
  MONTHLY_ALLOWANCE_USED_MESSAGE,
  MONTHLY_ALLOWANCE_RESERVED_MESSAGE,
  "The managed model is missing a current tool-capable catalog entry",
  AI_PROVIDER_REQUIRED_MESSAGE,
  "Too many requests. Wait a moment and try again.",
]);

/** Reports whether a start failed on a policy the caller may be told about. */
export function isSafeAiStartError(cause: unknown) {
  return cause instanceof Error && SAFE_AI_START_MESSAGES.has(cause.message);
}

/** Converts expected policy failures into a safe user-facing start error. */
export function mapAiStartError(
  cause: unknown,
  fallback: string,
  extras: Iterable<string> = [],
) {
  const allowed = new Set(SAFE_AI_START_MESSAGES);
  for (const extra of extras) allowed.add(extra);
  const message = cause instanceof Error ? cause.message : "";
  if (allowed.has(message)) return message;
  console.error("AI job creation failed", cause);
  return fallback;
}
