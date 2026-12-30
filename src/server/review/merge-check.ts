import "server-only";

import {
  and,
  desc,
  eq,
  gte,
  inArray,
  isNotNull,
  isNull,
  notInArray,
  or,
  sql,
} from "drizzle-orm";
import {
  aiJobs,
  providerConnections,
  pullRequests,
  repositories,
  reviewCheckResults,
  reviewChecks,
  signOffs,
} from "@/drizzle/schema";
import { env } from "~/env";
import { AUTOMATIC_REVIEW_PAUSE_AFTER } from "~/lib/automatic-reviews";
import { mapWithLimit } from "~/lib/concurrency";
import {
  hasMergeCheck,
  type MergeCheckVerdict,
  mergeCheckVerdict,
  type ReportedMergeCheck,
} from "~/lib/merge-check";
import { pullRequestImportPath } from "~/lib/pull-request-link";
import { afterResponse } from "~/server/after-response";
import { MONTHLY_ALLOWANCE_USED_MESSAGE } from "~/server/ai/monthly-usage";
import { managedAiPlanTierForUser, managedAiPlanUsage } from "~/server/ai/plan";
import type { db as database } from "~/server/db";
import { isLocalDeployment } from "~/server/deployment";
import { providerForStatusReports } from "~/server/providers/credentials";
import { ProviderError } from "~/server/providers/types";
import { latestPublishedSnapshot } from "~/server/sync/snapshot-versions";
import { pressingFindingsOfReviews } from "./pressing-findings";
import { aiJobsAboutNoUnit, snapshotSignOffCounts } from "./snapshot-units";

type Database = typeof database;
type Connection = typeof providerConnections.$inferSelect;

/** The name the status has on every provider, which teams require by. */
const STATUS_NAME = "ReviewDuck";

/**
 * How often a pull request is judged again after reporting. Whatever changed
 * while a report was under way is what the next round picks up.
 */
const MAXIMUM_REPORTS = 4;

/** How many pull requests of a repository are reported on at once. */
const CONCURRENT_REPORTS = 4;

/** Repositories whose pull requests carry the status, or still have one. */
const usesMergeCheck = or(
  isNotNull(repositories.mergeCheckSeverity),
  eq(repositories.mergeCheckReviewChecks, true),
  eq(repositories.mergeCheckSignOffs, true),
  isNotNull(pullRequests.mergeCheckReported),
);

/** Pull requests whose next review a person has to start. */
const waitsForPerson = and(
  isNotNull(repositories.automaticReviewEnabledAt),
  gte(pullRequests.automaticReviewsInRow, AUTOMATIC_REVIEW_PAUSE_AFTER),
);

/** Reads what decides the merge check of one open pull request. */
async function mergeCheckScope(db: Database, pullRequestId: string) {
  const [scope] = await db
    .select({
      automaticReviewError: repositories.automaticReviewLastError,
      automaticReviewUserId: repositories.automaticReviewUserId,
      connection: providerConnections,
      number: pullRequests.number,
      paused: sql<boolean>`${waitsForPerson}`,
      reported: pullRequests.mergeCheckReported,
      repositoryExternalId: repositories.externalId,
      repositoryId: repositories.id,
      severity: repositories.mergeCheckSeverity,
      checks: repositories.mergeCheckReviewChecks,
      signOffs: repositories.mergeCheckSignOffs,
      webUrl: pullRequests.webUrl,
    })
    .from(pullRequests)
    .innerJoin(repositories, eq(pullRequests.repositoryId, repositories.id))
    .innerJoin(
      providerConnections,
      eq(repositories.connectionId, providerConnections.id),
    )
    .where(
      and(
        eq(pullRequests.id, pullRequestId),
        inArray(pullRequests.state, ["open", "draft"]),
        usesMergeCheck,
      ),
    )
    .limit(1);
  return scope;
}

type MergeCheckScope = NonNullable<Awaited<ReturnType<typeof mergeCheckScope>>>;

/** Counts the checks of a repository that one review leaves open. */
async function openReviewChecks(
  db: Database,
  repositoryId: string,
  reviewId: string,
) {
  const rows = await db
    .select({ outcome: reviewCheckResults.outcome })
    .from(reviewChecks)
    .leftJoin(
      reviewCheckResults,
      and(
        eq(reviewCheckResults.checkId, reviewChecks.id),
        eq(reviewCheckResults.jobId, reviewId),
      ),
    )
    .where(
      and(
        eq(reviewChecks.repositoryId, repositoryId),
        isNull(reviewCheckResults.acceptedAt),
      ),
    );
  /** Counts the checks with one outcome; null means the review has none. */
  const having = (outcome: (typeof rows)[number]["outcome"]) =>
    rows.filter((row) => row.outcome === outcome).length;
  return {
    failed: having("failed"),
    undecided: having("inconclusive"),
    missing: having(null),
  };
}

/**
 * Tells when the spent allowance behind automatic reviews resets.
 *
 * The refusal stays recorded until a review starts again, which can be long
 * after a reset or a larger plan, so the allowance itself has the last word.
 */
async function spentAllowanceResetsAt(
  db: Database,
  {
    automaticReviewError,
    automaticReviewUserId: userId,
  }: Pick<MergeCheckScope, "automaticReviewError" | "automaticReviewUserId">,
) {
  if (!userId || automaticReviewError !== MONTHLY_ALLOWANCE_USED_MESSAGE) {
    return undefined;
  }
  const tier = await managedAiPlanTierForUser(userId);
  const usage = await managedAiPlanUsage(db, { userId, tier });
  return usage.remainingTokens === 0 ? usage.resetsAt : undefined;
}

/** Judges the newest revision of a pull request, whoever reviewed it. */
async function judgeSnapshot(
  db: Database,
  snapshotId: string,
  conditions: MergeCheckScope,
): Promise<MergeCheckVerdict> {
  if (!hasMergeCheck(conditions)) {
    // A provider may still require the status, so it must not stay blocked.
    return {
      state: "success",
      description: "This repository no longer has merge conditions",
    };
  }
  const needsReview = conditions.severity !== null || conditions.checks;
  const reviews = !needsReview
    ? []
    : await db
        .select({
          id: aiJobs.id,
          status: aiJobs.status,
          terminalState: aiJobs.deepReviewTerminalState,
        })
        .from(aiJobs)
        .where(
          and(
            eq(aiJobs.snapshotId, snapshotId),
            eq(aiJobs.kind, "review"),
            eq(aiJobs.reviewScope, "pull_request"),
            notInArray(aiJobs.status, ["failed", "cancelled"]),
            isNull(aiJobs.parentJobId),
            aiJobsAboutNoUnit(aiJobs),
          ),
        )
        .orderBy(desc(aiJobs.createdAt), desc(aiJobs.id));
  const review = reviews.find(({ status }) => status === "completed");
  const [allowanceResetsAt, findings, checks, units] = await Promise.all([
    needsReview && reviews.length === 0
      ? spentAllowanceResetsAt(db, conditions)
      : undefined,
    review ? pressingFindingsOfReviews(db, [review.id]) : undefined,
    review && conditions.checks
      ? openReviewChecks(db, conditions.repositoryId, review.id)
      : { failed: 0, undecided: 0, missing: 0 },
    conditions.signOffs
      ? snapshotSignOffCounts(db, snapshotId)
      : { signed: 0, total: 0 },
  ]);
  return mergeCheckVerdict(conditions, {
    review: review && {
      finished:
        review.terminalState === "complete" ||
        review.terminalState === "skipped",
      checks,
      ...(findings?.get(review.id) ?? { critical: 0, high: 0 }),
    },
    reviewing: reviews.some(({ status }) => status !== "completed"),
    allowanceResetsAt,
    paused: conditions.paused,
    units,
  });
}

/** Says what to change so the provider accepts the status. */
function refusalMessage(connection: Connection) {
  if (connection.provider === "github") {
    return connection.credentialKind === "github_app"
      ? "GitHub refused the status. The ReviewDuck GitHub App needs the Commit statuses permission, which an owner of the GitHub account has to approve."
      : "GitHub refused the status. The connected token needs read and write access to commit statuses.";
  }
  if (connection.provider === "bitbucket") {
    return "Bitbucket refused the status. The connected token needs the read:repository:bitbucket scope and access to this repository.";
  }
  return connection.provider === "gitlab"
    ? "GitLab refused the status. The connected account needs at least the Developer role in this project."
    : "Azure DevOps refused the status. The connected token needs the Code (Status) permission.";
}

/** Reports a verdict and returns why the provider did not take it, if so. */
async function reportVerdict(
  db: Database,
  scope: MergeCheckScope,
  verdict: ReportedMergeCheck,
) {
  try {
    const provider = await providerForStatusReports(db, scope.connection);
    if (!provider) return refusalMessage(scope.connection);
    await provider.reportStatus({
      repositoryExternalId: scope.repositoryExternalId,
      pullRequestNumber: scope.number,
      headSha: verdict.headSha,
      name: STATUS_NAME,
      state: verdict.state,
      description: verdict.description,
      // A local installation answers only on its owner's computer.
      targetUrl:
        env.APP_URL && !isLocalDeployment()
          ? new URL(pullRequestImportPath(scope.webUrl), env.APP_URL).href
          : undefined,
    });
    return null;
  } catch (cause) {
    if (
      cause instanceof ProviderError &&
      (cause.status === 401 || cause.status === 403 || cause.status === 404)
    ) {
      return refusalMessage(scope.connection);
    }
    console.error("Merge check could not be reported", cause);
    return "The last status could not be reported. It is tried again when the pull request changes or is opened.";
  }
}

/**
 * Brings the status on a pull request in line with its repository's merge
 * conditions. The provider hears about it only when the verdict changed.
 *
 * Two of these may run at once and report out of order. Each judges the pull
 * request again after it reported, so whichever reports last also corrects
 * what it reported.
 */
export async function updateMergeCheck(db: Database, pullRequestId: string) {
  for (let report = 0; report < MAXIMUM_REPORTS; report += 1) {
    const scope = await mergeCheckScope(db, pullRequestId);
    if (!scope) return;
    const snapshot = await latestPublishedSnapshot(db, pullRequestId);
    if (!snapshot) return;
    const { reported } = scope;
    const verdict: ReportedMergeCheck = {
      headSha: snapshot.headSha,
      ...(await judgeSnapshot(db, snapshot.id, scope)),
    };
    if (
      reported?.headSha === verdict.headSha &&
      reported.state === verdict.state &&
      reported.description === verdict.description
    ) {
      return;
    }
    const error = await reportVerdict(db, scope, verdict);
    await db.transaction(async (tx) => {
      await tx
        .update(pullRequests)
        .set({
          mergeCheckReported: error === null ? verdict : null,
          // The pull request itself did not change, and lists sort by this.
          updatedAt: sql`${pullRequests.updatedAt}`,
        })
        .where(eq(pullRequests.id, pullRequestId));
      await tx
        .update(repositories)
        .set({ mergeCheckLastError: error })
        .where(eq(repositories.id, scope.repositoryId));
    });
    if (error !== null) return;
  }
}

/** Brings merge checks up to date once the current response has been sent. */
function queueMergeChecks(
  db: Database,
  pullRequestIds: () => Promise<string[]>,
) {
  afterResponse(async () => {
    try {
      await mapWithLimit(await pullRequestIds(), CONCURRENT_REPORTS, (id) =>
        updateMergeCheck(db, id),
      );
    } catch (cause) {
      console.error("Merge checks could not be updated", cause);
    }
  });
}

/** Runs `updateMergeCheck` once the current response has been sent. */
export function queueMergeCheck(db: Database, pullRequestId: string) {
  queueMergeChecks(db, async () => [pullRequestId]);
}

/**
 * Brings the status in line on the pull requests some sign-offs are about,
 * where their repository has merge conditions.
 */
export function queueMergeChecksForSignOffs(
  db: Database,
  signOffIds: readonly string[],
) {
  if (signOffIds.length === 0) return;
  queueMergeChecks(db, async () => {
    const affected = await db
      .selectDistinct({ id: pullRequests.id })
      .from(signOffs)
      .innerJoin(pullRequests, eq(signOffs.pullRequestId, pullRequests.id))
      .innerJoin(repositories, eq(pullRequests.repositoryId, repositories.id))
      .where(
        and(
          inArray(signOffs.id, [...signOffIds]),
          eq(repositories.mergeCheckSignOffs, true),
        ),
      );
    return affected.map(({ id }) => id);
  });
}

/**
 * Brings the status in line on every open pull request of a repository.
 *
 * The first one is awaited, so a caller can tell at once whether the provider
 * takes the status. One that refuses it refuses them all; otherwise the rest
 * follow after the response.
 */
export async function updateRepositoryMergeChecks(
  db: Database,
  repositoryId: string,
) {
  const [first, ...rest] = await db
    .select({ id: pullRequests.id })
    .from(pullRequests)
    .innerJoin(repositories, eq(pullRequests.repositoryId, repositories.id))
    .where(
      and(
        eq(pullRequests.repositoryId, repositoryId),
        inArray(pullRequests.state, ["open", "draft"]),
        usesMergeCheck,
      ),
    )
    .orderBy(desc(pullRequests.updatedAt));
  if (!first) return;
  await updateMergeCheck(db, first.id);
  const repository = await db.query.repositories.findFirst({
    columns: { mergeCheckLastError: true },
    where: eq(repositories.id, repositoryId),
  });
  if (repository?.mergeCheckLastError) return;
  queueMergeChecks(db, async () => rest.map(({ id }) => id));
}
