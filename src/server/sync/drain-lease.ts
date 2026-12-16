import { and, eq, sql } from "drizzle-orm";
import { rateLimits } from "@/drizzle/schema";
import type { db as database } from "~/server/db";

type Database = typeof database;

/**
 * How long a drain owns its lease without renewing it. A drain renews it
 * before every pause, so this covers one sweep, one pause and a late
 * wake-up; a drain that died gives way to the next one after it.
 */
const LEASE_MINUTES = 5;

/**
 * A lease that lets one durable drain of a kind run at a time.
 *
 * The lease is a row of the expiring-key table the rate limiter uses, under
 * `key`: its count holds the generation of the drain that owns it, and
 * expired rows are pruned with the limiter's.
 */
export function drainLease(key: string) {
  return {
    key,
    /**
     * Takes the lease unless a live drain holds it, and returns the
     * generation that now owns it.
     */
    async claim(db: Database) {
      const generation = 1 + Math.floor(Math.random() * 2_147_483_646);
      const [claimed] = await db
        .insert(rateLimits)
        .values({
          key,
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
    },
    /** Extends the lease if this generation still owns it, reporting whether. */
    async renew(db: Database, generation: number) {
      const renewed = await db
        .update(rateLimits)
        .set({
          expiresAt: sql`now() + ${`${LEASE_MINUTES} minutes`}::interval`,
        })
        .where(and(eq(rateLimits.key, key), eq(rateLimits.count, generation)))
        .returning({ key: rateLimits.key });
      return renewed.length > 0;
    },
    /** Gives the lease up if this generation still owns it. */
    async release(db: Database, generation: number) {
      await db
        .delete(rateLimits)
        .where(and(eq(rateLimits.key, key), eq(rateLimits.count, generation)));
    },
  };
}
