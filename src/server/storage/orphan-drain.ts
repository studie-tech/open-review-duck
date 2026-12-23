import type { db as database } from "~/server/db";
import { drainLease } from "~/server/sync/drain-lease";
import {
  type OrphanSourceSweep,
  pruneAllOrphanSourceBlobs,
} from "./source-blobs";

type Database = typeof database;

/**
 * The key of the lease that lets one orphan source drain run at a time; see
 * {@link drainLease}.
 */
export const ORPHAN_DRAIN_LEASE_KEY = "orphan-source-drain";

const lease = drainLease(ORPHAN_DRAIN_LEASE_KEY);

/** How long each sweep of a drain may run. */
export const ORPHAN_DRAIN_SWEEP_MILLISECONDS = 20_000;

/**
 * Takes the orphan drain lease unless a live drain holds it, and returns the
 * generation that now owns it.
 */
export function claimOrphanDrain(db: Database) {
  return lease.claim(db);
}

/** Gives the lease up if this generation still owns it. */
export function releaseOrphanDrain(db: Database, generation: number) {
  return lease.release(db, generation);
}

/**
 * Runs one sweep of an orphan drain and reports whether the drain should
 * sweep again after its pause.
 *
 * A drain that lost its lease to a newer one stops without sweeping. Once a
 * sweep leaves nothing behind, or on the drain's last sweep, the lease is
 * given up, so the next sweep that ends with work left starts a new drain.
 */
export async function sweepForOrphanDrain(
  db: Database,
  generation: number,
  { last }: { last: boolean },
): Promise<OrphanSourceSweep> {
  if (!(await lease.renew(db, generation))) return { deleted: 0, more: false };
  const sweep = await pruneAllOrphanSourceBlobs(
    db,
    undefined,
    ORPHAN_DRAIN_SWEEP_MILLISECONDS,
  );
  if (sweep.more && !last && (await lease.renew(db, generation))) return sweep;
  await releaseOrphanDrain(db, generation);
  return { ...sweep, more: false };
}
