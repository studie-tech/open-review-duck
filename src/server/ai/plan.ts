import "server-only";

import { isClerkAPIResponseError } from "@clerk/nextjs/errors";
import { clerkClient } from "@clerk/nextjs/server";
import { env } from "~/env";
import { readMonthlyTokenUsage } from "~/server/ai/monthly-usage";
import type { db as database } from "~/server/db";
import { isLocalDeployment } from "~/server/deployment";

type Database = typeof database;

export const PAID_AI_FEATURE = "paid_ai_models";
export const GROWTH_AI_FEATURE = "managed_ai_growth";
export const SCALE_AI_FEATURE = "managed_ai_scale";
export const ULTRA_AI_FEATURE = "managed_ai_ultra";

export type ManagedAiPlanTier = "free" | "pro" | "growth" | "scale" | "ultra";

/** Resolves the highest managed-AI entitlement attached to an account. */
export function managedAiPlanTier(
  hasFeature: (feature: string) => boolean,
): ManagedAiPlanTier {
  if (hasFeature(ULTRA_AI_FEATURE)) return "ultra";
  if (hasFeature(SCALE_AI_FEATURE)) return "scale";
  if (hasFeature(GROWTH_AI_FEATURE)) return "growth";
  if (hasFeature(PAID_AI_FEATURE)) return "pro";
  return "free";
}

type BillingSubscription = Awaited<
  ReturnType<
    Awaited<
      ReturnType<typeof clerkClient>
    >["billing"]["getUserBillingSubscription"]
  >
>;

/** Reports whether a subscription item grants its plan's features right now. */
function subscriptionItemIsCurrent(
  item: Pick<
    BillingSubscription["subscriptionItems"][number],
    "status" | "periodStart" | "periodEnd" | "endedAt"
  >,
  now: number,
) {
  if (item.endedAt !== null || item.periodStart > now) return false;
  if (item.status === "active" || item.status === "past_due") return true;
  // A cancelled plan stays paid for until the period it was bought for ends.
  return (
    item.status === "canceled" &&
    item.periodEnd !== null &&
    item.periodEnd > now
  );
}

/**
 * Resolves an account's managed-AI entitlement without one of its sessions.
 *
 * Work that nobody is signed in for, such as an automatic review, has no
 * session claims to read, so the subscription itself is asked.
 */
export async function managedAiPlanTierForUser(
  userId: string,
): Promise<ManagedAiPlanTier> {
  if (isLocalDeployment()) return "free";
  const { billing } = await clerkClient();
  let subscription: BillingSubscription;
  try {
    subscription = await billing.getUserBillingSubscription(userId);
  } catch (cause) {
    // An account that never chose a plan has no subscription to return.
    if (isClerkAPIResponseError(cause) && cause.status === 404) return "free";
    throw cause;
  }
  const now = Date.now();
  const features = new Set(
    subscription.subscriptionItems
      .filter((item) => subscriptionItemIsCurrent(item, now))
      .flatMap((item) => item.plan?.features.map(({ slug }) => slug) ?? []),
  );
  return managedAiPlanTier((feature) => features.has(feature));
}

/** Returns the single managed model selected by the SaaS deployment. */
export function managedSaasModel() {
  const model = env.OPENROUTER_MODEL_ALLOWLIST?.trim();
  if (!model || model.includes(",")) {
    throw new Error("The managed SaaS model is not configured");
  }
  return model;
}

/** Returns the UTC calendar-month window containing the supplied instant. */
export function managedAiMonthWindow(now = new Date()) {
  return {
    startsAt: new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)),
    resetsAt: new Date(
      Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1),
    ),
  };
}

/** Selects the account token allowance granted by its Clerk entitlement. */
export function managedAiMonthlyTokenLimit(tier: ManagedAiPlanTier) {
  switch (tier) {
    case "ultra":
      return env.MANAGED_AI_ULTRA_MONTHLY_TOKEN_LIMIT;
    case "scale":
      return env.MANAGED_AI_SCALE_MONTHLY_TOKEN_LIMIT;
    case "growth":
      return env.MANAGED_AI_GROWTH_MONTHLY_TOKEN_LIMIT;
    case "pro":
      return env.MANAGED_AI_PAID_MONTHLY_TOKEN_LIMIT;
    case "free":
      return env.MANAGED_AI_FREE_MONTHLY_TOKEN_LIMIT;
  }
}

/**
 * Selects how many managed AI starts one account may make per workspace a day.
 *
 * The cap guards against runaway clients rather than rationing the plan, so it
 * grows with the plan: the monthly token allowance is what a plan sells.
 */
export function managedAiUserDailyRequestLimit(tier: ManagedAiPlanTier) {
  switch (tier) {
    case "ultra":
      return env.MANAGED_AI_ULTRA_USER_DAILY_REQUEST_LIMIT;
    case "scale":
      return env.MANAGED_AI_SCALE_USER_DAILY_REQUEST_LIMIT;
    case "growth":
      return env.MANAGED_AI_GROWTH_USER_DAILY_REQUEST_LIMIT;
    case "pro":
      return env.MANAGED_AI_PAID_USER_DAILY_REQUEST_LIMIT;
    case "free":
      return env.MANAGED_AI_USER_DAILY_REQUEST_LIMIT;
  }
}

/** Lists every plan's monthly token allowance, for the plan picker's copy. */
export function managedAiPlanTokenLimits() {
  return {
    free: managedAiMonthlyTokenLimit("free"),
    pro: managedAiMonthlyTokenLimit("pro"),
    growth: managedAiMonthlyTokenLimit("growth"),
    scale: managedAiMonthlyTokenLimit("scale"),
    ultra: managedAiMonthlyTokenLimit("ultra"),
  } satisfies Record<ManagedAiPlanTier, number>;
}

/**
 * Returns this month's managed token usage, including work still running.
 *
 * `usedTokens` is what the allowance is enforced against: settled usage plus
 * the tokens running jobs have already spent. `runningTokens` is that second,
 * provisional part on its own, so a reader can label it; it becomes settled
 * when the job finishes or is cancelled.
 */
export async function managedAiPlanUsage(
  db: Database,
  input: { userId: string; tier: ManagedAiPlanTier; now?: Date },
) {
  const { startsAt, resetsAt } = managedAiMonthWindow(input.now);
  const { settledTokens, runningTokens, activeJobs } =
    await readMonthlyTokenUsage(db, {
      userId: input.userId,
      startsAt,
      resetsAt,
    });
  const usedTokens = settledTokens + runningTokens;
  const limitTokens = managedAiMonthlyTokenLimit(input.tier);
  return {
    tier: input.tier,
    subscribed: input.tier !== "free",
    usedTokens,
    settledTokens,
    runningTokens,
    activeJobs,
    limitTokens,
    remainingTokens: Math.max(0, limitTokens - usedTokens),
    resetsAt,
    planLimits: managedAiPlanTokenLimits(),
  };
}
