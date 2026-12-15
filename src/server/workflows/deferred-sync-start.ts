import { sleep } from "workflow";

export type DeferredSyncKind = "sync_pull_request" | "sync_repository_branch";

/**
 * How often one waiting run may be pushed back before it starts regardless.
 *
 * Each push is bounded by the longest wait already, so this only caps the
 * durable event history of a run that keeps being pushed back.
 */
const MAX_WAKES = 100;

/**
 * Starts one waiting synchronization once its subject has stopped moving.
 *
 * The run's start time lives on its row, where every later request pushes it
 * back, so this sleeps, rereads it, and sleeps again until it has passed. A
 * reviewer who asks for the run starts it directly; this then finds it no
 * longer waiting and ends.
 */
export async function deferredSyncStartWorkflow(
  kind: DeferredSyncKind,
  runId: string,
) {
  "use workflow";
  for (let wake = 0; wake < MAX_WAKES; wake++) {
    const next = await startDeferredSyncWhenDue(kind, runId, false);
    if (next.wakeAt === undefined) return next;
    await sleep(new Date(next.wakeAt));
  }
  return startDeferredSyncWhenDue(kind, runId, true);
}

/** Starts the run if its time has come, or reports when to look again. */
async function startDeferredSyncWhenDue(
  kind: DeferredSyncKind,
  runId: string,
  regardless: boolean,
) {
  "use step";
  const [{ db }, { startDeferredSyncIfDue }] = await Promise.all([
    import("~/server/db"),
    import("./service"),
  ]);
  return startDeferredSyncIfDue(db, { kind, runId, regardless });
}
