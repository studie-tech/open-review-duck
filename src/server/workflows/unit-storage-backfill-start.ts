import "server-only";

import { start } from "workflow/api";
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
