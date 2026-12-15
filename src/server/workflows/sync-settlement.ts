import "server-only";

import {
  and,
  asc,
  eq,
  gt,
  inArray,
  isNotNull,
  isNull,
  lte,
  ne,
  notInArray,
  or,
} from "drizzle-orm";
import { repositories, syncRuns, workflowRuns } from "@/drizzle/schema";
import type { db as database } from "~/server/db";
import type { reconcileRepositoryIntake } from "~/server/providers/intake";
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

/** How many repositories one maintenance job pass catches up at most. */
const DUE_REPOSITORIES_PER_PASS = 25;

/** What maintaining a repository did, and the intake it ran if any. */
interface RepositoryMaintenance {
  maintained: boolean;
  intake?: Awaited<ReturnType<typeof reconcileRepositoryIntake>>;
}

/**
 * Finishes everything a pull-request run owes once it has ended, however it
 * ended: completed, failed, recovered, cancelled, or never started.
 *
 * The follow-up run that pushes during it asked for is opened first; a
 * failure there is thrown so a durable step retries it. Only the pushes'
 * newer head is followed up, so a cancelled run is not restarted; its
 * follow-up waits like an automatic one. Maintenance left for later is
 * marked due before, so a follow-up that fails to open cannot lose it.
 *
 * Repository-wide maintenance walks the whole repository and lists its open
 * pull requests at the provider. Only a run's own workflow performs it; an
 * ending elsewhere (recovery, a cancel, a start that failed) happens inside
 * a request or a bounded job, so it marks the repository instead and the
 * next run to end, intake pass, or maintenance job catches up.
 */
export async function settleEndedPullRequestSync(
  db: Database,
  syncId: string,
  options: { maintain: "now" | "later" },
) {
  const run = await db.query.syncRuns.findFirst({
    columns: { id: true, repositoryId: true, workspaceId: true },
    where: eq(syncRuns.id, syncId),
  });
  if (!run) return;
  if (options.maintain === "later") {
    await markRepositoryMaintenanceDue(db, run.repositoryId);
  }
  await startPullRequestSyncFollowUp(db, run.id);
  if (options.maintain === "now") {
    await maintainRepositoryAfterSync(db, run);
  }
}

/** Records that a repository's retention and intake are owed. */
async function markRepositoryMaintenanceDue(
  db: Database,
  repositoryId: string,
) {
  await db
    .update(repositories)
    .set({ syncMaintenanceDueAt: new Date() })
    .where(eq(repositories.id, repositoryId));
}

/**
 * Retires expired snapshots and continues automatic intake for a repository
 * once its last run in flight has ended, within the deadline if one is given.
 *
 * Both walk the whole repository. While another run is starting or analyzing
 * they are left to it: it ends through its own workflow, which maintains, or
 * elsewhere, which marks the repository due. A run waiting for its pull
 * request to settle is not in flight; a retried run is, from its latest
 * attempt. Reports whether maintenance ran, and the intake it ran.
 */
export async function maintainRepositoryAfterSync(
  db: Database,
  run: { id?: string; repositoryId: string; workspaceId: string },
  options: { deadline?: number } = {},
): Promise<RepositoryMaintenance> {
  const startedAt = new Date();
  const recent = new Date(startedAt.getTime() - MAINTENANCE_IN_FLIGHT_MS);
  const [other] = await db
    .select({ id: syncRuns.id })
    .from(syncRuns)
    .leftJoin(workflowRuns, eq(syncRuns.workflowRunId, workflowRuns.id))
    .where(
      and(
        eq(syncRuns.repositoryId, run.repositoryId),
        run.id ? ne(syncRuns.id, run.id) : undefined,
        inArray(syncRuns.status, ["queued", "running"]),
        isNull(syncRuns.deferredUntil),
        or(
          gt(syncRuns.createdAt, recent),
          gt(syncRuns.startedAt, recent),
          // Each attempt of the run's workflow records when it started.
          gt(workflowRuns.startedAt, recent),
        ),
      ),
    )
    .limit(1);
  if (other) return { maintained: false };
  await cleanupPullRequestSources(db, run.repositoryId, options.deadline);
  // Out of time, retention may have stopped early and intake would list the
  // provider past the deadline: the mark stays for the next catch-up.
  if (options.deadline !== undefined && Date.now() >= options.deadline) {
    return { maintained: false };
  }
  let intake: RepositoryMaintenance["intake"];
  try {
    const { reconcileRepositoryIntake } = await import(
      "~/server/providers/intake"
    );
    intake = await reconcileRepositoryIntake(db, {
      workspaceId: run.workspaceId,
      repositoryId: run.repositoryId,
      force: true,
      retryFailed: false,
    });
  } catch {
    // Intake stores a safe diagnostic on the repository. A follow-up failure
    // must not change the outcome of the run that just ended.
  }
  // A mark made while this ran is left for the next catch-up.
  await db
    .update(repositories)
    .set({ syncMaintenanceDueAt: null })
    .where(
      and(
        eq(repositories.id, run.repositoryId),
        lte(repositories.syncMaintenanceDueAt, startedAt),
      ),
    );
  return { maintained: true, intake };
}

/**
 * Catches up repositories whose maintenance an ending outside a workflow
 * left due, oldest mark first, until the deadline. A repository a run in
 * flight still holds is passed over for the next one. Reports how many it
 * maintained.
 */
export async function maintainDueRepositories(
  db: Database,
  options: { deadline: number },
) {
  let maintained = 0;
  const visited: string[] = [];
  while (maintained < DUE_REPOSITORIES_PER_PASS) {
    const due = await db
      .select({
        repositoryId: repositories.id,
        workspaceId: repositories.workspaceId,
      })
      .from(repositories)
      .where(
        and(
          isNotNull(repositories.syncMaintenanceDueAt),
          visited.length > 0 ? notInArray(repositories.id, visited) : undefined,
        ),
      )
      .orderBy(asc(repositories.syncMaintenanceDueAt), asc(repositories.id))
      .limit(DUE_REPOSITORIES_PER_PASS);
    for (const repository of due) {
      if (Date.now() >= options.deadline) return maintained;
      visited.push(repository.repositoryId);
      const result = await maintainRepositoryAfterSync(db, repository, options);
      if (result.maintained) maintained += 1;
      if (maintained >= DUE_REPOSITORIES_PER_PASS) break;
    }
    if (due.length < DUE_REPOSITORIES_PER_PASS) break;
  }
  return maintained;
}
