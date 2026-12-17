import { TRPCError } from "@trpc/server";
import { and, desc, eq, lt } from "drizzle-orm";
import {
  pullRequests,
  repositories,
  reviewSnapshots,
  workspaceMembers,
} from "@/drizzle/schema";
import { encodeReaderUnitState } from "~/lib/reader-index";
import type { db as database } from "~/server/db";
import { accessiblePullRequest } from "~/server/review/provider-thread";
import { publishedSnapshot } from "~/server/review/published-snapshots";
import {
  loadFileReviewFacts,
  loadFileUnitsWithReviewFacts,
  memberReviewState,
} from "~/server/review/snapshot-units";
import { readsUnitVersions } from "~/server/review/unit-storage-mode";
import { workspaceFileContext } from "~/server/review/units";

type Database = typeof database;

interface ReaderSnapshot {
  id: string;
  pullRequestId: string;
  version: number;
  headSha: string;
}

/** Authorizes a pull request for one reviewer, or refuses as not found. */
async function assertAccessiblePullRequest(
  db: Database,
  userId: string,
  pullRequestId: string,
) {
  const [pullRequest] = await db
    .select({ id: pullRequests.id })
    .from(pullRequests)
    .innerJoin(repositories, eq(pullRequests.repositoryId, repositories.id))
    .innerJoin(
      workspaceMembers,
      eq(repositories.workspaceId, workspaceMembers.workspaceId),
    )
    .where(accessiblePullRequest(userId, pullRequestId))
    .limit(1);
  if (!pullRequest) throw new TRPCError({ code: "NOT_FOUND" });
}

/** The unit columns the repository reader renders and locates sources by. */
const READER_UNIT_COLUMNS = {
  id: true,
  path: true,
  language: true,
  kind: true,
  name: true,
  startLine: true,
  endLine: true,
  changeType: true,
  changedLineCount: true,
  relatedRanges: true,
  currentBlobId: true,
  previousBlobId: true,
  startByte: true,
  endByte: true,
  previousStartByte: true,
  previousEndByte: true,
} as const;

/** The snapshot published just before the given one, when there is one. */
async function precedingSnapshotId(db: Database, snapshot: ReaderSnapshot) {
  if (snapshot.version <= 1) return null;
  const [previous] = await db
    .select({ id: reviewSnapshots.id })
    .from(reviewSnapshots)
    .where(
      and(
        eq(reviewSnapshots.pullRequestId, snapshot.pullRequestId),
        lt(reviewSnapshots.version, snapshot.version),
        publishedSnapshot(),
      ),
    )
    .orderBy(desc(reviewSnapshots.version))
    .limit(1);
  return previous?.id ?? null;
}

/**
 * Lists every file of a pull request's newest snapshot with one character of
 * review state per unit.
 *
 * This is everything the repository reader needs to draw its file tree,
 * filters and progress. Unit names, ranges and sources are read per file by
 * {@link readerFile} when the reviewer opens it.
 */
export async function readerIndex(
  db: Database,
  userId: string,
  pullRequestId: string,
) {
  const [, [snapshot, previous]] = await Promise.all([
    assertAccessiblePullRequest(db, userId, pullRequestId),
    db
      .select({
        id: reviewSnapshots.id,
        pullRequestId: reviewSnapshots.pullRequestId,
        version: reviewSnapshots.version,
        headSha: reviewSnapshots.headSha,
        unitStorage: reviewSnapshots.unitStorage,
      })
      .from(reviewSnapshots)
      .where(
        and(
          eq(reviewSnapshots.pullRequestId, pullRequestId),
          publishedSnapshot(),
        ),
      )
      .orderBy(desc(reviewSnapshots.version))
      .limit(2),
  ]);
  if (!snapshot) return { snapshot: null, files: [] };
  const files = await loadFileReviewFacts(
    db,
    userId,
    snapshot,
    previous?.id ?? null,
  );
  return {
    snapshot: {
      id: snapshot.id,
      headSha: snapshot.headSha,
      version: snapshot.version,
    },
    files: files.map(({ unitFacts, ...file }) => {
      let unitStates = "";
      for (const facts of unitFacts) {
        unitStates += encodeReaderUnitState(
          memberReviewState(facts, snapshot.version),
        );
      }
      return { ...file, unitStates };
    }),
  };
}

/**
 * Reads the units of one file in a snapshot, in the order the index lists
 * their states, with the whole-file context the reader reveals around them.
 *
 * Sources stay out of the response; the client downloads the ranges from the
 * authorized source endpoint, as the review workspace does.
 */
export async function readerFile(
  db: Database,
  userId: string,
  input: { pullRequestId: string; snapshotId: string; path: string },
) {
  const [, [snapshot]] = await Promise.all([
    assertAccessiblePullRequest(db, userId, input.pullRequestId),
    db
      .select({
        id: reviewSnapshots.id,
        pullRequestId: reviewSnapshots.pullRequestId,
        version: reviewSnapshots.version,
        headSha: reviewSnapshots.headSha,
        unitStorage: reviewSnapshots.unitStorage,
      })
      .from(reviewSnapshots)
      .where(
        and(
          eq(reviewSnapshots.id, input.snapshotId),
          eq(reviewSnapshots.pullRequestId, input.pullRequestId),
        ),
      )
      .limit(1),
  ]);
  if (!snapshot) throw new TRPCError({ code: "NOT_FOUND" });
  // Units read from versions carry whether they existed before in their
  // flags, so only a snapshot read from rows looks at the one before it.
  const previousSnapshotId = readsUnitVersions(snapshot)
    ? null
    : await precedingSnapshotId(db, snapshot);
  const rows = await loadFileUnitsWithReviewFacts(
    db,
    userId,
    snapshot,
    previousSnapshotId,
    input.path,
    READER_UNIT_COLUMNS,
  );
  const units = [];
  let context: ReturnType<typeof workspaceFileContext> | null = null;
  for (const { unit, fileContext, facts } of rows) {
    if (fileContext) {
      context ??= workspaceFileContext({
        ...unit,
        source: "",
        previousSource: null,
      });
      continue;
    }
    units.push({
      ...unit,
      source: "",
      previousSource: null as string | null,
      ...memberReviewState(facts, snapshot.version),
    });
  }
  return { units, context };
}
