import { type NextRequest, NextResponse } from "next/server";
import { env } from "~/env";
import { synchronizeOpenRouterCatalog } from "~/server/ai/catalog";
import { pruneExpiredAiStreamLeases } from "~/server/ai/stream-leases";
import { db } from "~/server/db";
import {
  selectMaintenanceTasks,
  settleMaintenanceTasks,
} from "~/server/maintenance-results";
import { pruneExpiredProviderSecurityRecords } from "~/server/providers/maintenance";
import {
  REPOSITORY_RECONCILE_INTERVAL_MS,
  reconcileRepositoryBranchMonitors,
} from "~/server/repo-reviews/reconcile";
import { reconcileReviewStats } from "~/server/review/experience";
import { pruneExpiredScanReports } from "~/server/review/scan-results";
import { hasBearerToken } from "~/server/security/bearer-token";
import { pruneExpiredRateLimits } from "~/server/security/rate-limit";
import { pruneUnlistedUnitVersions } from "~/server/sync/retention";
import { pruneOrphanSourceBlobsAndDrain } from "~/server/workflows/orphan-drain-start";
import {
  closeOrphanedWorkflowMirrors,
  recoverAbandonedAiJobs,
  recoverAbandonedPullRequestSyncs,
} from "~/server/workflows/recovery";
import { pruneReviewSnapshotsAndDrain } from "~/server/workflows/retention-drain-start";
import { reopenPendingFollowUps } from "~/server/workflows/service";
import { maintainDueRepositories } from "~/server/workflows/sync-settlement";

/** Enforces source-retention and limiter cleanup independently of user traffic. */
export async function POST(request: NextRequest) {
  const authorized = hasBearerToken(
    request.headers.get("authorization"),
    env.CRON_SECRET,
  );
  if (!authorized) return new NextResponse(null, { status: 404 });
  const deadline = Date.now() + 60_000;
  const params = request.nextUrl.searchParams;
  const tasks = {
    repositoryBranches: () =>
      reconcileRepositoryBranchMonitors(db, {
        staleBefore: new Date(Date.now() - REPOSITORY_RECONCILE_INTERVAL_MS),
        deadline,
      }),
    pullRequestSyncs: () =>
      recoverAbandonedPullRequestSyncs(db, {}, { deadline }),
    pullRequestFollowUps: () => reopenPendingFollowUps(db, { deadline }),
    repositorySyncMaintenance: () => maintainDueRepositories(db, { deadline }),
    aiRuns: () => recoverAbandonedAiJobs(db),
    workflowMirrors: () => closeOrphanedWorkflowMirrors(db),
    snapshots: () => pruneReviewSnapshotsAndDrain(db, undefined, deadline),
    unitVersions: () => pruneUnlistedUnitVersions(db, deadline),
    reviewStats: () => reconcileReviewStats(db, { deadline }),
    rateLimits: () => pruneExpiredRateLimits(db),
    scanReports: () => pruneExpiredScanReports(db),
    streamLeases: () => pruneExpiredAiStreamLeases(db),
    sourceObjects: () => pruneOrphanSourceBlobsAndDrain(db),
    modelCatalog: () => synchronizeOpenRouterCatalog(db),
    providerSecurity: () => pruneExpiredProviderSecurityRecords(db),
  };
  let selected: ReturnType<typeof selectMaintenanceTasks>;
  try {
    selected = selectMaintenanceTasks(tasks, params.get("only"));
  } catch (cause) {
    return invalidRequest(cause);
  }
  const outcome = await settleMaintenanceTasks(selected);
  return NextResponse.json(outcome.results, {
    status: outcome.failed ? 500 : 200,
  });
}

export const GET = POST;

/** Answers a maintenance request whose options cannot be read. */
function invalidRequest(cause: unknown) {
  return NextResponse.json(
    { error: cause instanceof Error ? cause.message : "Invalid request" },
    { status: 400 },
  );
}
