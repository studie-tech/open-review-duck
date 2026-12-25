import "server-only";

import {
  and,
  eq,
  exists,
  gt,
  isNotNull,
  isNull,
  or,
  type SQL,
  sql,
} from "drizzle-orm";
import { reviewEvents, signOffs, users } from "@/drizzle/schema";
import type { db as database } from "~/server/db";
import { queueMergeChecksForSignOffs } from "./merge-check";
import { signOffComplexity } from "./snapshot-units";

/** Calculates experience awarded for a completed review unit. */
export function reviewExperience(complexity: number, durationSeconds: number) {
  return Math.min(
    75,
    5 + complexity * 3 + Math.round(Math.min(durationSeconds, 600) / 30),
  );
}

/** Mirrors reviewExperience in SQL so stored awards match the per-unit ones. */
function experienceSql(complexity: SQL, durationSeconds: SQL) {
  return sql`least(75, 5 + ${complexity} * 3 + round(least(${durationSeconds}, 600) / 30.0))::integer`;
}

type Database = typeof database;
type Transaction = Parameters<Parameters<Database["transaction"]>[0]>[0];

const DAY_MS = 86_400_000;

/** Midnight UTC of the current day, in epoch milliseconds. */
function startOfTodayUtc() {
  const now = new Date();
  return Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
}

/**
 * Derives the current and longest streak from distinct UTC review days.
 *
 * `daysNewestFirst` holds each day's midnight in epoch milliseconds, newest
 * first. A streak still counts as current while its last day is today or
 * yesterday, so a reviewer keeps it until a whole day passes without review.
 */
export function reviewStreaks(
  daysNewestFirst: readonly number[],
  today: number,
) {
  let latestRun: number | undefined;
  let run = 0;
  let longestStreak = 0;
  let newer: number | undefined;
  for (const day of daysNewestFirst) {
    if (newer !== undefined && newer - DAY_MS !== day) {
      latestRun ??= run;
      run = 0;
    }
    run += 1;
    longestStreak = Math.max(longestStreak, run);
    newer = day;
  }
  latestRun ??= run;
  const latestDay = daysNewestFirst[0];
  const currentStreak =
    latestDay === today || latestDay === today - DAY_MS ? latestRun : 0;
  return { currentStreak, longestStreak };
}

/**
 * Lists the distinct UTC days of a reviewer's active reviews, newest first,
 * including the review days carried over from before review events existed.
 *
 * Each step seeks the newest active event before the day already found, so
 * the walk costs one index descent per review day rather than a read of the
 * reviewer's whole history.
 */
async function reviewDays(tx: Transaction, userId: string) {
  const days = await tx
    .select({
      day: sql<number>`(extract(epoch from days.day) * 1000)::float8`.mapWith(
        Number,
      ),
    })
    .from(sql`(
      with recursive walk as (
        (
          select date_trunc('day', ${reviewEvents.signedOffAt}, 'UTC') as day
          from ${reviewEvents}
          where ${reviewEvents.userId} = ${userId}
            and ${reviewEvents.invalidatedAt} is null
          order by ${reviewEvents.signedOffAt} desc
          limit 1
        )
        union all
        select earlier.day
        from walk
        cross join lateral (
          select date_trunc('day', ${reviewEvents.signedOffAt}, 'UTC') as day
          from ${reviewEvents}
          where ${reviewEvents.userId} = ${userId}
            and ${reviewEvents.invalidatedAt} is null
            and ${reviewEvents.signedOffAt} < walk.day
          order by ${reviewEvents.signedOffAt} desc
          limit 1
        ) earlier
      )
      select day from walk
      order by day desc
    ) as days`);
  return days.map(({ day }) => day);
}

/**
 * The newest active review of a reviewer, read at full precision. A review
 * carried over from before review events existed keeps its time here.
 */
function latestReviewSql(userId: string) {
  return sql`(
    select max(${reviewEvents.signedOffAt})
    from ${reviewEvents}
    where ${reviewEvents.userId} = ${userId}
      and ${reviewEvents.invalidatedAt} is null
  )`;
}

/**
 * The longest streak never shrinks: review days from before review events
 * existed are only partly carried over, so a recount can come up short.
 */
function longestStreakSql(computed: number) {
  return sql`greatest(${users.longestStreak}, ${computed})`;
}

/** Binds a list of sign-off ids as one array parameter. */
function idArray(ids: readonly string[]) {
  return sql`${sql.param([...ids])}::uuid[]`;
}

/**
 * Records the reviews behind newly written sign-offs and returns the
 * experience they earned.
 *
 * A review is one (semantic hash, signed-off time, duration) event, however
 * many units it was saved on; it earns the experience of the unit reviewed.
 * An event this reviewer already holds earns nothing again.
 */
async function recordReviews(
  tx: Transaction,
  userId: string,
  added: readonly string[],
) {
  if (added.length === 0) return 0;
  const complexity = signOffComplexity();
  const recorded = await tx
    .insert(reviewEvents)
    .select(
      tx
        .selectDistinctOn(
          [
            signOffs.signedOffAt,
            signOffs.semanticHash,
            signOffs.durationSeconds,
          ],
          {
            id: sql`gen_random_uuid()`.as("id"),
            userId: signOffs.userId,
            semanticHash: signOffs.semanticHash,
            signedOffAt: signOffs.signedOffAt,
            durationSeconds: signOffs.durationSeconds,
            complexity: sql<number>`${complexity}`.as("complexity"),
            experience: experienceSql(
              complexity,
              sql`${signOffs.durationSeconds}`,
            ).as("experience"),
            carriedOver: sql`false`.as("carriedOver"),
            invalidatedAt: sql`null::timestamptz`.as("invalidatedAt"),
          },
        )
        .from(signOffs)
        .where(
          and(
            sql`${signOffs.id} = any(${idArray(added)})`,
            eq(signOffs.userId, userId),
            isNull(signOffs.invalidatedAt),
            sql`${complexity} is not null`,
          ),
        )
        .orderBy(
          signOffs.signedOffAt,
          signOffs.semanticHash,
          signOffs.durationSeconds,
          sql`${complexity} desc`,
        ),
    )
    .onConflictDoUpdate({
      target: [
        reviewEvents.userId,
        reviewEvents.signedOffAt,
        reviewEvents.semanticHash,
        reviewEvents.durationSeconds,
      ],
      set: { invalidatedAt: null },
      setWhere: isNotNull(reviewEvents.invalidatedAt),
    })
    .returning({ experience: reviewEvents.experience });
  return recorded.reduce((total, { experience }) => total + experience, 0);
}

/**
 * Takes back the reviews behind invalidated sign-offs and returns the
 * experience they had earned.
 *
 * A review stays while any of the reviewer's active sign-offs still carries
 * it, such as the same review saved on another snapshot. Sign-off rows deleted
 * with a pruned snapshot never reach this path, so retention cannot take a
 * review back.
 */
async function withdrawReviews(
  tx: Transaction,
  userId: string,
  removed: readonly string[],
) {
  if (removed.length === 0) return 0;
  const withdrawn = await tx
    .update(reviewEvents)
    .set({ invalidatedAt: sql`now()` })
    .from(signOffs)
    .where(
      and(
        sql`${signOffs.id} = any(${idArray(removed)})`,
        eq(reviewEvents.userId, userId),
        isNull(reviewEvents.invalidatedAt),
        sql`not ${reviewEvents.carriedOver}`,
        eq(reviewEvents.signedOffAt, signOffs.signedOffAt),
        eq(reviewEvents.semanticHash, signOffs.semanticHash),
        eq(reviewEvents.durationSeconds, signOffs.durationSeconds),
        sql`not exists (
          select 1
          from ${signOffs} as carried
          where carried."userId" = ${userId}
            and carried."signedOffAt" = ${reviewEvents.signedOffAt}
            and carried."semanticHash" = ${reviewEvents.semanticHash}
            and carried."durationSeconds" = ${reviewEvents.durationSeconds}
            and carried."invalidatedAt" is null
        )`,
      ),
    )
    .returning({ experience: reviewEvents.experience });
  return withdrawn.reduce((total, { experience }) => total + experience, 0);
}

/** Sign-off rows one transaction made active or took back. */
interface SignOffChanges {
  added: Set<string>;
  removed: Set<string>;
}

/** Changes recorded by each open reviewStatsTransaction. */
const pendingChanges = new WeakMap<Transaction, SignOffChanges>();

/**
 * Records sign-off rows this transaction inserted (`added`) or invalidated
 * (`removed`), so the reviewer's statistics follow them before it commits.
 *
 * Removed ids must come from an update that only matched rows that were still
 * active, so a row two writers race to invalidate is counted once.
 */
export function recordSignOffChanges(
  tx: Transaction,
  changes: { added?: readonly string[]; removed?: readonly string[] },
) {
  const pending = pendingChanges.get(tx);
  if (!pending) {
    throw new Error(
      "Sign-off changes can only be recorded inside reviewStatsTransaction",
    );
  }
  for (const id of changes.added ?? []) pending.added.add(id);
  for (const id of changes.removed ?? []) pending.removed.add(id);
}

/**
 * Applies one transaction's sign-off changes to the reviewer's review events
 * and statistics.
 *
 * The per-reviewer lock is taken last, after every sign-off lock, so two of a
 * reviewer's transactions apply their changes one after the other and each
 * sees the rows the other committed. The current streak is rebuilt from the
 * review days rather than adjusted, because taking back a review can remove a
 * day.
 */
async function applySignOffChanges(
  tx: Transaction,
  userId: string,
  changes: SignOffChanges,
) {
  if (changes.added.size === 0 && changes.removed.size === 0) return;
  await tx.execute(
    sql`select pg_advisory_xact_lock(hashtext(${`review-stats:${userId}`}))`,
  );
  const lost = await withdrawReviews(tx, userId, [...changes.removed]);
  const gained = await recordReviews(tx, userId, [...changes.added]);
  const { currentStreak, longestStreak } = reviewStreaks(
    await reviewDays(tx, userId),
    startOfTodayUtc(),
  );
  await tx
    .update(users)
    .set({
      experiencePoints: sql`greatest(${users.experiencePoints} + ${gained - lost}, 0)`,
      currentStreak,
      longestStreak: longestStreakSql(longestStreak),
      lastReviewDate: latestReviewSql(userId),
    })
    .where(eq(users.id, userId));
}

/**
 * Runs a sign-off transaction and brings the reviewer's review events and
 * statistics up to date with the sign-off rows it recorded, before it commits.
 * Once it has, the merge checks that depend on those sign-offs follow.
 */
export async function reviewStatsTransaction<T>(
  db: Database,
  userId: string,
  work: (tx: Transaction) => Promise<T>,
) {
  const changes: SignOffChanges = { added: new Set(), removed: new Set() };
  const settled = await db.transaction(async (tx) => {
    pendingChanges.set(tx, changes);
    try {
      const result = await work(tx);
      await applySignOffChanges(tx, userId, changes);
      return result;
    } finally {
      pendingChanges.delete(tx);
    }
  });
  queueMergeChecksForSignOffs(db, [...changes.added, ...changes.removed]);
  return settled;
}

/** Whether PostgreSQL refused a transaction because of a concurrent update. */
function isSerializationFailure(error: unknown) {
  for (
    let current: unknown = error;
    current instanceof Error;
    current = current.cause
  ) {
    if ((current as Error & { code?: string }).code === "40001") return true;
  }
  return false;
}

/**
 * Recomputes a reviewer's statistics from their review events.
 *
 * Experience sums every active event, carried-over experience included, so
 * experience a reviewer earned before review events existed is kept, and the
 * days carried over with it keep the streaks they belonged to.
 *
 * Sign-off transactions keep the statistics current; this pass corrects any
 * drift between the stored totals and the events. It reads under one
 * repeatable-read snapshot and takes no lock a sign-off waits for: a sign-off
 * that updates the reviewer after that snapshot makes the write fail with a
 * serialization error, and the pass starts again.
 */
export async function recomputeReviewStats(db: Database, userId: string) {
  for (let attempt = 1; ; attempt++) {
    try {
      await db.transaction(
        async (tx) => {
          const [totals] = await tx
            .select({
              experiencePoints:
                sql<number>`coalesce(sum(${reviewEvents.experience}), 0)::int`.mapWith(
                  Number,
                ),
            })
            .from(reviewEvents)
            .where(
              and(
                eq(reviewEvents.userId, userId),
                isNull(reviewEvents.invalidatedAt),
              ),
            );
          const { currentStreak, longestStreak } = reviewStreaks(
            await reviewDays(tx, userId),
            startOfTodayUtc(),
          );
          await tx
            .update(users)
            .set({
              experiencePoints: totals?.experiencePoints ?? 0,
              currentStreak,
              longestStreak: longestStreakSql(longestStreak),
              lastReviewDate: latestReviewSql(userId),
              reviewStatsComputedAt: sql`transaction_timestamp()`,
            })
            .where(eq(users.id, userId));
        },
        { isolationLevel: "repeatable read" },
      );
      return;
    } catch (error) {
      if (attempt < 3 && isSerializationFailure(error)) continue;
      throw error;
    }
  }
}

/**
 * Recomputes every reviewer's statistics, least recently recomputed first,
 * until the deadline passes.
 */
export async function reconcileReviewStats(
  db: Database,
  { deadline }: { deadline: number },
) {
  const reviewers = await db
    .select({ id: users.id })
    .from(users)
    .where(
      or(
        isNotNull(users.lastReviewDate),
        gt(users.experiencePoints, 0),
        gt(users.currentStreak, 0),
        exists(
          db
            .select({ id: reviewEvents.id })
            .from(reviewEvents)
            .where(eq(reviewEvents.userId, users.id)),
        ),
      ),
    )
    .orderBy(sql`${users.reviewStatsComputedAt} asc nulls first`);
  let recomputed = 0;
  let failed = 0;
  for (const { id } of reviewers) {
    if (Date.now() >= deadline) break;
    try {
      await recomputeReviewStats(db, id);
      recomputed++;
    } catch (cause) {
      failed++;
      console.error("Review statistics could not be recomputed", {
        userId: id,
        cause,
      });
    }
  }
  return {
    recomputed,
    failed,
    remaining: reviewers.length - recomputed - failed,
  };
}

/**
 * Lifetime totals of a reviewer's active reviews. Carried-over events stand
 * for review days, not reviews: they count toward the days only.
 */
export async function lifetimeReviewTotals(
  db: Pick<Database, "select">,
  userId: string,
) {
  const [totals] = await db
    .select({
      reviews:
        sql<number>`(count(*) filter (where not ${reviewEvents.carriedOver}))::int`.mapWith(
          Number,
        ),
      reviewSeconds:
        sql<number>`coalesce(sum(${reviewEvents.durationSeconds}) filter (where not ${reviewEvents.carriedOver}), 0)::bigint`.mapWith(
          Number,
        ),
      reviewDays:
        sql<number>`count(distinct date_trunc('day', ${reviewEvents.signedOffAt}, 'UTC'))::int`.mapWith(
          Number,
        ),
    })
    .from(reviewEvents)
    .where(
      and(eq(reviewEvents.userId, userId), isNull(reviewEvents.invalidatedAt)),
    );
  return {
    reviews: totals?.reviews ?? 0,
    reviewSeconds: totals?.reviewSeconds ?? 0,
    reviewDays: totals?.reviewDays ?? 0,
  };
}
