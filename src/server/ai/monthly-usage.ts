import "server-only";

import { and, eq, getTableName, gte, isNull, lt, sql } from "drizzle-orm";
import { aiJobs, aiUsage } from "@/drizzle/schema";
import type { db as database } from "~/server/db";

type Database = typeof database;
type Transaction = Parameters<Parameters<Database["transaction"]>[0]>[0];

export interface MonthlyTokenUsage {
  /** Tokens recorded in `ai_usage` by finished, settled jobs. */
  settledTokens: number;
  /** Tokens already spent by jobs whose quota has not been settled yet. */
  runningTokens: number;
  /**
   * Unsettled jobs that are still live. A run that was just started has spent
   * nothing yet, so this rather than `runningTokens` says whether usage is
   * about to move.
   */
  activeJobs: number;
}

/**
 * Reads one account's managed token usage for a month, running work included.
 *
 * Settled usage lives in `ai_usage`; a job adds to it only when its quota is
 * settled, and a deep review settles once, at the end, after rolling every
 * child's tokens onto its parent. Until then the spend sits on the job rows,
 * so it is read from there: an unsettled top-level job counts its own tokens or
 * its children's, whichever is larger, because a parent that has rolled up
 * holds the same tokens as its children rather than additional ones.
 *
 * Both halves come from one statement, so they share one snapshot. Settlement
 * writes `ai_usage` and `quotaSettledAt` in one transaction, which means a job
 * is counted on exactly one side however the read interleaves with it.
 */
export async function readMonthlyTokenUsage(
  db: Database | Transaction,
  input: { userId: string; startsAt: Date; resetsAt: Date },
): Promise<MonthlyTokenUsage> {
  const job = sql.raw(`"${getTableName(aiJobs)}"`);
  const [row] = await db
    .select({
      settled: sql<string>`(
        select coalesce(sum(${aiUsage.inputTokens} + ${aiUsage.outputTokens}), 0)
        from ${aiUsage}
        where ${aiUsage.userId} = ${input.userId}
          and ${aiUsage.day} >= ${input.startsAt}
          and ${aiUsage.day} < ${input.resetsAt}
      )`,
      running: sql<string>`coalesce(sum(greatest(
        ${job}."inputTokens" + ${job}."outputTokens",
        coalesce((
          select sum(unsettled_child."inputTokens" + unsettled_child."outputTokens")
          from ${job} as unsettled_child
          where unsettled_child."parentJobId" = ${job}."id"
        ), 0)
      )), 0)`,
      active: sql<string>`count(*) filter (where ${job}."status" in ('queued', 'running', 'waiting_for_provider', 'streaming'))`,
    })
    .from(aiJobs)
    .where(
      and(
        eq(aiJobs.userId, input.userId),
        isNull(aiJobs.parentJobId),
        isNull(aiJobs.quotaSettledAt),
        gte(aiJobs.createdAt, input.startsAt),
        lt(aiJobs.createdAt, input.resetsAt),
      ),
    );
  return {
    settledTokens: Number(row?.settled ?? 0),
    runningTokens: Number(row?.running ?? 0),
    activeJobs: Number(row?.active ?? 0),
  };
}
