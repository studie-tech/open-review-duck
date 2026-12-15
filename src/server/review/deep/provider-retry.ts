import {
  classifyReviewItemError,
  isRateLimitError,
  type ReviewFailureClass,
} from "./coverage";

/** Attempts one turn gets when the transport, not the model, failed. */
export const TRANSPORT_ATTEMPTS = 3;
/** Attempts one turn gets while the provider is throttling it. */
export const RATE_LIMIT_ATTEMPTS = 6;
/** The longest single wait, whatever the provider asks for. */
export const MAX_RETRY_DELAY_MS = 60_000;
/** The most one turn waits across all of its retries. */
export const RETRY_WAIT_BUDGET_MS = 150_000;

const MAX_HEADER_DEPTH = 6;

/** Why the run a retrying call belongs to will not take another turn. */
export interface RunHalt {
  failureClass: ReviewFailureClass;
  reason: string;
  /**
   * Set when the stop does not end the file but the call as built may no
   * longer be sent, so the caller hands the decision to its next turn.
   */
  deferToNextTurn?: boolean;
}

/**
 * Thrown instead of retrying once the run the call belongs to has stopped.
 *
 * It carries the run's own stop, so the file is closed as that stop rather
 * than as the provider error that happened to precede it.
 */
export class RunHaltedError extends Error {
  readonly failureClass: ReviewFailureClass;
  readonly deferToNextTurn: boolean;

  /** Wraps the stop the run gate reported. */
  constructor(halt: RunHalt, options?: { cause?: unknown }) {
    super(halt.reason, options);
    this.name = "RunHaltedError";
    this.failureClass = halt.failureClass;
    this.deferToNextTurn = halt.deferToNextTurn ?? false;
  }
}

interface RetryOptions {
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
  now?: () => number;
  /**
   * Reports whether the run was stopped or reached a run-wide limit. Read
   * before every wait and before every retry, so a call backing off does not
   * outlive a Stop by another model request.
   */
  halted?: () => Promise<RunHalt | null>;
}

/**
 * Retries a model call only when the transport, not the model, failed.
 *
 * `generateText` runs with `maxRetries: 0` because the durable layer owns
 * retries — but a thrown turn fails its file permanently, and a live run lost
 * one to a single TLS record error. Budget, cancellation and timeout stops are
 * decisions rather than blips, so only `provider` is worth another attempt.
 * A rate limit gets more attempts and waits as long as the provider asks, or
 * backs off exponentially with jitter when it does not say, so lanes that hit
 * the limit together do not retry in step and lose their files.
 */
export async function withTransientRetry<T>(
  operation: () => Promise<T>,
  options: RetryOptions = {},
): Promise<T> {
  const sleep =
    options.sleep ??
    ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  let waited = 0;
  for (let attempt = 0; ; attempt++) {
    try {
      return await operation();
    } catch (cause) {
      if (classifyReviewItemError(cause) !== "provider") throw cause;
      const rateLimited = isRateLimitError(cause);
      const attempts = rateLimited ? RATE_LIMIT_ATTEMPTS : TRANSPORT_ATTEMPTS;
      if (attempt >= attempts - 1) throw cause;
      const delay = providerRetryDelay(cause, attempt, {
        rateLimited,
        random: options.random,
        now: options.now,
      });
      if (waited + delay > RETRY_WAIT_BUDGET_MS) throw cause;
      await throwIfHalted(options, cause);
      waited += delay;
      await sleep(delay);
      await throwIfHalted(options, cause);
    }
  }
}

/** Ends the retries with the run's own stop when the run gate reports one. */
async function throwIfHalted(options: RetryOptions, cause: unknown) {
  const halt = await options.halted?.();
  if (halt) throw new RunHaltedError(halt, { cause });
}

/** How long to wait before the next attempt of a failed provider call. */
export function providerRetryDelay(
  cause: unknown,
  attempt: number,
  options: {
    rateLimited: boolean;
    random?: () => number;
    now?: () => number;
  },
): number {
  if (!options.rateLimited) return 1_000 * 2 ** attempt;
  const requested = retryAfterMs(cause, options.now?.() ?? Date.now());
  if (requested !== null) {
    return Math.min(MAX_RETRY_DELAY_MS, Math.max(1_000, requested));
  }
  // Full jitter over an exponential window starting at two seconds.
  const window = Math.min(MAX_RETRY_DELAY_MS, 2_000 * 2 ** attempt);
  const random = options.random ?? Math.random;
  return Math.max(1_000, Math.round(window * random()));
}

/**
 * Reads the wait a provider asked for from the response headers it carried.
 *
 * Errors from the AI SDK keep `responseHeaders` on themselves or on a wrapped
 * cause; `retry-after-ms` is preferred, then `retry-after` as seconds or as an
 * HTTP date.
 */
export function retryAfterMs(cause: unknown, now: number): number | null {
  const seen = new Set<object>();
  /** Searches one link of the cause graph for a header record. */
  const visit = (value: unknown, depth: number): number | null => {
    if (!value || typeof value !== "object" || depth > MAX_HEADER_DEPTH) {
      return null;
    }
    if (seen.has(value)) return null;
    seen.add(value);
    const record = value as Record<string, unknown>;
    for (const key of ["responseHeaders", "headers"]) {
      const parsed = headerDelay(record[key], now);
      if (parsed !== null) return parsed;
    }
    for (const key of ["cause", "lastError", "error", "response"]) {
      const nested = visit(record[key], depth + 1);
      if (nested !== null) return nested;
    }
    if (Array.isArray(record.errors)) {
      for (const error of record.errors) {
        const nested = visit(error, depth + 1);
        if (nested !== null) return nested;
      }
    }
    return null;
  };
  return visit(cause, 0);
}

/** Parses the retry headers of one header record, in any casing. */
function headerDelay(headers: unknown, now: number): number | null {
  if (!headers || typeof headers !== "object") return null;
  /** Reads one header from a `Headers` object or a plain record. */
  const read = (name: string): string | null => {
    if (typeof (headers as Headers).get === "function") {
      return (headers as Headers).get(name);
    }
    for (const [key, value] of Object.entries(headers)) {
      if (key.toLowerCase() === name && typeof value === "string") {
        return value;
      }
    }
    return null;
  };
  const milliseconds = Number(read("retry-after-ms"));
  if (Number.isFinite(milliseconds) && milliseconds > 0) return milliseconds;
  const value = read("retry-after")?.trim();
  if (!value) return null;
  const seconds = Number(value);
  if (Number.isFinite(seconds)) return seconds >= 0 ? seconds * 1_000 : null;
  const date = Date.parse(value);
  return Number.isNaN(date) ? null : Math.max(0, date - now);
}
