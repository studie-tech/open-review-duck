import "server-only";

import {
  and,
  asc,
  desc,
  eq,
  inArray,
  isNull,
  lt,
  ne,
  or,
  sql,
} from "drizzle-orm";
import {
  pullRequests,
  repositories,
  reviewQueueItems,
  syncRuns,
} from "@/drizzle/schema";
import { mapWithLimit } from "~/lib/concurrency";
import type { db as database } from "~/server/db";
import { isLocalDeployment } from "~/server/deployment";
import { assignPullRequestToQueue } from "~/server/review/queue";
import { queueForTeam } from "~/server/review/shared-queue";
import { pullRequestsMissingSnapshotSources } from "~/server/storage/snapshot-sources";
import { SYNC_QUIET_PERIOD_MS } from "~/server/sync/coalescing";
import {
  reopenPendingFollowUps,
  startPullRequestSync,
  startPullRequestSyncFollowUp,
} from "../workflows/service";
import { maintainRepositoryAfterSync } from "../workflows/sync-settlement";
import { providerConnectionErrorMessage } from "./connection-error";
import { type ConnectionAccess, connectionAccess } from "./credentials";
import {
  automaticSyncSlots,
  shouldRetryFailedAutomaticSync,
  supportsAssignedIntake,
} from "./intake-policy";
import { refreshRepositoryPullRequestStates } from "./pull-request-state";

type Database = typeof database;
type Repository = typeof repositories.$inferSelect;

const AUTOMATIC_RECONCILIATION_INTERVAL_MS = 5 * 60_000;
const MAX_REPOSITORIES_PER_PASS = 10;
// Repository passes are independent, so a few run together to keep the
// workspace reconciliation short without flooding the provider.
const REPOSITORY_PASS_CONCURRENCY = 3;

/**
 * Reports whether intake picking up a pull request continues the automatic
 * runs just before it.
 *
 * A pull request whose last automatic run ended within the quiet period is
 * still moving. Starting it at once would analyze it again without waiting,
 * so the run waits and counts as the next follow-up in the chain.
 */
export function continuesAutomaticChain(
  latest:
    | {
        completedAt: Date | null;
        reviewerRequestedAt: Date | null;
        followUpCount: number | null;
      }
    | undefined,
  now: Date,
) {
  if (!latest?.completedAt || latest.reviewerRequestedAt) return undefined;
  if (now.getTime() - latest.completedAt.getTime() >= SYNC_QUIET_PERIOD_MS) {
    return undefined;
  }
  return { followUpCount: (latest.followUpCount ?? 0) + 1 };
}

/** Reconciles one repository's configured PR intake policy. */
export async function reconcileRepositoryIntake(
  db: Database,
  input: {
    workspaceId: string;
    repositoryId: string;
    force?: boolean;
    retryFailed?: boolean;
    /**
     * Someone asked for this check by hand: changed pull requests start at
     * once instead of waiting for the automatic runs before them to settle.
     */
    checkNow?: boolean;
  },
) {
  const repository = await db.query.repositories.findFirst({
    where: and(
      eq(repositories.id, input.repositoryId),
      eq(repositories.workspaceId, input.workspaceId),
    ),
  });
  if (!repository) throw new Error("Repository not found");
  return reconcileIntakeForRepository(
    db,
    repository,
    connectionAccess(db, repository.connectionId),
    input,
  );
}

/** Reconciles intake for a repository row and connection the caller already holds. */
async function reconcileIntakeForRepository(
  db: Database,
  repository: Repository,
  access: ConnectionAccess,
  options: { force?: boolean; retryFailed?: boolean; checkNow?: boolean },
) {
  if (repository.reviewIntakeMode === "manual") {
    return {
      mode: "manual" as const,
      considered: 0,
      queued: 0,
      alreadyCurrent: 0,
      deferred: 0,
      failed: 0,
      skipped: true,
    };
  }

  const now = new Date();
  if (!options.force) {
    const dueBefore = new Date(
      now.getTime() - AUTOMATIC_RECONCILIATION_INTERVAL_MS,
    );
    const [claimed] = await db
      .update(repositories)
      .set({ intakeLastAttemptAt: now })
      .where(
        and(
          eq(repositories.id, repository.id),
          ne(repositories.reviewIntakeMode, "manual"),
          or(
            isNull(repositories.intakeLastAttemptAt),
            lt(repositories.intakeLastAttemptAt, dueBefore),
          ),
        ),
      )
      .returning({ id: repositories.id });
    if (!claimed) {
      return {
        mode: repository.reviewIntakeMode,
        considered: 0,
        queued: 0,
        alreadyCurrent: 0,
        deferred: 0,
        failed: 0,
        skipped: true,
      };
    }
  } else {
    await db
      .update(repositories)
      .set({ intakeLastAttemptAt: now })
      .where(eq(repositories.id, repository.id));
  }

  const connection = await access.connection();
  if (
    repository.reviewIntakeMode === "assigned" &&
    !supportsAssignedIntake(connection)
  ) {
    throw new Error(
      "This connection cannot identify an individual reviewer for assigned pull requests",
    );
  }
  if (!repository.intakeOwnerId) {
    throw new Error("Automatic intake does not have a queue owner");
  }

  try {
    const provider = await access.provider();
    const candidates = await provider.listOpenPullRequests(
      repository.externalId,
      repository.reviewIntakeMode === "assigned"
        ? { reviewerExternalAccountId: connection.externalAccountId }
        : undefined,
    );
    const [knownPullRequests, activeSyncs, latestSyncs, queueItems] =
      await Promise.all([
        db
          .select({
            id: pullRequests.id,
            number: pullRequests.number,
            headSha: pullRequests.headSha,
            baseSha: pullRequests.baseSha,
            state: pullRequests.state,
          })
          .from(pullRequests)
          .where(eq(pullRequests.repositoryId, repository.id)),
        db
          .select({
            number: syncRuns.pullRequestNumber,
            deferredUntil: syncRuns.deferredUntil,
          })
          .from(syncRuns)
          .where(
            and(
              eq(syncRuns.repositoryId, repository.id),
              inArray(syncRuns.status, ["queued", "running"]),
            ),
          ),
        db
          .selectDistinctOn([syncRuns.pullRequestNumber], {
            id: syncRuns.id,
            number: syncRuns.pullRequestNumber,
            status: syncRuns.status,
            completedAt: syncRuns.completedAt,
            reviewerRequestedAt: syncRuns.reviewerRequestedAt,
            followUpRequestedAt: syncRuns.followUpRequestedAt,
            followUpCount: syncRuns.followUpCount,
          })
          .from(syncRuns)
          .where(eq(syncRuns.repositoryId, repository.id))
          .orderBy(syncRuns.pullRequestNumber, desc(syncRuns.createdAt)),
        db
          .select({
            number: pullRequests.number,
            state: reviewQueueItems.state,
          })
          .from(reviewQueueItems)
          .innerJoin(
            pullRequests,
            eq(reviewQueueItems.pullRequestId, pullRequests.id),
          )
          .where(
            and(
              eq(reviewQueueItems.userId, repository.intakeOwnerId),
              eq(pullRequests.repositoryId, repository.id),
            ),
          ),
      ]);
    const knownByNumber = new Map(
      knownPullRequests.map((pullRequest) => [pullRequest.number, pullRequest]),
    );
    const activeNumbers = new Set(activeSyncs.map((sync) => sync.number));
    const waitingNumbers = new Set(
      activeSyncs.flatMap((sync) => (sync.deferredUntil ? [sync.number] : [])),
    );
    const latestByNumber = new Map(
      latestSyncs.map((sync) => [sync.number, sync]),
    );
    const queueStateByNumber = new Map(
      queueItems.map((item) => [item.number, item.state]),
    );
    /** Reports whether a candidate's revision moved past intake's copy. */
    const revisionDiffersFromKnown = (
      candidate: (typeof candidates)[number],
    ) => {
      const known = knownByNumber.get(candidate.number);
      return (
        !known ||
        known.headSha !== candidate.headSha ||
        known.baseSha !== candidate.baseSha ||
        known.state !== candidate.state
      );
    };
    const sourceRepairNumbers = new Set<number>();
    if (isLocalDeployment()) {
      // A candidate whose revision already moved is queued either way, so only
      // the unchanged ones are worth the stored-source probe.
      const unchanged = candidates.flatMap((candidate) => {
        const known = knownByNumber.get(candidate.number);
        return known && !revisionDiffersFromKnown(candidate)
          ? [{ number: candidate.number, pullRequestId: known.id }]
          : [];
      });
      const missingSources = await pullRequestsMissingSnapshotSources(
        db,
        unchanged.map((entry) => entry.pullRequestId),
      );
      for (const entry of unchanged) {
        if (missingSources.has(entry.pullRequestId)) {
          sourceRepairNumbers.add(entry.number);
        }
      }
    }
    /** Reports whether a candidate differs from what intake already holds. */
    const differsFromKnown = (candidate: (typeof candidates)[number]) =>
      revisionDiffersFromKnown(candidate) ||
      sourceRepairNumbers.has(candidate.number);
    /**
     * Reports whether a check by hand owes a candidate a start whatever its
     * tracked revision: a run waiting for it to settle, or a follow-up its
     * ended last run asks for, may hold a head already tracked but not yet
     * analyzed.
     */
    const owedByHand = (candidate: (typeof candidates)[number]) =>
      Boolean(options.checkNow) &&
      (waitingNumbers.has(candidate.number) ||
        (!activeNumbers.has(candidate.number) &&
          Boolean(latestByNumber.get(candidate.number)?.followUpRequestedAt)));
    const changedCandidates = candidates.filter(
      (candidate) =>
        owedByHand(candidate) ||
        (!activeNumbers.has(candidate.number) &&
          // A follow-up its last run still owes opens through the pending
          // follow-ups, waiting as long as its chain has earned.
          !latestByNumber.get(candidate.number)?.followUpRequestedAt &&
          differsFromKnown(candidate)),
    );
    const changedNumbers = new Set(
      changedCandidates.map((candidate) => candidate.number),
    );
    const retryFailed = shouldRetryFailedAutomaticSync(options);
    const eligible = retryFailed
      ? changedCandidates
      : changedCandidates.filter(
          (candidate) =>
            sourceRepairNumbers.has(candidate.number) ||
            // A reviewer who cancelled a run does not want it restarted
            // behind their back; a new push or Check now asks again.
            !["failed", "cancelled"].includes(
              latestByNumber.get(candidate.number)?.status ?? "",
            ),
        );
    // A run waiting for its pull request to settle analyzes nothing yet, so
    // it does not hold the repository's automatic analysis slot.
    const analyzing = new Set(
      activeSyncs.flatMap((sync) => (sync.deferredUntil ? [] : [sync.number])),
    );
    const toQueue = eligible.slice(0, automaticSyncSlots(analyzing.size));

    for (const candidate of toQueue) {
      const latest = latestByNumber.get(candidate.number);
      if (options.checkNow && latest?.followUpRequestedAt) {
        // Opened at once, carrying the queues the ended run had; the start
        // below joins it with this repository's own queue. A waiting run is
        // started by that start, which never waits.
        await startPullRequestSyncFollowUp(db, latest.id, { immediate: true });
      }
      const continued = options.checkNow
        ? undefined
        : continuesAutomaticChain(latest, now);
      await startPullRequestSync(db, {
        workspaceId: repository.workspaceId,
        repositoryId: repository.id,
        pullRequestNumber: candidate.number,
        verifySources: sourceRepairNumbers.has(candidate.number),
        ...(continued
          ? { defer: true, followUpCount: continued.followUpCount }
          : {}),
        queue: {
          userId: repository.intakeOwnerId,
          source: repository.reviewIntakeMode,
          explicit: false,
        },
      });
    }
    let directlyAssigned = 0;
    for (const candidate of candidates) {
      const known = knownByNumber.get(candidate.number);
      // Direct assignment is for a pull request intake already holds
      // unchanged. One counted here as well as queued would be reported
      // twice, and would subtract itself out of `alreadyCurrent`.
      if (
        !known ||
        differsFromKnown(candidate) ||
        changedNumbers.has(candidate.number) ||
        queueStateByNumber.get(candidate.number) === "active"
      ) {
        continue;
      }
      const queueItem = await assignPullRequestToQueue(db, {
        pullRequestId: known.id,
        userId: repository.intakeOwnerId,
        source: repository.reviewIntakeMode,
        headSha: candidate.headSha,
        explicit: false,
      });
      await queueForTeam(db, {
        pullRequestId: known.id,
        headSha: candidate.headSha,
      });
      if (queueItem?.state === "active") directlyAssigned += 1;
    }
    await db
      .update(repositories)
      .set({
        intakeLastReconciledAt: new Date(),
        intakeLastError: null,
      })
      .where(eq(repositories.id, repository.id));
    return {
      mode: repository.reviewIntakeMode,
      considered: candidates.length,
      queued: toQueue.length + directlyAssigned,
      alreadyCurrent:
        candidates.length - changedCandidates.length - directlyAssigned,
      deferred: eligible.length - toQueue.length,
      failed: changedCandidates.length - eligible.length,
      skipped: false,
    };
  } catch (cause) {
    const message = providerConnectionErrorMessage(connection.provider, cause, {
      repository,
    });
    await db
      .update(repositories)
      .set({ intakeLastError: message.slice(0, 1_000) })
      .where(eq(repositories.id, repository.id));
    throw cause;
  }
}

/** Refreshes tracked PR state and runs bounded automatic intake for one workspace. */
export async function reconcileWorkspaceIntake(
  db: Database,
  workspaceId: string,
  options?: { intakeOwnerId?: string },
) {
  if (options?.intakeOwnerId) {
    await db
      .update(repositories)
      .set({ intakeOwnerId: options.intakeOwnerId })
      .where(
        and(
          eq(repositories.workspaceId, workspaceId),
          ne(repositories.reviewIntakeMode, "manual"),
          or(
            isNull(repositories.intakeOwnerId),
            ne(repositories.intakeOwnerId, options.intakeOwnerId),
          ),
        ),
      );
  }
  const workspaceRepositories = await db.query.repositories.findMany({
    where: eq(repositories.workspaceId, workspaceId),
    orderBy: [
      // A successful claim writes this timestamp before any provider work, so
      // oldest-first selection is a durable round-robin cursor. New rows sort
      // first, while the stable tie-breakers make simultaneous passes agree.
      sql`${repositories.pullRequestStateLastCheckedAt} asc nulls first`,
      asc(repositories.createdAt),
      asc(repositories.id),
    ],
    limit: MAX_REPOSITORIES_PER_PASS,
  });
  const passes = await mapWithLimit(
    workspaceRepositories,
    REPOSITORY_PASS_CONCURRENCY,
    async (repository) => {
      const pass = { checked: 0, queued: 0, stateChanges: 0 };
      // Both passes over a repository read the same connection and credential,
      // so they share one lazily resolved provider.
      const access = connectionAccess(db, repository.connectionId);
      try {
        const stateResult = await refreshRepositoryPullRequestStates(
          db,
          repository,
          access,
        );
        pass.stateChanges = stateResult.changed;
        pass.queued = stateResult.queued;
      } catch {
        // The repository row records the provider-state failure for diagnostics.
      }
      try {
        pass.queued += await reopenPendingFollowUps(db, {
          repositoryId: repository.id,
        });
      } catch {
        // The next pass or the maintenance job reopens them.
      }
      if (repository.syncMaintenanceDueAt) {
        try {
          // Forced intake runs within it, so the pass below finds intake
          // just attempted and skips a second provider listing.
          const { intake } = await maintainRepositoryAfterSync(db, {
            repositoryId: repository.id,
            workspaceId: repository.workspaceId,
          });
          if (intake && !intake.skipped) {
            pass.checked = 1;
            pass.queued += intake.queued;
          }
        } catch {
          // The maintenance job catches up.
        }
      }
      if (repository.reviewIntakeMode === "manual") return pass;
      try {
        const result = await reconcileIntakeForRepository(
          db,
          repository,
          access,
          {},
        );
        if (!result.skipped) pass.checked = 1;
        pass.queued += result.queued;
      } catch {
        // The repository row records the safe failure summary for the settings UI.
      }
      return pass;
    },
  );
  return {
    checked: passes.reduce((total, pass) => total + pass.checked, 0),
    queued: passes.reduce((total, pass) => total + pass.queued, 0),
    stateChanges: passes.reduce((total, pass) => total + pass.stateChanges, 0),
  };
}
