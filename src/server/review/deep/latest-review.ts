import "server-only";

import { and, desc, eq, isNull } from "drizzle-orm";
import { aiJobs, reviewSnapshots } from "@/drizzle/schema";
import { CURRENT_AI_AGENT_VERSION } from "~/server/ai/service";
import type { db as database } from "~/server/db";
import {
  aiJobsAboutNoUnit,
  loadSnapshotUnits,
} from "~/server/review/snapshot-units";
import { visibleReviews } from "~/server/review/visible-reviews";
import {
  lastFinishedReview,
  reportedUnits,
  unitInRevision,
} from "./earlier-findings";
import { deepReviewRunPayload } from "./payload";

type Database = typeof database;
type RunPayload = Awaited<ReturnType<typeof deepReviewRunPayload>>;
type RunFinding = RunPayload["findings"][number];

/**
 * Places the findings of an earlier revision in the latest one.
 *
 * A finding whose unit nobody touched keeps its lines. Any other opens the
 * unit it was about, without lines: they may hold other code by now.
 */
async function findingsOnLatestRevision(
  db: Database,
  snapshotId: string,
  findings: readonly RunFinding[],
) {
  const [units, reported] = await Promise.all([
    loadSnapshotUnits(
      db,
      { snapshotId },
      {
        columns: {
          id: true,
          stableKey: true,
          contentHash: true,
          startLine: true,
        },
        order: "none",
      },
    ),
    reportedUnits(
      db,
      findings.map(({ unitId }) => unitId),
    ),
  ]);
  return findings.map((finding) => {
    const match = unitInRevision(reported.get(finding.unitId ?? ""), units);
    const movedBy = match?.movedBy;
    const moved = movedBy !== undefined && finding.startLine !== null;
    return {
      ...finding,
      publishable: false,
      earlierRevision: moved ? ("unchanged" as const) : ("changed" as const),
      unitId: match?.unit.id ?? null,
      startLine: moved ? (finding.startLine ?? 0) + movedBy : null,
      endLine:
        moved && finding.endLine !== null ? finding.endLine + movedBy : null,
    };
  });
}

/**
 * Reads the AI review of a pull request a person sees.
 *
 * That is the latest review of its latest revision, whether they started it or
 * it was automatic. Until that revision has a
 * finished review, the standing findings of the last one are listed too, so
 * pushing a commit does not take them off the page.
 */
export async function latestDeepReview(
  db: Database,
  scope: { pullRequestId: string; userId: string },
) {
  const snapshot = await db.query.reviewSnapshots.findFirst({
    columns: { id: true, headSha: true },
    where: eq(reviewSnapshots.pullRequestId, scope.pullRequestId),
    orderBy: [desc(reviewSnapshots.version)],
  });
  if (!snapshot) return null;
  const reviews = visibleReviews(scope.userId);
  const [current, finished] = await Promise.all([
    db.query.aiJobs.findFirst({
      where: and(
        eq(aiJobs.pullRequestId, scope.pullRequestId),
        eq(aiJobs.snapshotId, snapshot.id),
        reviews,
        eq(aiJobs.agentVersion, CURRENT_AI_AGENT_VERSION),
        eq(aiJobs.kind, "review"),
        aiJobsAboutNoUnit(aiJobs),
        isNull(aiJobs.parentJobId),
      ),
      orderBy: [desc(aiJobs.createdAt)],
    }),
    lastFinishedReview(db, { pullRequestId: scope.pullRequestId, reviews }),
  ]);
  const earlier =
    finished && finished.id !== current?.id && current?.status !== "completed"
      ? finished
      : undefined;
  if (!current && !earlier) return null;
  const [run, earlierRun, earlierSnapshot] = await Promise.all([
    current && deepReviewRunPayload(db, current),
    earlier && deepReviewRunPayload(db, earlier),
    earlier &&
      db.query.reviewSnapshots.findFirst({
        columns: { headSha: true },
        where: eq(reviewSnapshots.id, earlier.snapshotId),
      }),
  ]);
  const shown = run ?? earlierRun;
  if (!shown) return null;
  const standing = earlierRun
    ? await findingsOnLatestRevision(
        db,
        snapshot.id,
        earlierRun.findings.filter(({ publishable }) => publishable),
      )
    : [];
  return {
    ...shown,
    /** The revision reviewed, when the latest one has no review at all. */
    outdatedHeadSha: run ? null : (earlierSnapshot?.headSha ?? null),
    findings: [
      ...(run?.findings ?? []).map((finding) => ({
        ...finding,
        earlierRevision: null,
      })),
      ...standing,
    ],
    publishedFindingIds: [
      ...(run?.publishedFindingIds ?? []),
      ...(earlierRun?.publishedFindingIds ?? []),
    ],
  };
}
