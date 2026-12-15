import "server-only";

import { and, desc, eq, inArray, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import {
  aiJobs,
  aiReviewItems,
  pullRequests,
  repositories,
  snapshotFiles,
  sourceBlobs,
} from "@/drizzle/schema";
import { env } from "~/env";
import { CURRENT_AI_AGENT_VERSION } from "~/server/ai/service";
import type { db as database } from "~/server/db";
import { previewReviewPlan } from "~/server/review/deep/plan";
import type { RepositoryReviewRuleSnapshot } from "./rules";
import {
  estimateRepositoryRun,
  type FileReviewSample,
  MIN_CALIBRATION_SAMPLES,
  type SurveySample,
} from "./run-estimate-model";

type Database = typeof database;

/** Recent finished reviews are enough; older ones reflect older prompts. */
const SAMPLE_LIMIT = 400;

type SampleScope = { reviewPurpose: "code" | "compliance" } | null;

/** Restricts a sample read to this workspace's own review subjects. */
function workspacePullRequests(db: Database, workspaceId: string) {
  return db
    .select({ id: pullRequests.id })
    .from(pullRequests)
    .innerJoin(repositories, eq(pullRequests.repositoryId, repositories.id))
    .where(eq(repositories.workspaceId, workspaceId));
}

/**
 * Reads recent finished file reviews with the size of the file each reviewed.
 *
 * Only files whose agent completed count: a failed or stopped file spent an
 * arbitrary fraction of what it would have, and would pull the fit down.
 */
async function readFileSamples(
  db: Database,
  workspaceId: string,
  scope: SampleScope,
): Promise<FileReviewSample[]> {
  const parent = alias(aiJobs, "sample_parent");
  const rows = await db
    .select({
      tokens: sql<string>`greatest(${aiJobs.totalTokens}, ${aiJobs.inputTokens} + ${aiJobs.outputTokens})`,
      seconds: sql<
        string | null
      >`extract(epoch from ${aiJobs.completedAt} - ${aiJobs.startedAt})`,
      sourceBytes: sourceBlobs.byteLength,
    })
    .from(aiJobs)
    .innerJoin(parent, eq(parent.id, aiJobs.parentJobId))
    .innerJoin(aiReviewItems, eq(aiReviewItems.childJobId, aiJobs.id))
    .innerJoin(
      snapshotFiles,
      and(
        eq(snapshotFiles.snapshotId, parent.snapshotId),
        eq(snapshotFiles.path, aiReviewItems.path),
      ),
    )
    .innerJoin(
      sourceBlobs,
      eq(
        sourceBlobs.id,
        sql`coalesce(${snapshotFiles.currentBlobId}, ${snapshotFiles.previousBlobId})`,
      ),
    )
    .where(
      and(
        inArray(aiJobs.pullRequestId, workspacePullRequests(db, workspaceId)),
        eq(aiJobs.kind, "review_file"),
        eq(aiJobs.status, "completed"),
        eq(aiJobs.agentVersion, CURRENT_AI_AGENT_VERSION),
        eq(aiReviewItems.state, "completed"),
        sql`${aiJobs.inputTokens} + ${aiJobs.outputTokens} > 0`,
        scope
          ? and(
              eq(parent.reviewScope, "repository_snapshot"),
              eq(parent.reviewPurpose, scope.reviewPurpose),
            )
          : undefined,
      ),
    )
    .orderBy(desc(aiJobs.completedAt))
    .limit(SAMPLE_LIMIT);
  return rows.map((row) => ({
    tokens: Number(row.tokens),
    sourceBytes: row.sourceBytes,
    seconds: row.seconds === null ? null : Number(row.seconds),
  }));
}

/** Reads recent finished cross-file surveys of this workspace. */
async function readSurveySamples(
  db: Database,
  workspaceId: string,
  scope: SampleScope,
): Promise<SurveySample[]> {
  const parent = alias(aiJobs, "sample_parent");
  const rows = await db
    .select({
      tokens: sql<string>`greatest(${aiJobs.totalTokens}, ${aiJobs.inputTokens} + ${aiJobs.outputTokens})`,
      seconds: sql<
        string | null
      >`extract(epoch from ${aiJobs.completedAt} - ${aiJobs.startedAt})`,
    })
    .from(aiJobs)
    .innerJoin(parent, eq(parent.id, aiJobs.parentJobId))
    .where(
      and(
        inArray(aiJobs.pullRequestId, workspacePullRequests(db, workspaceId)),
        eq(aiJobs.kind, "review_survey"),
        eq(aiJobs.status, "completed"),
        eq(aiJobs.agentVersion, CURRENT_AI_AGENT_VERSION),
        sql`${aiJobs.inputTokens} + ${aiJobs.outputTokens} > 0`,
        scope
          ? and(
              eq(parent.reviewScope, "repository_snapshot"),
              eq(parent.reviewPurpose, scope.reviewPurpose),
            )
          : undefined,
      ),
    )
    .orderBy(desc(aiJobs.completedAt))
    .limit(50);
  return rows.map((row) => ({
    tokens: Number(row.tokens),
    seconds: row.seconds === null ? null : Number(row.seconds),
  }));
}

/**
 * Estimates one repository run of the newest snapshot before it starts.
 *
 * Calibration prefers runs of the same kind, because a compliance prompt
 * carries rules a code audit does not, and falls back to every deep review the
 * workspace has finished, then to the built-in defaults.
 */
export async function estimateRepositoryReviewRun(
  db: Database,
  input: {
    workspaceId: string;
    snapshotId: string;
    reviewPurpose: "code" | "compliance";
    reviewRules: RepositoryReviewRuleSnapshot[];
    remainingTokens: number | null;
  },
) {
  const scoped = { reviewPurpose: input.reviewPurpose };
  const [preview, scopedFiles, scopedSurveys] = await Promise.all([
    previewReviewPlan(db, {
      snapshotId: input.snapshotId,
      reviewPurpose: input.reviewPurpose,
      reviewRules: input.reviewRules,
    }),
    readFileSamples(db, input.workspaceId, scoped),
    readSurveySamples(db, input.workspaceId, scoped),
  ]);
  const enough = scopedFiles.length >= MIN_CALIBRATION_SAMPLES;
  const [fileSamples, surveySamples] = enough
    ? [scopedFiles, scopedSurveys]
    : await Promise.all([
        readFileSamples(db, input.workspaceId, null),
        readSurveySamples(db, input.workspaceId, null),
      ]);
  const waivedByReason = new Map<string, number>();
  for (const { reason } of preview.waived) {
    waivedByReason.set(reason, (waivedByReason.get(reason) ?? 0) + 1);
  }
  return {
    ...estimateRepositoryRun({
      files: preview.selected,
      waivedCount: preview.waived.length,
      survey: preview.survey,
      fileSamples,
      surveySamples,
      slots: env.DEEP_REVIEW_EXECUTION_SLOTS,
      maxDurationMs: env.AI_MAX_DURATION_MS,
      remainingTokens: input.remainingTokens,
    }),
    waivedByReason: [...waivedByReason.entries()]
      .map(([reason, count]) => ({ reason, count }))
      .sort((left, right) => right.count - left.count),
  };
}
