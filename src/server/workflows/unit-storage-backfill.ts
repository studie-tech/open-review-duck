import { sleep } from "workflow";

/**
 * The most sweeps one backfill runs, about a day of sweeps and pauses. A
 * backfill that reaches it stops, and the next maintenance run that leaves
 * work behind starts a fresh one, which keeps each run's durable history
 * bounded.
 */
export const UNIT_STORAGE_BACKFILL_MAX_SWEEPS = 1_440;

/** The pause between two sweeps of a backfill. */
const PAUSE = "30s";

/**
 * Stores the snapshots that only have unit rows as unit versions, and their
 * dependency rows as graphs, without waiting for the nightly maintenance run:
 * one sweep, a pause, and again, until a sweep leaves nothing behind or the
 * backfill reaches its last sweep.
 *
 * At most one backfill runs at a time; `generation` identifies the lease
 * this one owns.
 */
export async function unitStorageBackfillWorkflow(generation: number) {
  "use workflow";
  let snapshots = 0;
  let graphs = 0;
  for (let sweep = 1; sweep <= UNIT_STORAGE_BACKFILL_MAX_SWEEPS; sweep++) {
    const result = await sweepUnitStorageBackfill(
      generation,
      sweep === UNIT_STORAGE_BACKFILL_MAX_SWEEPS,
    );
    snapshots += result.snapshots;
    graphs += result.graphs;
    if (!result.more) return { sweeps: sweep, snapshots, graphs };
    await sleep(PAUSE);
  }
  return { sweeps: UNIT_STORAGE_BACKFILL_MAX_SWEEPS, snapshots, graphs };
}

/** Runs one bounded sweep while this backfill still owns the lease. */
async function sweepUnitStorageBackfill(generation: number, last: boolean) {
  "use step";
  const [{ db }, { sweepForUnitStorageBackfill }] = await Promise.all([
    import("~/server/db"),
    import("~/server/sync/unit-storage-backfill"),
  ]);
  return sweepForUnitStorageBackfill(db, generation, { last });
}
