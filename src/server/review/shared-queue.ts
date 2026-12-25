import "server-only";

import { and, eq, inArray, ne, or, type SQL, sql } from "drizzle-orm";
import {
  pullRequests,
  repositories,
  reviewQueueItems,
  userProviderCredentials,
  workspaceMembers,
} from "@/drizzle/schema";
import type { db as database } from "~/server/db";
import {
  assignPullRequestToQueue,
  type ReviewQueueSource,
} from "~/server/review/queue";

type Database = typeof database;

/** Whether the member's own provider account is asked to review the pull request. */
const isAskedToReview = sql`exists (
  select 1 from ${userProviderCredentials}
  where ${userProviderCredentials.userId} = ${workspaceMembers.userId}
    and ${userProviderCredentials.connectionId} = ${repositories.connectionId}
    and (
      ${pullRequests.reviewerExternalIds} ? ${userProviderCredentials.externalAccountId}
      or ${pullRequests.assigneeExternalIds} ? ${userProviderCredentials.externalAccountId}
    )
)`;

/**
 * Pairs open pull requests with the workspace members they belong in front of.
 *
 * A repository that brings in every open pull request does so for the whole
 * team. One that brings in assigned pull requests does so for each member
 * whose own provider account is asked to review. Repositories filled by hand
 * stay with whoever opened the pull request here.
 */
function sharedPullRequests(
  db: Pick<Database, "select">,
  ...conditions: SQL[]
) {
  return db
    .select({
      pullRequestId: pullRequests.id,
      userId: workspaceMembers.userId,
      source: sql<ReviewQueueSource>`${repositories.reviewIntakeMode}::text`.as(
        "source",
      ),
    })
    .from(pullRequests)
    .innerJoin(repositories, eq(pullRequests.repositoryId, repositories.id))
    .innerJoin(
      workspaceMembers,
      eq(workspaceMembers.workspaceId, repositories.workspaceId),
    )
    .where(
      and(
        inArray(pullRequests.state, ["open", "draft"]),
        // Repository monitors keep a synthetic pull request numbered zero.
        ne(pullRequests.number, 0),
        or(
          eq(repositories.reviewIntakeMode, "all"),
          and(eq(repositories.reviewIntakeMode, "assigned"), isAskedToReview),
        ),
        ...conditions,
      ),
    );
}

/** Puts a synchronized pull request in the inbox of every member it is for. */
export async function queueForTeam(
  db: Database,
  { headSha, pullRequestId }: { headSha: string; pullRequestId: string },
) {
  const assignments = await sharedPullRequests(
    db,
    eq(pullRequests.id, pullRequestId),
  );
  for (const assignment of assignments) {
    await assignPullRequestToQueue(db, {
      ...assignment,
      headSha,
      explicit: false,
    });
  }
}

/** Fills the inbox of someone who just joined a workspace. */
export async function queueSharedPullRequests(
  db: Database,
  { userId, workspaceId }: { userId: string; workspaceId: string },
) {
  const assignments = await sharedPullRequests(
    db,
    eq(workspaceMembers.userId, userId),
    eq(repositories.workspaceId, workspaceId),
  );
  if (assignments.length === 0) return;
  await db.insert(reviewQueueItems).values(assignments).onConflictDoNothing();
}
