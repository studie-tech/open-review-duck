import "server-only";

import { and, eq, gt, inArray, isNull, ne, or } from "drizzle-orm";
import { syncRuns } from "@/drizzle/schema";
import type { db as database } from "~/server/db";
import { cleanupPullRequestSources } from "~/server/sync/service";
import { startPullRequestSyncFollowUp } from "./service";

type Database = typeof database;

/**
 * How long a run counts as in flight for repository maintenance.
 *
 * One attempt runs inside one invocation of at most thirty minutes. A run
 * neither created nor started within this may be stuck without anything
 * having noticed yet, and it must not hold maintenance back until recovery
 * ends it; when it does end, it maintains the repository once more.
 */
export const MAINTENANCE_IN_FLIGHT_MS = 35 * 60_000;

/**
 * Finishes everything a pull-request run owes once it has ended, however it
 * ended: completed, failed, recovered, cancelled, or never started.
 *
 * The follow-up run that pushes during it asked for is opened first; a
 * failure there is thrown so a durable step retries it. Repository-wide
 * maintenance follows.
 */
export async function settleEndedPullRequestSync(db: Database, syncId: string) {
  const run = await db.query.syncRuns.findFirst({
    columns: { id: true, repositoryId: true, workspaceId: true },
    where: eq(syncRuns.id, syncId),
  });
  if (!run) return;
  await startPullRequestSyncFollowUp(db, run.id);
  await maintainRepositoryAfterSync(db, run);
}

/**
 * Retires expired snapshots and continues automatic intake for a repository
 * once its last run in flight has ended.
 *
 * Both walk the whole repository. While another run is starting or analyzing
 * they are left to it: every ending, by any path, settles through here, so
 * the last one to end does them. A run waiting for its pull request to settle
 * is not in flight. Reports whether maintenance ran.
 */
export async function maintainRepositoryAfterSync(
  db: Database,
  run: { id: string; repositoryId: string; workspaceId: string },
) {
  const recent = new Date(Date.now() - MAINTENANCE_IN_FLIGHT_MS);
  const other = await db.query.syncRuns.findFirst({
    columns: { id: true },
    where: and(
      eq(syncRuns.repositoryId, run.repositoryId),
      ne(syncRuns.id, run.id),
      inArray(syncRuns.status, ["queued", "running"]),
      isNull(syncRuns.deferredUntil),
      or(gt(syncRuns.createdAt, recent), gt(syncRuns.startedAt, recent)),
    ),
  });
  if (other) return false;
  await cleanupPullRequestSources(db, run.repositoryId);
  try {
    const { reconcileRepositoryIntake } = await import(
      "~/server/providers/intake"
    );
    await reconcileRepositoryIntake(db, {
      workspaceId: run.workspaceId,
      repositoryId: run.repositoryId,
      force: true,
      retryFailed: false,
    });
  } catch {
    // Intake stores a safe diagnostic on the repository. A follow-up failure
    // must not change the outcome of the run that just ended.
  }
  return true;
}
