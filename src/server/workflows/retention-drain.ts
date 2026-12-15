import { sleep } from "workflow";

/**
 * The most sweeps one drain runs, about a day of sweeps and pauses. A drain
 * that reaches it stops, and the next sweep that leaves work behind starts a
 * fresh one, which keeps each drain's durable history bounded.
 */
export const RETENTION_DRAIN_MAX_SWEEPS = 720;

/** The pause between two sweeps of a drain. */
const PAUSE = "2m";

/**
 * Deletes a retention backlog that the sweeps after synchronizations and the
 * nightly maintenance run cannot keep up with: one sweep, a pause, and again,
 * until a sweep leaves nothing behind or the drain reaches its last sweep.
 *
 * At most one drain runs at a time; `generation` identifies the lease this
 * one owns.
 */
export async function retentionDrainWorkflow(generation: number) {
  "use workflow";
  let deleted = 0;
  for (let sweep = 1; sweep <= RETENTION_DRAIN_MAX_SWEEPS; sweep++) {
    const result = await sweepRetentionBacklog(
      generation,
      sweep === RETENTION_DRAIN_MAX_SWEEPS,
    );
    deleted += result.deleted;
    if (!result.more) return { sweeps: sweep, deleted };
    await sleep(PAUSE);
  }
  return { sweeps: RETENTION_DRAIN_MAX_SWEEPS, deleted };
}

/** Runs one bounded sweep while this drain still owns the lease. */
async function sweepRetentionBacklog(generation: number, last: boolean) {
  "use step";
  const [{ db }, { sweepForRetentionDrain }] = await Promise.all([
    import("~/server/db"),
    import("~/server/sync/retention-drain"),
  ]);
  return sweepForRetentionDrain(db, generation, { last });
}
