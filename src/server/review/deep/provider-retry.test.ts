import { describe, expect, it, vi } from "vitest";
import {
  MAX_RETRY_DELAY_MS,
  providerRetryDelay,
  RATE_LIMIT_ATTEMPTS,
  RunHaltedError,
  retryAfterMs,
  TRANSPORT_ATTEMPTS,
  withTransientRetry,
} from "./provider-retry";

/** An AI SDK style API error carrying a status and response headers. */
function apiError(statusCode: number, headers: Record<string, string> = {}) {
  return Object.assign(new Error(`Provider returned status ${statusCode}`), {
    name: "AI_APICallError",
    statusCode,
    responseHeaders: headers,
  });
}

const now = Date.parse("2026-12-15T10:00:00Z");

describe("retryAfterMs", () => {
  it("prefers retry-after-ms, then seconds, then an HTTP date", () => {
    expect(retryAfterMs(apiError(429, { "retry-after-ms": "1500" }), now)).toBe(
      1_500,
    );
    expect(retryAfterMs(apiError(429, { "Retry-After": "7" }), now)).toBe(
      7_000,
    );
    expect(
      retryAfterMs(
        apiError(429, { "retry-after": "Tue, 15 Dec 2026 10:00:20 GMT" }),
        now,
      ),
    ).toBe(20_000);
  });

  it("finds headers on a wrapped cause and reports none when absent", () => {
    const wrapped = new Error("retry failed", {
      cause: apiError(429, { "retry-after": "3" }),
    });
    expect(retryAfterMs(wrapped, now)).toBe(3_000);
    expect(retryAfterMs(apiError(429), now)).toBeNull();
  });
});

describe("providerRetryDelay", () => {
  it("waits as long as a throttling provider asks, within a cap", () => {
    expect(
      providerRetryDelay(apiError(429, { "retry-after": "12" }), 0, {
        rateLimited: true,
        now: () => now,
      }),
    ).toBe(12_000);
    expect(
      providerRetryDelay(apiError(429, { "retry-after": "600" }), 0, {
        rateLimited: true,
        now: () => now,
      }),
    ).toBe(MAX_RETRY_DELAY_MS);
  });

  it("backs off exponentially with jitter when the provider does not say", () => {
    const delays = [0, 1, 2, 3, 4].map((attempt) =>
      providerRetryDelay(apiError(429), attempt, {
        rateLimited: true,
        random: () => 1,
      }),
    );
    expect(delays).toEqual([2_000, 4_000, 8_000, 16_000, 32_000]);
    expect(
      providerRetryDelay(apiError(429), 2, {
        rateLimited: true,
        random: () => 0.25,
      }),
    ).toBe(2_000);
  });

  it("keeps the short backoff for transport failures", () => {
    expect(
      providerRetryDelay(new Error("fetch failed"), 1, { rateLimited: false }),
    ).toBe(2_000);
  });
});

describe("withTransientRetry", () => {
  it("keeps retrying a throttled call and honours the requested wait", async () => {
    const sleep = vi.fn(async () => undefined);
    let calls = 0;
    const result = await withTransientRetry(
      async () => {
        calls += 1;
        if (calls < 5) throw apiError(429, { "retry-after": "2" });
        return "answer";
      },
      { sleep },
    );
    expect(result).toBe("answer");
    expect(calls).toBe(5);
    expect(sleep.mock.calls).toEqual([[2_000], [2_000], [2_000], [2_000]]);
  });

  it("gives a throttled call more attempts than a transport failure", async () => {
    const sleep = vi.fn(async () => undefined);
    const throttled = vi.fn(async () => {
      throw apiError(429, { "retry-after": "1" });
    });
    await expect(withTransientRetry(throttled, { sleep })).rejects.toThrow();
    expect(throttled).toHaveBeenCalledTimes(RATE_LIMIT_ATTEMPTS);

    const broken = vi.fn(async () => {
      throw new Error("fetch failed");
    });
    await expect(withTransientRetry(broken, { sleep })).rejects.toThrow();
    expect(broken).toHaveBeenCalledTimes(TRANSPORT_ATTEMPTS);
  });

  it("stops waiting once the turn's retry budget is spent", async () => {
    const sleep = vi.fn(async () => undefined);
    const throttled = vi.fn(async () => {
      throw apiError(429, { "retry-after": "60" });
    });
    await expect(withTransientRetry(throttled, { sleep })).rejects.toThrow();
    expect(sleep).toHaveBeenCalledTimes(2);
  });

  it("makes no further call once the run is stopped during a wait", async () => {
    let stopped = false;
    const sleep = vi.fn(async () => {
      stopped = true;
    });
    const halted = vi.fn(async () =>
      stopped
        ? {
            failureClass: "cancelled" as const,
            reason: "The review was cancelled before this file was reviewed.",
          }
        : null,
    );
    const throttled = vi.fn(async () => {
      throw apiError(429, { "retry-after": "30" });
    });

    const failure = withTransientRetry(throttled, { sleep, halted });

    await expect(failure).rejects.toBeInstanceOf(RunHaltedError);
    await expect(failure).rejects.toMatchObject({
      failureClass: "cancelled",
      message: "The review was cancelled before this file was reviewed.",
    });
    expect(throttled).toHaveBeenCalledTimes(1);
    expect(sleep).toHaveBeenCalledTimes(1);
  });

  it("does not wait at all for a run that already reached its limit", async () => {
    const sleep = vi.fn(async () => undefined);
    const halted = vi.fn(async () => ({
      failureClass: "timeout" as const,
      reason:
        "The review reached its time limit before this file was reviewed.",
    }));
    const broken = vi.fn(async () => {
      throw new Error("fetch failed");
    });

    await expect(
      withTransientRetry(broken, { sleep, halted }),
    ).rejects.toMatchObject({ failureClass: "timeout" });
    expect(broken).toHaveBeenCalledTimes(1);
    expect(sleep).not.toHaveBeenCalled();
  });

  it("does not retry a decision such as a budget stop", async () => {
    const sleep = vi.fn(async () => undefined);
    const stopped = vi.fn(async () => {
      throw new Error("token limit reached");
    });
    await expect(withTransientRetry(stopped, { sleep })).rejects.toThrow();
    expect(stopped).toHaveBeenCalledTimes(1);
    expect(sleep).not.toHaveBeenCalled();
  });
});
