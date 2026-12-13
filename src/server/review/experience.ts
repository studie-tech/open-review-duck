import "server-only";

import { and, eq, isNull, sql } from "drizzle-orm";
import { reviewUnits, signOffs, users } from "@/drizzle/schema";
import type { db as database } from "~/server/db";

/** Calculates experience awarded for a completed review unit. */
export function reviewExperience(complexity: number, durationSeconds: number) {
  return Math.min(
    75,
    5 + complexity * 3 + Math.round(Math.min(durationSeconds, 600) / 30),
  );
}

type Database = typeof database;
type Transaction = Parameters<Parameters<Database["transaction"]>[0]>[0];

/** Recalculates review achievements and streaks from persisted activity. */
async function recomputeReviewStats(tx: Transaction, userId: string) {
  // Read committed takes each statement's snapshot when it starts, so the
  // aggregate below sees every sign-off committed before this instant.
  const {
    rows: [clock],
  } = await tx.execute<{ computedAt: string }>(
    sql`select clock_timestamp() as "computedAt"`,
  );
  const events = tx
    .selectDistinct({
      semanticHash: signOffs.semanticHash,
      signedOffAt: signOffs.signedOffAt,
      durationSeconds: signOffs.durationSeconds,
      complexity: reviewUnits.complexity,
    })
    .from(signOffs)
    .innerJoin(reviewUnits, eq(signOffs.unitId, reviewUnits.id))
    .where(and(eq(signOffs.userId, userId), isNull(signOffs.invalidatedAt)))
    .as("events");
  // A reviewer's sign-off history only ever grows, so Postgres aggregates it
  // and only one row per review day crosses the wire. The experience sum
  // mirrors reviewExperience so the stored total matches the per-unit awards,
  // and the totals ride along as window values on every day row to keep the
  // whole recomputation to a single statement.
  const rows = await tx
    .selectDistinct({
      day: sql<number>`
        extract(
          epoch from date_trunc('day', ${events.signedOffAt} at time zone 'utc')
        ) * 1000
      `.mapWith(Number),
      experiencePoints: sql<number>`
        sum(
          least(
            75,
            5 + ${events.complexity} * 3
              + round(least(${events.durationSeconds}, 600) / 30.0)
          )
        ) over ()
      `.mapWith(Number),
      lastReviewDate: sql<Date>`max(${events.signedOffAt}) over ()`.mapWith(
        signOffs.signedOffAt,
      ),
    })
    .from(events);
  const now = new Date();
  const today = Date.UTC(
    now.getUTCFullYear(),
    now.getUTCMonth(),
    now.getUTCDate(),
  );
  const reviewDays = rows.map(({ day }) => day).sort((a, b) => a - b);
  let runningStreak = 0;
  let longestStreak = 0;
  let previousDay: number | undefined;
  for (const day of reviewDays) {
    runningStreak = previousDay === day - 86_400_000 ? runningStreak + 1 : 1;
    longestStreak = Math.max(longestStreak, runningStreak);
    previousDay = day;
  }
  const latestDay = reviewDays.at(-1);
  const currentStreak =
    latestDay === today || latestDay === today - 86_400_000 ? runningStreak : 0;
  const totals = rows.at(0);
  const lastReviewDate = totals?.lastReviewDate ?? null;
  const experiencePoints = totals?.experiencePoints ?? 0;

  await tx
    .update(users)
    .set({
      experiencePoints,
      currentStreak,
      longestStreak,
      lastReviewDate,
      reviewStatsComputedAt: clock ? new Date(clock.computedAt) : null,
    })
    .where(eq(users.id, userId));
}

/** Transactions whose writes changed a reviewer's sign-off history. */
const staleReviewStats = new WeakMap<Transaction, boolean>();

/** Records that this transaction changed the reviewer's sign-off history. */
export function markReviewStatsStale(tx: Transaction) {
  if (!staleReviewStats.has(tx)) {
    throw new Error(
      "Review statistics can only be marked stale inside reviewStatsTransaction",
    );
  }
  staleReviewStats.set(tx, true);
}

/**
 * Brings a reviewer's statistics up to date with their committed sign-offs.
 *
 * The recomputation reads the reviewer's whole history, so it runs after the
 * sign-off locks are released. Refreshes for one reviewer queue behind each
 * other, and one that finds a newer recomputation already counted everything
 * committed before it started returns without repeating that work.
 *
 * The sign-offs it counts are already committed, so a failed refresh is
 * logged rather than reported as a failed sign-off; the reviewer's next
 * sign-off recomputes the statistics again.
 */
export async function refreshReviewStats(db: Database, userId: string) {
  try {
    await db.transaction(async (tx) => {
      await tx.execute(
        sql`select pg_advisory_xact_lock(hashtext(${`review-stats:${userId}`}))`,
      );
      const [reviewer] = await tx
        .select({
          current: sql<boolean>`coalesce(${users.reviewStatsComputedAt} >= transaction_timestamp(), false)`,
        })
        .from(users)
        .where(eq(users.id, userId));
      if (!reviewer || reviewer.current) return;
      await recomputeReviewStats(tx, userId);
    });
  } catch (cause) {
    console.error("Review statistics could not be refreshed", {
      userId,
      cause,
    });
  }
}

/**
 * Runs a sign-off transaction and refreshes the reviewer's statistics once it
 * has committed, if it marked them stale.
 */
export async function reviewStatsTransaction<T>(
  db: Database,
  userId: string,
  work: (tx: Transaction) => Promise<T>,
) {
  let stale = false;
  const result = await db.transaction(async (tx) => {
    staleReviewStats.set(tx, false);
    try {
      return await work(tx);
    } finally {
      stale = staleReviewStats.get(tx) ?? false;
      staleReviewStats.delete(tx);
    }
  });
  if (stale) await refreshReviewStats(db, userId);
  return result;
}
