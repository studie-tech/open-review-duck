import { TRPCError } from "@trpc/server";
import { and, asc, desc, eq, exists, isNull, lt, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import {
  pullRequests,
  repositories,
  reviewSnapshots,
  reviewUnits,
  reviewWaits,
  signOffs,
  snapshotFiles,
  workspaceMembers,
} from "@/drizzle/schema";
import {
  encodeReaderUnitState,
  type ReaderRevisionState,
  type ReaderSignOffOrigin,
  type ReaderUnitStatus,
} from "~/lib/reader-index";
import type { db as database } from "~/server/db";
import { accessiblePullRequest } from "~/server/review/provider-thread";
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
      ),
    )
    .orderBy(desc(reviewSnapshots.version))
    .limit(1);
  return previous?.id ?? null;
}

/**
 * Finds the reviewer's active sign-off on the same stable key as the outer
 * review unit in an earlier snapshot of its pull request.
 *
 * The lookup is correlated with the outer unit, so Postgres answers it with a
 * few index probes per unit instead of reading every sign-off the reviewer
 * has carried forward across revisions. A first snapshot has nothing earlier.
 */
export function priorSignOffOfUnit(
  db: Database,
  userId: string,
  snapshot: Pick<ReaderSnapshot, "pullRequestId" | "version">,
) {
  if (snapshot.version <= 1) return undefined;
  const priorSnapshots = alias(reviewSnapshots, "prior_snapshot");
  const priorUnits = alias(reviewUnits, "prior_unit");
  const priorSignOffs = alias(signOffs, "prior_sign_off");
  return db
    .select({ id: priorSignOffs.id })
    .from(priorSnapshots)
    .innerJoin(
      priorUnits,
      and(
        eq(priorUnits.snapshotId, priorSnapshots.id),
        eq(priorUnits.stableKey, reviewUnits.stableKey),
      ),
    )
    .innerJoin(priorSignOffs, eq(priorSignOffs.unitId, priorUnits.id))
    .where(
      and(
        eq(priorSnapshots.pullRequestId, snapshot.pullRequestId),
        lt(priorSnapshots.version, snapshot.version),
        eq(priorSignOffs.userId, userId),
        isNull(priorSignOffs.invalidatedAt),
      ),
    );
}

/**
 * Per-unit review-state columns for one reviewer, answered by index probes.
 *
 * Each column looks a unit up by its own id or stable key, so the cost grows
 * with the units read rather than with the reviewer's whole sign-off history.
 * "Changed since your sign-off" is only asked of units a later revision
 * changed, and only of the snapshots before this one.
 */
function unitStateColumns(
  db: Database,
  userId: string,
  snapshot: ReaderSnapshot,
  previousSnapshotId: string | null,
) {
  const previousUnits = alias(reviewUnits, "reader_previous_unit");
  const signedOffAt = db
    .select({ earliest: sql`min(${signOffs.signedOffAt})` })
    .from(signOffs)
    .where(
      and(
        eq(signOffs.unitId, reviewUnits.id),
        eq(signOffs.userId, userId),
        isNull(signOffs.invalidatedAt),
      ),
    );
  const wait = db
    .select({ unitId: reviewWaits.unitId })
    .from(reviewWaits)
    .where(
      and(
        eq(reviewWaits.unitId, reviewUnits.id),
        eq(reviewWaits.userId, userId),
      ),
    );
  const previousUnit = previousSnapshotId
    ? db
        .select({ id: previousUnits.id })
        .from(previousUnits)
        .where(
          and(
            eq(previousUnits.snapshotId, previousSnapshotId),
            eq(previousUnits.stableKey, reviewUnits.stableKey),
          ),
        )
    : undefined;
  const priorSignOff = priorSignOffOfUnit(db, userId, snapshot);
  return {
    // Null when the reviewer holds no active sign-off; otherwise whether the
    // earliest one predates this snapshot and was carried into it.
    signOffPreserved: sql<
      boolean | null
    >`(${signedOffAt}) < ${reviewSnapshots.createdAt}`,
    waiting: sql<boolean>`${exists(wait)}`,
    existedBefore: previousUnit
      ? sql<boolean>`${exists(previousUnit)}`
      : sql<boolean>`false`,
    changedSinceSignOff: priorSignOff
      ? sql<boolean>`case when ${reviewUnits.requiresReReview} then ${exists(priorSignOff)} else false end`
      : sql<boolean>`false`,
    requiresReReview: reviewUnits.requiresReReview,
  };
}

/** The raw review-state columns one unit row carries. */
interface UnitStateRow {
  signOffPreserved: boolean | null;
  waiting: boolean;
  existedBefore: boolean;
  changedSinceSignOff: boolean;
  requiresReReview: boolean;
}

/**
 * Resolves one unit's review state the way the review workspace does: a wait
 * outranks a sign-off, and a sign-off outranks a change since the last one.
 */
export function readerUnitState(row: UnitStateRow, snapshotVersion: number) {
  const status: ReaderUnitStatus = row.waiting
    ? "waiting"
    : row.signOffPreserved !== null
      ? "signed_off"
      : row.changedSinceSignOff
        ? "changed"
        : "pending";
  const signOffOrigin: ReaderSignOffOrigin =
    row.signOffPreserved === null
      ? "none"
      : row.signOffPreserved
        ? "preserved"
        : "current";
  const revisionState: ReaderRevisionState =
    snapshotVersion === 1
      ? "initial"
      : !row.existedBefore
        ? "new"
        : row.requiresReReview
          ? "updated"
          : "unchanged";
  return {
    status,
    signOffOrigin,
    revisionState,
    changedSinceSignOff: row.changedSinceSignOff,
  };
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
      })
      .from(reviewSnapshots)
      .where(eq(reviewSnapshots.pullRequestId, pullRequestId))
      .orderBy(desc(reviewSnapshots.version))
      .limit(2),
  ]);
  if (!snapshot) return { snapshot: null, files: [] };
  const [files, units] = await Promise.all([
    db
      .select({
        id: snapshotFiles.id,
        path: snapshotFiles.path,
        previousPath: snapshotFiles.previousPath,
        changeType: snapshotFiles.changeType,
        additions: snapshotFiles.additions,
        deletions: snapshotFiles.deletions,
        isBinary: snapshotFiles.isBinary,
        skipReason: snapshotFiles.skipReason,
      })
      .from(snapshotFiles)
      .where(eq(snapshotFiles.snapshotId, snapshot.id)),
    // A few index probes per unit run in tens of milliseconds, but over a
    // whole repository the planner's estimate passes the JIT threshold, and
    // compiling the query would take several times longer than running it.
    db.transaction(async (tx) => {
      await tx.execute(sql`set local jit = off`);
      return tx
        .select({
          path: reviewUnits.path,
          ...unitStateColumns(db, userId, snapshot, previous?.id ?? null),
        })
        .from(reviewUnits)
        .innerJoin(
          reviewSnapshots,
          eq(reviewUnits.snapshotId, reviewSnapshots.id),
        )
        .where(
          and(
            eq(reviewUnits.snapshotId, snapshot.id),
            sql`${reviewUnits.kind} <> 'file'`,
          ),
        )
        .orderBy(asc(reviewUnits.reviewOrder), asc(reviewUnits.id));
    }),
  ]);
  const statesByPath = new Map<string, string[]>();
  for (const unit of units) {
    const code = encodeReaderUnitState(readerUnitState(unit, snapshot.version));
    const states = statesByPath.get(unit.path);
    if (states) states.push(code);
    else statesByPath.set(unit.path, [code]);
  }
  return {
    snapshot: {
      id: snapshot.id,
      headSha: snapshot.headSha,
      version: snapshot.version,
    },
    files: files.map((file) => ({
      ...file,
      unitStates: statesByPath.get(file.path)?.join("") ?? "",
    })),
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
  const previousSnapshotId = await precedingSnapshotId(db, snapshot);
  const rows = await db
    .select({
      id: reviewUnits.id,
      path: reviewUnits.path,
      language: reviewUnits.language,
      kind: reviewUnits.kind,
      name: reviewUnits.name,
      startLine: reviewUnits.startLine,
      endLine: reviewUnits.endLine,
      changeType: reviewUnits.changeType,
      changedLineCount: reviewUnits.changedLineCount,
      relatedRanges: reviewUnits.relatedRanges,
      currentBlobId: reviewUnits.currentBlobId,
      previousBlobId: reviewUnits.previousBlobId,
      startByte: reviewUnits.startByte,
      endByte: reviewUnits.endByte,
      previousStartByte: reviewUnits.previousStartByte,
      previousEndByte: reviewUnits.previousEndByte,
      ...unitStateColumns(db, userId, snapshot, previousSnapshotId),
    })
    .from(reviewUnits)
    .innerJoin(reviewSnapshots, eq(reviewUnits.snapshotId, reviewSnapshots.id))
    .where(
      and(
        eq(reviewUnits.snapshotId, snapshot.id),
        eq(reviewUnits.path, input.path),
      ),
    )
    .orderBy(asc(reviewUnits.reviewOrder), asc(reviewUnits.id));
  const units = [];
  let context: ReturnType<typeof workspaceFileContext> | null = null;
  for (const {
    signOffPreserved,
    waiting,
    existedBefore,
    changedSinceSignOff,
    requiresReReview,
    ...unit
  } of rows) {
    if (unit.kind === "file") {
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
      ...readerUnitState(
        {
          signOffPreserved,
          waiting,
          existedBefore,
          changedSinceSignOff,
          requiresReReview,
        },
        snapshot.version,
      ),
    });
  }
  return { units, context };
}
