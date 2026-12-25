import { and, desc, eq, inArray, type SQL, sql } from "drizzle-orm";
import {
  providerConnections,
  pullRequests,
  repositories,
  reviewQueueItems,
  workspaceMembers,
} from "@/drizzle/schema";
import {
  comparePriorityInboxText,
  type InboxFilters,
  inboxFilterPredicate,
  priorityInboxRepositoryKey,
} from "~/lib/priority-inbox";
import type { db as database } from "~/server/db";
import { pressingFindings } from "~/server/review/pressing-findings";
import {
  latestReviewSnapshots,
  snapshotReviewProgress,
} from "~/server/review/progress";
import { withViewerInvolvement } from "~/server/review/viewer-involvement";

type Database = typeof database;

/** Pull request states that still wait on a review decision. */
const OPEN_STATES = ["open", "draft"] as const;
/** Pull request states the inbox lists only as history. */
const CLOSED_STATES = ["merged", "closed"] as const;

/** Columns `withViewerInvolvement` reads and then strips from each row. */
const involvementColumns = {
  authorLogin: pullRequests.authorLogin,
  authorExternalId: pullRequests.authorExternalId,
  reviewerExternalIds: pullRequests.reviewerExternalIds,
  assigneeExternalIds: pullRequests.assigneeExternalIds,
  connectionId: providerConnections.id,
  connectionAccountId: providerConnections.externalAccountId,
  connectionDisplayName: providerConnections.displayName,
  queueSource: reviewQueueItems.source,
  viewerRole: workspaceMembers.role,
};

/** Columns an inbox row renders, besides the reviewer's progress and involvement. */
const inboxRowColumns = {
  ...involvementColumns,
  id: pullRequests.id,
  number: pullRequests.number,
  title: pullRequests.title,
  state: pullRequests.state,
  sourceBranch: pullRequests.sourceBranch,
  targetBranch: pullRequests.targetBranch,
  lastSyncedAt: pullRequests.lastSyncedAt,
  updatedAt: pullRequests.updatedAt,
  additions: pullRequests.additions,
  deletions: pullRequests.deletions,
  labels: pullRequests.labels,
  repositoryOwner: repositories.owner,
  repositoryName: repositories.name,
  provider: providerConnections.provider,
  queueState: reviewQueueItems.state,
  queuedAt: reviewQueueItems.createdAt,
};

/** Joins a pull request to the reviewer's own queue item for it. */
function queueItemOfViewer(userId: string) {
  return and(
    eq(reviewQueueItems.pullRequestId, pullRequests.id),
    eq(reviewQueueItems.userId, userId),
  );
}

/**
 * Keeps queued pull requests in the given states from workspaces the
 * reviewer belongs to.
 *
 * The state filter lets Postgres reach pull requests through
 * `pull_request_state_idx` from the workspace's repositories, so an open-only
 * read never touches the closed history.
 */
function inViewerQueue(
  userId: string,
  states: readonly (typeof pullRequests.$inferSelect)["state"][],
  ...conditions: (SQL | undefined)[]
) {
  return and(
    eq(workspaceMembers.userId, userId),
    inArray(pullRequests.state, [...states]),
    ...conditions,
  );
}

/** Adds the reviewer's progress through each pull request's newest snapshot. */
async function withReviewProgress<T extends { id: string }>(
  db: Database,
  userId: string,
  rows: readonly T[],
) {
  const snapshots = await latestReviewSnapshots(
    db,
    rows.map(({ id }) => id),
  );
  const progressBySnapshot = await snapshotReviewProgress(
    db,
    userId,
    snapshots.map(({ id }) => id),
  );
  const snapshotByPullRequest = new Map(
    snapshots.map((snapshot) => [snapshot.pullRequestId, snapshot.id]),
  );
  return rows.map((row) => {
    const counts = progressBySnapshot.get(
      snapshotByPullRequest.get(row.id) ?? "",
    );
    return {
      ...row,
      totalUnits: counts?.total ?? 0,
      signedUnits: counts?.signed ?? 0,
      changedUnits: counts?.changed ?? 0,
    };
  });
}

/** Turns stored participant ids into the viewer's involvement flags. */
async function inboxRows<
  T extends Parameters<typeof withViewerInvolvement>[2][number],
>(db: Database, userId: string, rows: readonly T[]) {
  const involved = await withViewerInvolvement(db, userId, rows);
  return involved.map(({ queueSource: _queueSource, ...row }) => row);
}

/**
 * Lists the open and draft pull requests in the reviewer's queue, including
 * ones they removed, with their progress and involvement.
 *
 * Merged and closed history is left to `closedPullRequestHistory`, so this
 * read grows with the open work rather than with every pull request ever
 * reviewed.
 */
export async function openQueuedPullRequests(db: Database, userId: string) {
  const rows = await db
    .select(inboxRowColumns)
    .from(pullRequests)
    .innerJoin(reviewQueueItems, queueItemOfViewer(userId))
    .innerJoin(repositories, eq(pullRequests.repositoryId, repositories.id))
    .innerJoin(
      providerConnections,
      eq(repositories.connectionId, providerConnections.id),
    )
    .innerJoin(
      workspaceMembers,
      eq(repositories.workspaceId, workspaceMembers.workspaceId),
    )
    .where(inViewerQueue(userId, OPEN_STATES))
    .orderBy(desc(pullRequests.updatedAt), desc(pullRequests.id));
  if (rows.length === 0) return [];
  const [progressed, findings] = await Promise.all([
    inboxRows(db, userId, rows).then((inbox) =>
      withReviewProgress(db, userId, inbox),
    ),
    pressingFindings(
      db,
      userId,
      rows.map(({ id }) => id),
    ),
  ]);
  return progressed.map((row) => ({
    ...row,
    openFindings: findings.get(row.id) ?? { critical: 0, high: 0 },
  }));
}

/** The newest queued pull requests of any state, for an activity feed. */
export async function recentQueuedPullRequests(
  db: Database,
  userId: string,
  limit: number,
) {
  return db
    .select({
      id: pullRequests.id,
      number: pullRequests.number,
      title: pullRequests.title,
      repositoryOwner: repositories.owner,
      repositoryName: repositories.name,
      updatedAt: pullRequests.updatedAt,
    })
    .from(pullRequests)
    .innerJoin(reviewQueueItems, queueItemOfViewer(userId))
    .innerJoin(repositories, eq(pullRequests.repositoryId, repositories.id))
    .innerJoin(
      providerConnections,
      eq(repositories.connectionId, providerConnections.id),
    )
    .innerJoin(
      workspaceMembers,
      eq(repositories.workspaceId, workspaceMembers.workspaceId),
    )
    .where(inViewerQueue(userId, [...OPEN_STATES, ...CLOSED_STATES]))
    .orderBy(desc(pullRequests.updatedAt), desc(pullRequests.id))
    .limit(limit);
}

export interface ClosedHistoryInput
  extends Omit<InboxFilters, "includeDrafts"> {
  /** Rows to return; zero returns only the counts and repositories. */
  limit: number;
  /** How many matching rows earlier pages already returned. */
  cursor?: number;
}

/**
 * Reads one page of the reviewer's merged and closed pull requests.
 *
 * Counts and the repositories history spans come from one grouped query, so
 * the history tab can show them without loading any rows. The shared inbox
 * filters run on the server with the same predicate the browser uses: provider
 * and repository filters narrow the SQL, while a search or involvement filter
 * is applied to narrow rows before only the requested page is read in full.
 */
export async function closedPullRequestHistory(
  db: Database,
  userId: string,
  input: ClosedHistoryInput,
) {
  const offset = input.cursor ?? 0;
  const repositoryKey = sql<string>`concat(${providerConnections.provider}, ':', ${repositories.owner}, '/', ${repositories.name})`;
  const groups = await db
    .select({
      repositoryOwner: repositories.owner,
      repositoryName: repositories.name,
      provider: providerConnections.provider,
      count: sql<number>`count(*)`.mapWith(Number),
    })
    .from(pullRequests)
    .innerJoin(reviewQueueItems, queueItemOfViewer(userId))
    .innerJoin(repositories, eq(pullRequests.repositoryId, repositories.id))
    .innerJoin(
      providerConnections,
      eq(repositories.connectionId, providerConnections.id),
    )
    .innerJoin(
      workspaceMembers,
      eq(repositories.workspaceId, workspaceMembers.workspaceId),
    )
    .where(inViewerQueue(userId, CLOSED_STATES))
    .groupBy(
      repositories.owner,
      repositories.name,
      providerConnections.provider,
    );
  const repositoryList = groups
    .map(({ provider, repositoryName, repositoryOwner }) => ({
      provider,
      repositoryName,
      repositoryOwner,
    }))
    .sort((left, right) =>
      comparePriorityInboxText(
        priorityInboxRepositoryKey(left),
        priorityInboxRepositoryKey(right),
      ),
    );
  const total = groups.reduce((sum, group) => sum + group.count, 0);
  /** Keeps a repository's count when the provider and repository filters allow it. */
  const inScope = (group: (typeof groups)[number]) =>
    (input.provider === "all" || group.provider === input.provider) &&
    (input.repositories.length === 0 ||
      input.repositories.includes(priorityInboxRepositoryKey(group)));
  const scopedTotal = groups
    .filter(inScope)
    .reduce((sum, group) => sum + group.count, 0);

  const scope = [
    input.provider === "all"
      ? undefined
      : eq(providerConnections.provider, input.provider),
    input.repositories.length === 0
      ? undefined
      : inArray(repositoryKey, [...input.repositories]),
  ];

  const filtersRows =
    input.search.trim().length > 0 || (input.involvement ?? "all") !== "all";
  let matching = scopedTotal;
  let pageIds: string[] = [];
  if (filtersRows && scopedTotal > 0) {
    const narrow = await db
      .select({
        ...involvementColumns,
        id: pullRequests.id,
        number: pullRequests.number,
        title: pullRequests.title,
        state: pullRequests.state,
        labels: pullRequests.labels,
        repositoryOwner: repositories.owner,
        repositoryName: repositories.name,
        provider: providerConnections.provider,
      })
      .from(pullRequests)
      .innerJoin(reviewQueueItems, queueItemOfViewer(userId))
      .innerJoin(repositories, eq(pullRequests.repositoryId, repositories.id))
      .innerJoin(
        providerConnections,
        eq(repositories.connectionId, providerConnections.id),
      )
      .innerJoin(
        workspaceMembers,
        eq(repositories.workspaceId, workspaceMembers.workspaceId),
      )
      .where(inViewerQueue(userId, CLOSED_STATES, ...scope))
      .orderBy(desc(pullRequests.updatedAt), desc(pullRequests.id));
    const matches = inboxFilterPredicate(input);
    const matched = (await inboxRows(db, userId, narrow)).filter(matches);
    matching = matched.length;
    pageIds = matched.slice(offset, offset + input.limit).map(({ id }) => id);
  } else if (input.limit > 0 && offset < scopedTotal) {
    const page = await db
      .select({ id: pullRequests.id })
      .from(pullRequests)
      .innerJoin(reviewQueueItems, queueItemOfViewer(userId))
      .innerJoin(repositories, eq(pullRequests.repositoryId, repositories.id))
      .innerJoin(
        providerConnections,
        eq(repositories.connectionId, providerConnections.id),
      )
      .innerJoin(
        workspaceMembers,
        eq(repositories.workspaceId, workspaceMembers.workspaceId),
      )
      .where(inViewerQueue(userId, CLOSED_STATES, ...scope))
      .orderBy(desc(pullRequests.updatedAt), desc(pullRequests.id))
      .limit(input.limit)
      .offset(offset);
    pageIds = page.map(({ id }) => id);
  }

  let items: Awaited<ReturnType<typeof closedHistoryRows>> = [];
  if (pageIds.length > 0) items = await closedHistoryRows(db, userId, pageIds);
  const nextOffset = offset + input.limit;
  return {
    total,
    matching,
    repositories: repositoryList,
    items,
    nextCursor: input.limit > 0 && nextOffset < matching ? nextOffset : null,
  };
}

/** Reads full inbox rows for a page of history, in the page's order. */
async function closedHistoryRows(
  db: Database,
  userId: string,
  pullRequestIds: readonly string[],
) {
  const rows = await db
    .select({ ...inboxRowColumns, webUrl: pullRequests.webUrl })
    .from(pullRequests)
    .innerJoin(reviewQueueItems, queueItemOfViewer(userId))
    .innerJoin(repositories, eq(pullRequests.repositoryId, repositories.id))
    .innerJoin(
      providerConnections,
      eq(repositories.connectionId, providerConnections.id),
    )
    .innerJoin(
      workspaceMembers,
      eq(repositories.workspaceId, workspaceMembers.workspaceId),
    )
    .where(
      inViewerQueue(
        userId,
        CLOSED_STATES,
        inArray(pullRequests.id, [...pullRequestIds]),
      ),
    );
  const order = new Map(pullRequestIds.map((id, index) => [id, index]));
  rows.sort(
    (left, right) => (order.get(left.id) ?? 0) - (order.get(right.id) ?? 0),
  );
  return withReviewProgress(db, userId, await inboxRows(db, userId, rows));
}
