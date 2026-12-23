import { sleep } from "workflow";

/**
 * The most sweeps one drain runs. A drain that reaches it stops, and the
 * next maintenance run that leaves orphans behind starts a fresh one, which
 * keeps each drain's durable history bounded.
 */
export const ORPHAN_DRAIN_MAX_SWEEPS = 360;

/** The pause between two sweeps of a drain. */
const PAUSE = "1m";

/**
 * Deletes a backlog of unreferenced source objects that one maintenance run
 * cannot clear: one sweep, a pause, and again, until a sweep leaves nothing
 * behind or the drain reaches its last sweep.
 *
 * At most one drain runs at a time; `generation` identifies the lease this
 * one owns.
 */
export async function orphanDrainWorkflow(generation: number) {
  "use workflow";
  let deleted = 0;
  for (let sweep = 1; sweep <= ORPHAN_DRAIN_MAX_SWEEPS; sweep++) {
    const result = await sweepOrphanBacklog(
      generation,
      sweep === ORPHAN_DRAIN_MAX_SWEEPS,
    );
    deleted += result.deleted;
    if (!result.more) return { sweeps: sweep, deleted };
    await sleep(PAUSE);
  }
  return { sweeps: ORPHAN_DRAIN_MAX_SWEEPS, deleted };
}

/** Runs one bounded sweep while this drain still owns the lease. */
async function sweepOrphanBacklog(generation: number, last: boolean) {
  "use step";
  const [{ db }, { sweepForOrphanDrain }] = await Promise.all([
    import("~/server/db"),
    import("~/server/storage/orphan-drain"),
  ]);
  return sweepForOrphanDrain(db, generation, { last });
}
