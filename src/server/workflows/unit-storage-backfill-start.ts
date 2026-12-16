import "server-only";

import { sql } from "drizzle-orm";
import { start } from "workflow/api";
import { rateLimits, reviewSnapshots } from "@/drizzle/schema";
import type { db as database } from "~/server/db";
import {
  backfillUnitStorage,
  UNIT_STORAGE_BACKFILL_PHASES,
  unitStorageBackfillLease,
} from "~/server/sync/unit-storage-backfill";
import { unitStorageBackfillWorkflow } from "./unit-storage-backfill";

type Database = typeof database;

/**
 * Runs one sweep of every part of the unit storage backfill until the
 * deadline, unless a backfill is already running, and hands any work it
 * leaves behind to the durable backfill workflow, which continues under the
 * same lease.
 */
export async function backfillUnitStorageAndContinue(
  db: Database,
  deadline: number,
) {
  const generation = await unitStorageBackfillLease.claim(db);
  if (generation === undefined) return { running: true };
  let continuing = false;
  try {
    const sweep = await backfillUnitStorage(db, deadline, {
      phases: UNIT_STORAGE_BACKFILL_PHASES,
      leaseGeneration: generation,
    });
    if (sweep.more && (await unitStorageBackfillLease.renew(db, generation))) {
      try {
        await start(unitStorageBackfillWorkflow, [generation]);
        continuing = true;
      } catch (cause) {
        // The lease is given up below, so the next run tries again.
        console.error("The unit storage backfill could not continue", {
          name: cause instanceof Error ? cause.name : "UnknownError",
        });
      }
    }
    return { ...sweep, continuing };
  } finally {
    if (!continuing) await unitStorageBackfillLease.release(db, generation);
  }
}

/**
 * How long one start of the durable backfill after a sync keeps later syncs
 * from looking again. Snapshots the backfill set aside still wait for it, so
 * without this every sync would start a backfill that finds nothing to do.
 */
const START_INTERVAL = "30 minutes";

/**
 * Starts the durable unit storage backfill when snapshots still wait for it,
 * at most once per {@link START_INTERVAL} and never while a backfill runs.
 *
 * Syncs call this so a backlog drains without waiting for the nightly
 * maintenance run. It does no backfill work itself, and reports whether it
 * started one.
 */
export async function startUnitStorageBackfill(db: Database) {
  const [turn] = await db
    .insert(rateLimits)
    .values({
      key: "unit-storage-backfill:start",
      count: 1,
      expiresAt: sql`now() + ${START_INTERVAL}::interval`,
    })
    .onConflictDoUpdate({
      target: rateLimits.key,
      set: { count: sql`1`, expiresAt: sql`excluded."expiresAt"` },
      setWhere: sql`${rateLimits.expiresAt} <= now()`,
    })
    .returning({ key: rateLimits.key });
  if (!turn) return false;
  const [waiting] = await db
    .select({ id: reviewSnapshots.id })
    .from(reviewSnapshots)
    .where(sql`${reviewSnapshots.unitStorage} = 1`)
    .limit(1);
  if (!waiting) return false;
  const generation = await unitStorageBackfillLease.claim(db);
  if (generation === undefined) return false;
  try {
    await start(unitStorageBackfillWorkflow, [generation]);
    return true;
  } catch (cause) {
    await unitStorageBackfillLease.release(db, generation);
    throw cause;
  }
}

/** Starts the backfill like {@link startUnitStorageBackfill}, logging instead of throwing. */
export async function startUnitStorageBackfillQuietly(db: Database) {
  try {
    return await startUnitStorageBackfill(db);
  } catch (cause) {
    console.error("The unit storage backfill could not start", {
      name: cause instanceof Error ? cause.name : "UnknownError",
    });
    return false;
  }
}
