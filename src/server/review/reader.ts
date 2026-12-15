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
import { publishedSnapshot } from "~/server/review/published-snapshots";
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
        publishedSnapshot(),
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
        publishedSnapshot(priorSnapshots),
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

/** Bits of one unit's review-state flags, packed into a character. */
const UNIT_FLAG = {
  signed: 1,
  signedBeforeSnapshot: 2,
  waiting: 4,
  existedBefore: 8,
  requiresReReview: 16,
  changedSinceSignOff: 32,
} as const;

/** The first character of the packed flags; every flag set stays in ASCII. */
const UNIT_FLAG_BASE = 48;

/** Writes a flag value into the statement as a literal rather than a parameter. */
function flagLiteral(value: number) {
  return sql.raw(String(value));
}

/** Unpacks the review-state columns of one unit from its flag character. */
function unitStateRowFromFlags(character: string): UnitStateRow {
  const flags = character.charCodeAt(0) - UNIT_FLAG_BASE;
  return {
    signOffPreserved:
      flags & UNIT_FLAG.signed
        ? Boolean(flags & UNIT_FLAG.signedBeforeSnapshot)
        : null,
    waiting: Boolean(flags & UNIT_FLAG.waiting),
    existedBefore: Boolean(flags & UNIT_FLAG.existedBefore),
    requiresReReview: Boolean(flags & UNIT_FLAG.requiresReReview),
    changedSinceSignOff: Boolean(flags & UNIT_FLAG.changedSinceSignOff),
  };
}

/**
 * Lists a snapshot's files with the review-state flags of their units for one
 * reviewer, in a single statement.
 *
 * Each unit answers its state through the same index probes as
 * {@link unitStateColumns}, so the work grows with the snapshot's units and
 * never with the reviewer's history or the pull request's earlier snapshots.
 * Each state is referenced once below, because the planner inlines the
 * subquery and would otherwise run a probe once per reference. The states
 * are then packed into one flag character per unit and gathered
 * per file in review order, so a whole repository crosses the wire as one
 * short row per file rather than a row per unit.
 */
async function readerIndexFiles(
  db: Database,
  userId: string,
  snapshot: ReaderSnapshot,
  previousSnapshotId: string | null,
) {
  const state = unitStateColumns(db, userId, snapshot, previousSnapshotId);
  const units = db
    .select({
      path: reviewUnits.path,
      reviewOrder: reviewUnits.reviewOrder,
      id: reviewUnits.id,
      signOffPreserved: sql<boolean | null>`${state.signOffPreserved}`.as(
        "signOffPreserved",
      ),
      waiting: sql<boolean>`${state.waiting}`.as("waiting"),
      existedBefore: sql<boolean>`${state.existedBefore}`.as("existedBefore"),
      changedSinceSignOff: sql<boolean>`${state.changedSinceSignOff}`.as(
        "changedSinceSignOff",
      ),
      requiresReReview: reviewUnits.requiresReReview,
    })
    .from(reviewUnits)
    .innerJoin(reviewSnapshots, eq(reviewUnits.snapshotId, reviewSnapshots.id))
    .where(
      and(
        eq(reviewUnits.snapshotId, snapshot.id),
        sql`${reviewUnits.kind} <> 'file'`,
      ),
    )
    .as("reader_unit_state");
  const unitFlags = db
    .select({
      path: units.path,
      flags: sql<string>`string_agg(
        chr(
          ${flagLiteral(UNIT_FLAG_BASE)}
          + coalesce(
              ${units.signOffPreserved}::int
                * ${flagLiteral(UNIT_FLAG.signedBeforeSnapshot)}
                + ${flagLiteral(UNIT_FLAG.signed)},
              0
            )
          + case when ${units.waiting}
              then ${flagLiteral(UNIT_FLAG.waiting)} else 0 end
          + case when ${units.existedBefore}
              then ${flagLiteral(UNIT_FLAG.existedBefore)} else 0 end
          + case when ${units.requiresReReview}
              then ${flagLiteral(UNIT_FLAG.requiresReReview)} else 0 end
          + case when ${units.changedSinceSignOff}
              then ${flagLiteral(UNIT_FLAG.changedSinceSignOff)} else 0 end
        ),
        ''
        order by ${units.reviewOrder}, ${units.id}
      )`.as("flags"),
    })
    .from(units)
    .groupBy(units.path)
    .as("reader_unit_flags");
  return db
    .select({
      id: snapshotFiles.id,
      path: snapshotFiles.path,
      previousPath: snapshotFiles.previousPath,
      changeType: snapshotFiles.changeType,
      additions: snapshotFiles.additions,
      deletions: snapshotFiles.deletions,
      isBinary: snapshotFiles.isBinary,
      skipReason: snapshotFiles.skipReason,
      unitFlags: unitFlags.flags,
    })
    .from(snapshotFiles)
    .leftJoin(unitFlags, eq(unitFlags.path, snapshotFiles.path))
    .where(eq(snapshotFiles.snapshotId, snapshot.id));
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
  const files = await readerIndexFiles(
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
    files: files.map(({ unitFlags, ...file }) => {
      let unitStates = "";
      for (const character of unitFlags ?? "") {
        unitStates += encodeReaderUnitState(
          readerUnitState(unitStateRowFromFlags(character), snapshot.version),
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
