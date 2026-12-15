import { and, eq, sql } from "drizzle-orm";
import { rateLimits } from "@/drizzle/schema";
import type { db as database } from "~/server/db";
import { pruneExpiredReviewSnapshots, type RetentionSweep } from "./retention";

type Database = typeof database;

/**
 * The key of the lease that lets one retention drain run at a time.
 *
 * The lease is a row of the expiring-key table the rate limiter uses: its
 * count holds the generation of the drain that owns it, and expired rows are
 * pruned with the limiter's.
 */
export const RETENTION_DRAIN_LEASE_KEY = "retention-drain";

/**
 * How long a drain owns the lease without renewing it. It renews it before
 * every pause, so this covers one sweep, one pause and a late wake-up; a
 * drain that died gives way to the next one after it.
 */
const LEASE_MINUTES = 5;

/** How long each sweep of a drain may run. */
export const RETENTION_DRAIN_SWEEP_MILLISECONDS = 20_000;

/** Picks the generation that identifies one drain's ownership of the lease. */
function newGeneration() {
  return 1 + Math.floor(Math.random() * 2_147_483_646);
}

/**
 * Takes the retention drain lease unless a live drain holds it, and returns
 * the generation that now owns it.
 */
export async function claimRetentionDrain(db: Database) {
  const generation = newGeneration();
  const [claimed] = await db
    .insert(rateLimits)
    .values({
      key: RETENTION_DRAIN_LEASE_KEY,
      count: generation,
      expiresAt: sql`now() + ${`${LEASE_MINUTES} minutes`}::interval`,
    })
    .onConflictDoUpdate({
      target: rateLimits.key,
      set: {
        count: sql`excluded.count`,
        expiresAt: sql`excluded."expiresAt"`,
      },
      setWhere: sql`${rateLimits.expiresAt} <= now()`,
    })
    .returning({ generation: rateLimits.count });
  return claimed?.generation;
}

/** Extends the lease if this generation still owns it, reporting whether. */
export async function renewRetentionDrain(db: Database, generation: number) {
  const renewed = await db
    .update(rateLimits)
    .set({
      expiresAt: sql`now() + ${`${LEASE_MINUTES} minutes`}::interval`,
    })
    .where(
      and(
        eq(rateLimits.key, RETENTION_DRAIN_LEASE_KEY),
        eq(rateLimits.count, generation),
      ),
    )
    .returning({ key: rateLimits.key });
  return renewed.length > 0;
}

/** Gives the lease up if this generation still owns it. */
export async function releaseRetentionDrain(db: Database, generation: number) {
  await db
    .delete(rateLimits)
    .where(
      and(
        eq(rateLimits.key, RETENTION_DRAIN_LEASE_KEY),
        eq(rateLimits.count, generation),
      ),
    );
}

/**
 * Runs one sweep of a retention drain and reports whether the drain should
 * sweep again after its pause.
 *
 * A drain that lost its lease to a newer one stops without sweeping. Once a
 * sweep leaves nothing behind, or on the drain's last sweep, the lease is
 * given up, so the next sweep that ends with work left starts a new drain.
 */
export async function sweepForRetentionDrain(
  db: Database,
  generation: number,
  { last }: { last: boolean },
): Promise<RetentionSweep> {
  if (!(await renewRetentionDrain(db, generation))) {
    return { deleted: 0, more: false };
  }
  const sweep = await pruneExpiredReviewSnapshots(
    db,
    undefined,
    Date.now() + RETENTION_DRAIN_SWEEP_MILLISECONDS,
  );
  if (sweep.more && !last && (await renewRetentionDrain(db, generation))) {
    return sweep;
  }
  await releaseRetentionDrain(db, generation);
  return { ...sweep, more: false };
}
