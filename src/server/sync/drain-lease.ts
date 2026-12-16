import { and, eq, sql } from "drizzle-orm";
import { rateLimits } from "@/drizzle/schema";
import type { db as database } from "~/server/db";

type Database = typeof database;
type Transaction = Parameters<Parameters<Database["transaction"]>[0]>[0];

/**
 * How long a drain owns its lease without renewing it. A drain renews it
 * before every pause, so this covers one sweep, one pause and a late
 * wake-up; a drain that died gives way to the next one after it.
 */
const LEASE_MINUTES = 5;

/**
 * How many generations one format of a drain has; the format is the
 * generation divided by it.
 */
const GENERATIONS_PER_FORMAT = 1_048_576;

/**
 * A lease that lets one durable drain of a kind run at a time.
 *
 * The lease is a row of the expiring-key table the rate limiter uses, under
 * `key`: its count holds the generation of the drain that owns it, and
 * expired rows are pruned with the limiter's.
 *
 * A drain whose code changes what it writes passes a `format`, raised with
 * every such change, up to 2,047. The format is part of the generation, and
 * a drain of a newer format takes the lease from a live one of an older
 * format, whose next renewal then fails and stops it. Without a format, only
 * an expired lease is taken over. A drain that writes under the lease holds
 * it in each of its transactions, so the lease cannot be taken while one is
 * open and none commits once it has been.
 */
export function drainLease(key: string, { format }: { format?: number } = {}) {
  return {
    key,
    /**
     * Takes the lease unless a live drain of the same or a newer format
     * holds it, and returns the generation that now owns it.
     */
    async claim(db: Database) {
      const generation =
        format === undefined
          ? 1 + Math.floor(Math.random() * 2_147_483_646)
          : format * GENERATIONS_PER_FORMAT +
            1 +
            Math.floor(Math.random() * (GENERATIONS_PER_FORMAT - 2));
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
          setWhere:
            format === undefined
              ? sql`${rateLimits.expiresAt} <= now()`
              : sql`${rateLimits.expiresAt} <= now()
                  or ${rateLimits.count} / ${GENERATIONS_PER_FORMAT} < ${format}`,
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
    /**
     * Holds the lease until the transaction ends, so no claim takes it
     * meanwhile, and reports whether this generation still owns it.
     */
    async hold(tx: Transaction, generation: number) {
      const held = await tx
        .select({ key: rateLimits.key })
        .from(rateLimits)
        .where(and(eq(rateLimits.key, key), eq(rateLimits.count, generation)))
        .for("share");
      return held.length > 0;
    },
    /** Gives the lease up if this generation still owns it. */
    async release(db: Database, generation: number) {
      await db
        .delete(rateLimits)
        .where(and(eq(rateLimits.key, key), eq(rateLimits.count, generation)));
    },
  };
}
