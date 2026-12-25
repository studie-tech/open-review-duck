import { describe, expect, it, vi } from "vitest";

vi.mock("~/env", () => ({
  env: {
    OPENROUTER_MODEL_ALLOWLIST: "provider/model",
    MANAGED_AI_FREE_MONTHLY_TOKEN_LIMIT: 100_000,
    MANAGED_AI_PAID_MONTHLY_TOKEN_LIMIT: 20_000_000,
    MANAGED_AI_GROWTH_MONTHLY_TOKEN_LIMIT: 60_000_000,
    MANAGED_AI_SCALE_MONTHLY_TOKEN_LIMIT: 200_000_000,
    MANAGED_AI_ULTRA_MONTHLY_TOKEN_LIMIT: 1_000_000_000,
    MANAGED_AI_USER_DAILY_REQUEST_LIMIT: 10,
    MANAGED_AI_PAID_USER_DAILY_REQUEST_LIMIT: 100,
    MANAGED_AI_GROWTH_USER_DAILY_REQUEST_LIMIT: 200,
    MANAGED_AI_SCALE_USER_DAILY_REQUEST_LIMIT: 300,
    MANAGED_AI_ULTRA_USER_DAILY_REQUEST_LIMIT: 1_000,
  },
}));

const monthlyUsage = vi.hoisted(() => ({ read: vi.fn() }));

vi.mock("~/server/ai/monthly-usage", () => ({
  readMonthlyTokenUsage: monthlyUsage.read,
}));

const billing = vi.hoisted(() => ({ subscription: vi.fn(), local: false }));

vi.mock("@clerk/nextjs/server", () => ({
  clerkClient: async () => ({
    billing: { getUserBillingSubscription: billing.subscription },
  }),
}));
vi.mock("~/server/deployment", () => ({
  isLocalDeployment: () => billing.local,
}));

import { ClerkAPIResponseError } from "@clerk/nextjs/errors";
import {
  managedAiMonthlyTokenLimit,
  managedAiMonthWindow,
  managedAiPlanTier,
  managedAiPlanTierForUser,
  managedAiPlanUsage,
  managedAiUserDailyRequestLimit,
  managedSaasModel,
} from "./plan";

describe("managed AI plans", () => {
  it("uses the configured allowance for every plan", () => {
    expect(managedAiMonthlyTokenLimit("free")).toBe(100_000);
    expect(managedAiMonthlyTokenLimit("pro")).toBe(20_000_000);
    expect(managedAiMonthlyTokenLimit("growth")).toBe(60_000_000);
    expect(managedAiMonthlyTokenLimit("scale")).toBe(200_000_000);
    expect(managedAiMonthlyTokenLimit("ultra")).toBe(1_000_000_000);
  });

  it("grows the daily start cap with the plan", () => {
    expect(managedAiUserDailyRequestLimit("free")).toBe(10);
    expect(managedAiUserDailyRequestLimit("pro")).toBe(100);
    expect(managedAiUserDailyRequestLimit("growth")).toBe(200);
    expect(managedAiUserDailyRequestLimit("scale")).toBe(300);
    expect(managedAiUserDailyRequestLimit("ultra")).toBe(1_000);
  });

  it("chooses the highest account entitlement", () => {
    expect(managedAiPlanTier(() => false)).toBe("free");
    expect(managedAiPlanTier((feature) => feature === "paid_ai_models")).toBe(
      "pro",
    );
    expect(
      managedAiPlanTier((feature) =>
        ["paid_ai_models", "managed_ai_growth"].includes(feature),
      ),
    ).toBe("growth");
    expect(
      managedAiPlanTier((feature) =>
        ["paid_ai_models", "managed_ai_growth", "managed_ai_scale"].includes(
          feature,
        ),
      ),
    ).toBe("scale");
    expect(managedAiPlanTier(() => true)).toBe("ultra");
  });

  it("returns the deployment-managed SaaS model", () => {
    expect(managedSaasModel()).toBe("provider/model");
  });

  it("resets usage at the next UTC calendar month", () => {
    expect(managedAiMonthWindow(new Date("2026-12-31T23:59:59Z"))).toEqual({
      startsAt: new Date("2026-12-01T00:00:00Z"),
      resetsAt: new Date("2027-01-01T00:00:00Z"),
    });
  });

  it("counts settled and running tokens against the account allowance", async () => {
    monthlyUsage.read.mockResolvedValueOnce({
      settledTokens: 25_000,
      runningTokens: 40_000,
    });
    const db = {};

    await expect(
      managedAiPlanUsage(db as never, {
        userId: "user_1",
        tier: "free",
        now: new Date("2026-08-03T12:00:00Z"),
      }),
    ).resolves.toEqual({
      tier: "free",
      subscribed: false,
      usedTokens: 65_000,
      settledTokens: 25_000,
      runningTokens: 40_000,
      limitTokens: 100_000,
      remainingTokens: 35_000,
      resetsAt: new Date("2026-09-01T00:00:00Z"),
      planLimits: {
        free: 100_000,
        pro: 20_000_000,
        growth: 60_000_000,
        scale: 200_000_000,
        ultra: 1_000_000_000,
      },
    });
    expect(monthlyUsage.read).toHaveBeenCalledWith(db, {
      userId: "user_1",
      startsAt: new Date("2026-08-01T00:00:00Z"),
      resetsAt: new Date("2026-09-01T00:00:00Z"),
    });
  });

  it("never reports a negative remainder when running work overshoots", async () => {
    monthlyUsage.read.mockResolvedValueOnce({
      settledTokens: 90_000,
      runningTokens: 60_000,
    });

    const usage = await managedAiPlanUsage({} as never, {
      userId: "user_1",
      tier: "free",
      now: new Date("2026-08-03T12:00:00Z"),
    });
    expect(usage.usedTokens).toBe(150_000);
    expect(usage.remainingTokens).toBe(0);
  });
});

describe("managedAiPlanTierForUser", () => {
  const hour = 60 * 60_000;

  /** Builds a subscription item that grants one feature. */
  function item(feature: string, overrides: Record<string, unknown> = {}) {
    return {
      status: "active",
      periodStart: Date.now() - hour,
      periodEnd: Date.now() + hour,
      endedAt: null,
      plan: { features: [{ slug: feature }] },
      ...overrides,
    };
  }

  it("grants the features of the plans an account pays for now", async () => {
    billing.subscription.mockResolvedValue({
      subscriptionItems: [
        item("managed_ai_growth"),
        item("managed_ai_ultra", {
          status: "upcoming",
          periodStart: Date.now() + hour,
        }),
      ],
    });
    await expect(managedAiPlanTierForUser("user")).resolves.toBe("growth");
  });

  it("keeps a cancelled plan until its paid period ends", async () => {
    billing.subscription.mockResolvedValueOnce({
      subscriptionItems: [item("paid_ai_models", { status: "canceled" })],
    });
    await expect(managedAiPlanTierForUser("user")).resolves.toBe("pro");
    billing.subscription.mockResolvedValueOnce({
      subscriptionItems: [
        item("paid_ai_models", {
          status: "canceled",
          periodEnd: Date.now() - 1,
        }),
      ],
    });
    await expect(managedAiPlanTierForUser("user")).resolves.toBe("free");
  });

  it("treats an account without a subscription as free", async () => {
    billing.subscription.mockRejectedValueOnce(
      new ClerkAPIResponseError("Not found", { data: [], status: 404 }),
    );
    await expect(managedAiPlanTierForUser("user")).resolves.toBe("free");
  });

  it("does not mistake an outage for a free plan", async () => {
    billing.subscription.mockRejectedValueOnce(
      new ClerkAPIResponseError("Unavailable", { data: [], status: 503 }),
    );
    await expect(managedAiPlanTierForUser("user")).rejects.toThrow();
  });

  it("asks nobody on a local deployment", async () => {
    billing.subscription.mockClear();
    billing.local = true;
    await expect(managedAiPlanTierForUser("user")).resolves.toBe("free");
    expect(billing.subscription).not.toHaveBeenCalled();
    billing.local = false;
  });
});
