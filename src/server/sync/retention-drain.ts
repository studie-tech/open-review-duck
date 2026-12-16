import type { db as database } from "~/server/db";
import { drainLease } from "./drain-lease";
import { pruneExpiredReviewSnapshots, type RetentionSweep } from "./retention";

type Database = typeof database;

/**
 * The key of the lease that lets one retention drain run at a time; see
 * {@link drainLease}.
 */
export const RETENTION_DRAIN_LEASE_KEY = "retention-drain";

const lease = drainLease(RETENTION_DRAIN_LEASE_KEY);

/** How long each sweep of a drain may run. */
export const RETENTION_DRAIN_SWEEP_MILLISECONDS = 20_000;

/**
 * Takes the retention drain lease unless a live drain holds it, and returns
 * the generation that now owns it.
 */
export function claimRetentionDrain(db: Database) {
  return lease.claim(db);
}

/** Extends the lease if this generation still owns it, reporting whether. */
export function renewRetentionDrain(db: Database, generation: number) {
  return lease.renew(db, generation);
}

/** Gives the lease up if this generation still owns it. */
export function releaseRetentionDrain(db: Database, generation: number) {
  return lease.release(db, generation);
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
