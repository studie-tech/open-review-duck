import "server-only";

import { eq, sql } from "drizzle-orm";
import { aiJobs, aiUsage, aiUsageLedger } from "@/drizzle/schema";
import type { db as database } from "~/server/db";
import { deepReviewTreeLockKey } from "~/server/review/deep/tree-lock";

type Database = typeof database;
type Transaction = Parameters<Parameters<Database["transaction"]>[0]>[0];

export interface PersistedAiUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  totalTokens: number;
  actualMicroUsd: number;
}

export interface ReportedAiUsage {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  totalTokens: number;
  microUsd?: number;
}

export type TokenUsage = ReportedAiUsage;

export interface AiProviderUsageResult {
  usage: {
    inputTokens?: number;
    outputTokens?: number;
    totalTokens?: number;
    inputTokenDetails?: {
      cacheReadTokens?: number;
      cacheWriteTokens?: number;
    };
  };
  providerMetadata?: unknown;
}

/** Normalizes one provider response into the application usage ledger. */
export function providerUsage(result: AiProviderUsageResult): TokenUsage {
  const metadata = result.providerMetadata as
    | { openrouter?: { usage?: { cost?: number } } }
    | undefined;
  return {
    input: result.usage.inputTokens ?? 0,
    output: result.usage.outputTokens ?? 0,
    cacheRead: result.usage.inputTokenDetails?.cacheReadTokens ?? 0,
    cacheWrite: result.usage.inputTokenDetails?.cacheWriteTokens ?? 0,
    totalTokens: result.usage.totalTokens ?? 0,
    microUsd: Math.ceil((metadata?.openrouter?.usage?.cost ?? 0) * 1_000_000),
  };
}

/** Adds two provider reports without dropping optional cost information. */
export function addAiUsage(left: TokenUsage, right: TokenUsage): TokenUsage {
  return {
    input: left.input + right.input,
    output: left.output + right.output,
    cacheRead: left.cacheRead + right.cacheRead,
    cacheWrite: left.cacheWrite + right.cacheWrite,
    totalTokens: left.totalTokens + right.totalTokens,
    microUsd: (left.microUsd ?? 0) + (right.microUsd ?? 0),
  };
}

/**
 * Atomically adds one provider report to a durable AI job's counters.
 *
 * A deep-review child records its tokens while the run may be closing. Its
 * parent settles once, from the sum of its children, so a turn that was
 * already with the provider when the run was stopped would otherwise finish
 * onto a child nobody sums again. The child takes the tree lock shared, which
 * orders it against the closer's exclusive hold: its tokens land either before
 * the rollup reads them or after the parent settled, and then they are charged
 * to the account on top of the settlement.
 */
export async function accumulateAiUsage(
  db: Database | Transaction,
  jobId: string,
  usage: TokenUsage,
): Promise<void> {
  await db.transaction(async (tx) => {
    const [job] = await tx
      .select({ parentJobId: aiJobs.parentJobId })
      .from(aiJobs)
      .where(eq(aiJobs.id, jobId));
    const parentJobId = job?.parentJobId ?? null;
    if (parentJobId) {
      await tx.execute(
        sql`select pg_advisory_xact_lock_shared(hashtext(${deepReviewTreeLockKey(parentJobId)}))`,
      );
    }
    await tx.update(aiJobs).set(addedUsage(usage)).where(eq(aiJobs.id, jobId));
    if (parentJobId) await chargeLateTreeUsage(tx, parentJobId, usage);
  });
}

/** Column increments that add one provider report to a job row. */
function addedUsage(usage: TokenUsage) {
  return {
    inputTokens: sql`${aiJobs.inputTokens} + ${usage.input}`,
    outputTokens: sql`${aiJobs.outputTokens} + ${usage.output}`,
    cacheReadTokens: sql`${aiJobs.cacheReadTokens} + ${usage.cacheRead}`,
    cacheWriteTokens: sql`${aiJobs.cacheWriteTokens} + ${usage.cacheWrite}`,
    totalTokens: sql`${aiJobs.totalTokens} + ${usage.totalTokens}`,
    actualMicroUsd: sql`${aiJobs.actualMicroUsd} + ${usage.microUsd ?? 0}`,
  };
}

/**
 * Charges tokens a child spent after its tree was settled.
 *
 * The parent keeps the sum of its children, and the account is charged on the
 * day the settlement used, so the month the run started carries the whole run
 * whether or not the turn finished in time. Usage reported before settlement
 * is left to the rollup, which counts it.
 */
async function chargeLateTreeUsage(
  tx: Transaction,
  parentJobId: string,
  usage: TokenUsage,
) {
  // The settlement's own lock: a settle running outside the tree lock, as a
  // repeated stop does, must not interleave with this check.
  await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${parentJobId}))`);
  const [parent] = await tx
    .select({
      workspaceId: aiJobs.workspaceId,
      userId: aiJobs.userId,
      createdAt: aiJobs.createdAt,
      quotaSettledAt: aiJobs.quotaSettledAt,
    })
    .from(aiJobs)
    .where(eq(aiJobs.id, parentJobId));
  if (!parent?.quotaSettledAt) return;
  await tx
    .update(aiJobs)
    .set(addedUsage(usage))
    .where(eq(aiJobs.id, parentJobId));
  const microUsd = usage.microUsd ?? 0;
  if (microUsd > 0) {
    await tx
      .insert(aiUsageLedger)
      .values({
        workspaceId: parent.workspaceId,
        jobId: parentJobId,
        month: parent.createdAt.toISOString().slice(0, 7),
        kind: "late_settlement",
        microUsd,
        inputTokens: usage.input,
        outputTokens: usage.output,
      })
      .onConflictDoUpdate({
        target: [aiUsageLedger.jobId, aiUsageLedger.kind],
        set: {
          microUsd: sql`${aiUsageLedger.microUsd} + ${microUsd}`,
          inputTokens: sql`${aiUsageLedger.inputTokens} + ${usage.input}`,
          outputTokens: sql`${aiUsageLedger.outputTokens} + ${usage.output}`,
        },
      });
  }
  const day = new Date(parent.createdAt);
  day.setUTCHours(0, 0, 0, 0);
  await tx
    .insert(aiUsage)
    .values({
      workspaceId: parent.workspaceId,
      userId: parent.userId,
      day,
      requests: 0,
      reservedInputTokens: 0,
      reservedOutputTokens: 0,
      inputTokens: usage.input,
      outputTokens: usage.output,
    })
    .onConflictDoUpdate({
      target: [aiUsage.workspaceId, aiUsage.userId, aiUsage.day],
      set: {
        inputTokens: sql`${aiUsage.inputTokens} + ${usage.input}`,
        outputTokens: sql`${aiUsage.outputTokens} + ${usage.output}`,
      },
    });
}

/** Settles from persisted usage by default and never reduces an observed counter. */
export function nonReducingAiUsage(
  persisted: PersistedAiUsage,
  reported?: ReportedAiUsage,
) {
  return {
    input: Math.max(persisted.inputTokens, reported?.input ?? 0),
    output: Math.max(persisted.outputTokens, reported?.output ?? 0),
    cacheRead: Math.max(persisted.cacheReadTokens, reported?.cacheRead ?? 0),
    cacheWrite: Math.max(persisted.cacheWriteTokens, reported?.cacheWrite ?? 0),
    totalTokens: Math.max(persisted.totalTokens, reported?.totalTokens ?? 0),
    microUsd: Math.max(persisted.actualMicroUsd, reported?.microUsd ?? 0),
  };
}
