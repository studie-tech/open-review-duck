import "server-only";

import { start } from "workflow/api";
import type { db as database } from "~/server/db";
import {
  claimOrphanDrain,
  releaseOrphanDrain,
} from "~/server/storage/orphan-drain";
import { pruneAllOrphanSourceBlobs } from "~/server/storage/source-blobs";
import { orphanDrainWorkflow } from "./orphan-drain";

type Database = typeof database;

/**
 * Starts the durable orphan drain unless one is already running, and reports
 * whether this call started it. A drain that cannot be started gives its
 * lease back, so the next sweep tries again.
 */
export async function startOrphanDrain(db: Database) {
  const generation = await claimOrphanDrain(db);
  if (generation === undefined) return false;
  try {
    await start(orphanDrainWorkflow, [generation]);
    return true;
  } catch (cause) {
    await releaseOrphanDrain(db, generation);
    throw cause;
  }
}

/**
 * Deletes unreferenced source objects for a bounded time, and hands any it
 * leaves behind to the orphan drain.
 */
export async function pruneOrphanSourceBlobsAndDrain(db: Database) {
  const sweep = await pruneAllOrphanSourceBlobs(db);
  if (sweep.more) {
    try {
      await startOrphanDrain(db);
    } catch (cause) {
      // The next maintenance run that leaves orphans behind tries again.
      console.error("The orphan source drain could not start", {
        name: cause instanceof Error ? cause.name : "UnknownError",
      });
    }
  }
  return sweep;
}
