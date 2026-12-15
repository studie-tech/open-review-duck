import "server-only";

import { start } from "workflow/api";
import type { db as database } from "~/server/db";
import { pruneExpiredReviewSnapshots } from "~/server/sync/retention";
import {
  claimRetentionDrain,
  releaseRetentionDrain,
} from "~/server/sync/retention-drain";
import { retentionDrainWorkflow } from "./retention-drain";

type Database = typeof database;

/**
 * Starts the durable retention drain unless one is already running, and
 * reports whether this call started it. A drain that cannot be started gives
 * its lease back, so the next sweep tries again.
 */
export async function startRetentionDrain(db: Database) {
  const generation = await claimRetentionDrain(db);
  if (generation === undefined) return false;
  try {
    await start(retentionDrainWorkflow, [generation]);
    return true;
  } catch (cause) {
    await releaseRetentionDrain(db, generation);
    throw cause;
  }
}

/**
 * Sweeps expired snapshots like `pruneExpiredReviewSnapshots`, and hands any
 * work the sweep leaves behind to the retention drain.
 */
export async function pruneReviewSnapshotsAndDrain(
  db: Database,
  repositoryId?: string,
  deadline?: number,
) {
  const sweep = await pruneExpiredReviewSnapshots(db, repositoryId, deadline);
  if (sweep.more) {
    try {
      await startRetentionDrain(db);
    } catch (cause) {
      // The next sweep that leaves work behind tries again.
      console.error("The retention drain could not start", {
        name: cause instanceof Error ? cause.name : "UnknownError",
      });
    }
  }
  return sweep;
}
