/**
 * Every read of a snapshot's review units, and of one reviewer's state on
 * them, goes through this module.
 *
 * A snapshot holds an ordered set of members, one per review unit: the unit's
 * own payload (its path, kind, ranges, hashes and source blobs) together with
 * what only the snapshot knows about it (its review order, depth, file and
 * whether a revision changed it). A reviewer's state on a member is derived
 * from their active sign-offs and waits.
 *
 * Callers read members, unit columns, units named by a client, and a
 * reviewer's sign-offs and waits on units through the functions below. A
 * statement that writes sign-offs, waits or concept membership keeps its own
 * SQL but finds the units it writes through this module. Synchronization and
 * retention, which create and delete units, read them directly.
 *
 * A snapshot lists its members in the unit arrays of its `snapshot_file`
 * rows, and each member's payload is a `review_unit_version` that every
 * snapshot holding the same code shares (see `versioned-units.ts`). A unit's
 * id is its version id, and a reviewer's state on it is keyed by its stable
 * key and hashes: `(pullRequestId, userId, stableKey, semanticHash)` for a
 * sign-off and `(pullRequestId, userId, stableKey, contentHash)` for a wait.
 * Comments, AI jobs and findings name their version. Statements that write
 * review state resolve the ids a client sends with
 * {@link writableVersionsForMember}.
 *
 * Contracts every implementation keeps:
 * - A unit names the same code in every snapshot that holds it, and its
 *   `snapshotId` is the snapshot it was read from or, for an id a client
 *   named, the newest published snapshot that holds it.
 * - Within a snapshot a stable key names at most one member.
 * - Members are returned in review order unless a caller asks for no order.
 * - A file context (a unit of kind `file`) is a member, but it is never
 *   reviewed; "reviewable" members exclude it.
 */
import { TRPCError } from "@trpc/server";
import {
  type AnyColumn,
  and,
  desc,
  eq,
  getTableColumns,
  inArray,
  isNull,
  or,
  type SQL,
  type SQLWrapper,
  sql,
  type Table,
} from "drizzle-orm";
import type { SelectedFields } from "drizzle-orm/pg-core";
import type { SelectResult } from "drizzle-orm/query-builders/select.types";
import {
  providerConnections,
  pullRequests,
  repositories,
  reviewComments,
  reviewConcepts,
  reviewSnapshots,
  reviewUnitVersions,
  reviewWaits,
  signOffs,
  snapshotFiles,
  workspaceMembers,
} from "@/drizzle/schema";
import type {
  ReaderRevisionState,
  ReaderSignOffOrigin,
  ReaderUnitStatus,
} from "~/lib/reader-index";
import type { db as database } from "~/server/db";
import {
  type ConceptMemberRow,
  type FactFlagBits,
  type LatestVersion,
  latestVersionsByStableKey,
  loadVersionedConceptMemberRows,
  loadVersionedConceptMembers,
  loadVersionedMembers,
  loadVersionedUnits,
  namedVersionColumns,
  newAndChangedMembers,
  type ReviewUnitColumn,
  type ReviewUnitFields,
  type ReviewUnitKind,
  type ReviewUnitRow,
  resolvedPairs,
  resolveVersions,
  signedOffSincePublication,
  signedVersions,
  versionedFileReviewFacts,
  versionedFileUnitsWithFacts,
  versionedLayoutMemberIds,
  versionedReviewCounts,
  type WritableVersion,
  waitedVersions,
  writableVersions,
} from "~/server/review/versioned-units";

export type {
  LatestVersion,
  ReviewUnitColumn,
  ReviewUnitKind,
  ReviewUnitRow,
  WritableVersion,
};

type Database = typeof database;
type Transaction = Parameters<Parameters<Database["transaction"]>[0]>[0];
type Reader = Database | Transaction;
type SelectReader = Pick<Database, "select">;
type ExecuteReader = Pick<Reader, "execute">;

/** Picks review-unit columns, as a relational query's `columns` does. */
export type ReviewUnitColumns = { readonly [Key in ReviewUnitColumn]?: true };

/** The row a column selection returns; every column when none is given. */
export type SelectedReviewUnit<Columns extends ReviewUnitColumns | undefined> =
  Columns extends ReviewUnitColumns
    ? { [Key in keyof Columns & ReviewUnitColumn]: ReviewUnitRow[Key] }
    : ReviewUnitRow;

// ---------------------------------------------------------------------------
// Members and their units
// ---------------------------------------------------------------------------

/**
 * Where units are read from: one snapshot, several, the members of one
 * snapshot file, or units a caller already names by id.
 */
export type SnapshotUnitScope =
  | { snapshotId: string }
  | { snapshotIds: readonly string[] }
  | { snapshotFileId: string }
  | { unitIds: readonly string[] };

/** Narrows and orders the units of a scope. */
export interface SnapshotUnitQuery<
  Columns extends ReviewUnitColumns | undefined,
> {
  /** The unit columns to return; every column when omitted. */
  columns?: Columns;
  /**
   * Only these units, as ids or as a subquery that selects ids. A scope of
   * named units takes them as a list.
   */
  ids?: readonly string[] | SQLWrapper;
  /** Only units of these paths. */
  paths?: readonly string[];
  /** Only units with one of these names. */
  names?: readonly string[];
  /**
   * `reviewable` leaves file contexts out, `fileContexts` returns only them,
   * and `all` (the default) returns both.
   */
  include?: "all" | "reviewable" | "fileContexts";
  /** Leaves units of these kinds out. */
  excludeKinds?: readonly ReviewUnitKind[];
  /**
   * `review` (the default) orders by review order, `reviewThenId` breaks ties
   * by id, and `none` leaves the order to the database.
   */
  order?: "review" | "reviewThenId" | "none";
  /** Returns at most this many units. */
  limit?: number;
}

/**
 * Reads the units of a scope with the chosen columns.
 *
 * Rows are shaped like stored review units, so they can be hydrated with
 * their sources, presented as file contexts, or exported unchanged.
 */
export async function loadSnapshotUnits<
  const Columns extends ReviewUnitColumns | undefined = undefined,
>(
  db: Pick<Reader, "select" | "execute">,
  scope: SnapshotUnitScope,
  query: SnapshotUnitQuery<Columns> = {},
): Promise<SelectedReviewUnit<Columns>[]> {
  const requested = query.columns
    ? (Object.keys(query.columns) as ReviewUnitColumn[])
    : undefined;
  if (!("unitIds" in scope)) {
    return (await loadVersionedUnits(
      db,
      "snapshotFileId" in scope
        ? { snapshotFileId: scope.snapshotFileId }
        : {
            snapshotIds:
              "snapshotId" in scope ? [scope.snapshotId] : scope.snapshotIds,
          },
      { ...query, columns: requested },
    )) as SelectedReviewUnit<Columns>[];
  }
  if (query.ids !== undefined && !Array.isArray(query.ids)) {
    throw new Error("Named units are narrowed by a list of ids");
  }
  // The caller's own id filter narrows the named units before they are
  // resolved.
  const callerIds = query.ids as readonly string[] | undefined;
  const unitIds = callerIds
    ? scope.unitIds.filter((id) => callerIds.includes(id))
    : scope.unitIds;
  const resolved = await resolveVersions(db, unitIds);
  const versionsBySnapshot = new Map<string, string[]>();
  for (const { snapshotId, versionId } of resolved) {
    const versions = versionsBySnapshot.get(snapshotId);
    if (versions) versions.push(versionId);
    else versionsBySnapshot.set(snapshotId, [versionId]);
  }
  // Units of several snapshots are merged in review order, which needs the
  // columns that order is read from.
  const columns =
    requested && query.order !== "none" && versionsBySnapshot.size > 1
      ? [
          ...new Set<ReviewUnitColumn>([
            ...requested,
            "reviewOrder",
            ...(query.order === "reviewThenId" ? (["id"] as const) : []),
          ]),
        ]
      : requested;
  const parts = await Promise.all(
    [...versionsBySnapshot].map(([snapshotId, versionIds]) =>
      loadVersionedUnits(
        db,
        { snapshotIds: [snapshotId] },
        { ...query, columns, ids: versionIds },
      ),
    ),
  );
  return mergedUnits(parts, query, requested) as SelectedReviewUnit<Columns>[];
}

/**
 * Merges units read in parts, each already in the query's order, into that
 * order, keeps at most the query's limit, and leaves out the columns added
 * only to order them.
 */
function mergedUnits(
  parts: readonly (readonly Record<string, unknown>[])[],
  query: Pick<SnapshotUnitQuery<undefined>, "order" | "limit">,
  requested: readonly ReviewUnitColumn[] | undefined,
) {
  const filled = parts.filter((part) => part.length > 0);
  let units = filled.flat();
  if (filled.length > 1 && query.order !== "none") {
    units = units.sort(
      (left, right) =>
        Number(left.reviewOrder) - Number(right.reviewOrder) ||
        (query.order === "reviewThenId"
          ? String(left.id) < String(right.id)
            ? -1
            : String(left.id) > String(right.id)
              ? 1
              : 0
          : 0),
    );
  }
  units = limited(units, query.limit);
  if (!requested || filled.length <= 1 || query.order === "none") {
    return units;
  }
  const added = ["reviewOrder", "id"].filter(
    (column) => !requested.includes(column as ReviewUnitColumn),
  );
  if (added.length === 0) return units;
  return units.map((unit) => {
    const kept: Record<string, unknown> = {};
    for (const column of requested) kept[column] = unit[column];
    return kept;
  });
}

/** What a snapshot records about one member, apart from its unit's payload. */
export interface SnapshotMember {
  id: string;
  stableKey: string;
  path: string;
  snapshotFileId: string;
  reviewOrder: number;
  depth: number;
  requiresReReview: boolean;
  /** A whole-file context, which is read around units but never reviewed. */
  fileContext: boolean;
}

/**
 * Lists a snapshot's members, optionally only those of some paths, in
 * review order unless asked otherwise.
 */
export function loadSnapshotMembers(
  db: SelectReader,
  snapshotId: string,
  options: {
    paths?: readonly string[];
    includeFileContexts?: boolean;
    order?: "review" | "none";
  } = {},
): Promise<SnapshotMember[]> {
  return loadVersionedMembers(db, snapshotId, options);
}

// ---------------------------------------------------------------------------
// Units a client names
// ---------------------------------------------------------------------------

/** The tables a selection over client-named units may read columns from. */
export interface NamedUnitTables {
  unit: ReviewUnitFields;
  snapshot: typeof reviewSnapshots;
  pullRequest: typeof pullRequests;
  repository: typeof repositories;
}

/** The tables a selection over client-named units and their provider may read. */
export interface NamedUnitProviderTables extends NamedUnitTables {
  connection: typeof providerConnections;
}

/** The tables of a selection over client-named units, by their key. */
const NAMED_UNIT_TABLES = {
  snapshot: reviewSnapshots,
  pullRequest: pullRequests,
  repository: repositories,
} as const;

/** Keeps the first of rows whose selected values are all equal. */
function distinctRows<Row>(rows: readonly Row[]) {
  const seen = new Set<string>();
  return rows.filter((row) => {
    const key = JSON.stringify(row);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/** Marks which joined tables can be missing from a row. */
type JoinedTables<
  Tables extends object,
  Nullable extends keyof Tables = never,
> = {
  [Key in keyof Tables as Tables[Key] extends Table
    ? Tables[Key]["_"]["name"]
    : never]: Key extends Nullable ? "nullable" : "not-null";
};

/** The rows a selection over client-named units returns. */
export type NamedUnitRow<Selection extends SelectedFields> = SelectResult<
  Selection,
  "partial",
  JoinedTables<NamedUnitTables>
>;

/** The rows a selection over client-named units and their provider returns. */
export type NamedUnitProviderRow<Selection extends SelectedFields> =
  SelectResult<
    Selection,
    "partial",
    JoinedTables<NamedUnitProviderTables, "connection">
  >;

/** Narrows the units a client names. */
export interface NamedUnitOptions {
  /** Only units of the snapshot the pull request is currently at. */
  currentRevision?: boolean;
  /** Returns each selected row once. */
  distinct?: boolean;
  /** Returns at most this many rows. */
  limit?: number;
}

/** Keeps units of one reviewer's workspaces, optionally only current ones. */
function reviewerScope(userId: string, options: NamedUnitOptions) {
  return and(
    options.currentRevision
      ? eq(reviewSnapshots.headSha, pullRequests.headSha)
      : undefined,
    options.currentRevision
      ? eq(reviewSnapshots.baseSha, pullRequests.baseSha)
      : undefined,
    eq(workspaceMembers.userId, userId),
  );
}

/**
 * Resolves units a client names to the snapshot, pull request and repository
 * they belong to, and keeps only those the reviewer's workspaces can reach.
 *
 * The caller picks the columns, so each request reads exactly what it needs in
 * one statement. A unit that does not exist or that the reviewer cannot reach
 * is simply absent.
 */
export async function resolveUnitsForMember<Selection extends SelectedFields>(
  db: Pick<Reader, "select" | "selectDistinct" | "execute">,
  userId: string,
  unitIds: readonly string[],
  select: (tables: NamedUnitTables) => Selection,
  options: NamedUnitOptions = {},
): Promise<NamedUnitRow<Selection>[]> {
  const versions = await resolveVersions(db, [...new Set(unitIds)]);
  if (versions.length === 0) return [];
  const fields = select({
    ...NAMED_UNIT_TABLES,
    unit: namedVersionColumns(),
  }) as SelectedFields;
  const query = (
    options.distinct ? db.selectDistinct(fields) : db.select(fields)
  )
    .from(reviewUnitVersions)
    .innerJoin(
      reviewSnapshots,
      eq(reviewSnapshots.pullRequestId, reviewUnitVersions.pullRequestId),
    )
    .innerJoin(snapshotFiles, listedIn())
    .innerJoin(pullRequests, eq(reviewSnapshots.pullRequestId, pullRequests.id))
    .innerJoin(repositories, eq(pullRequests.repositoryId, repositories.id))
    .innerJoin(
      workspaceMembers,
      eq(repositories.workspaceId, workspaceMembers.workspaceId),
    )
    .where(and(resolvedPairs(versions), reviewerScope(userId, options)));
  const rows = await (options.limit === undefined
    ? query
    : query.limit(options.limit));
  return (options.distinct
    ? distinctRows(rows)
    : rows) as unknown as NamedUnitRow<Selection>[];
}

/** Keeps at most `limit` rows, or all of them without a limit. */
function limited<Row>(rows: Row[], limit: number | undefined) {
  return limit === undefined ? rows : rows.slice(0, limit);
}

/** Joins a version to the snapshot file that lists it in a joined snapshot. */
function listedIn() {
  return and(
    eq(snapshotFiles.snapshotId, reviewSnapshots.id),
    eq(snapshotFiles.path, reviewUnitVersions.path),
    sql`${reviewUnitVersions.id} = any(${snapshotFiles.unitIds})`,
  );
}

/**
 * Resolves client-named units as {@link resolveUnitsForMember} does, together
 * with the provider connection of their repository.
 *
 * The connection is null for a repository without one, such as a local one.
 */
export async function resolveUnitsWithProviderForMember<
  Selection extends SelectedFields,
>(
  db: Pick<Reader, "select" | "execute">,
  userId: string,
  unitIds: readonly string[],
  select: (tables: NamedUnitProviderTables) => Selection,
  options: Omit<NamedUnitOptions, "distinct"> = {},
): Promise<NamedUnitProviderRow<Selection>[]> {
  const versions = await resolveVersions(db, [...new Set(unitIds)]);
  if (versions.length === 0) return [];
  const query = db
    .select(
      select({
        ...NAMED_UNIT_TABLES,
        connection: providerConnections,
        unit: namedVersionColumns(),
      }) as SelectedFields,
    )
    .from(reviewUnitVersions)
    .innerJoin(
      reviewSnapshots,
      eq(reviewSnapshots.pullRequestId, reviewUnitVersions.pullRequestId),
    )
    .innerJoin(snapshotFiles, listedIn())
    .innerJoin(pullRequests, eq(reviewSnapshots.pullRequestId, pullRequests.id))
    .innerJoin(repositories, eq(pullRequests.repositoryId, repositories.id))
    .leftJoin(
      providerConnections,
      eq(repositories.connectionId, providerConnections.id),
    )
    .innerJoin(
      workspaceMembers,
      eq(repositories.workspaceId, workspaceMembers.workspaceId),
    )
    .where(and(resolvedPairs(versions), reviewerScope(userId, options)));
  return (await (options.limit === undefined
    ? query
    : query.limit(
        options.limit,
      ))) as unknown as NamedUnitProviderRow<Selection>[];
}

/**
 * Reads the review keys of the unit versions among these ids, with their
 * complexity and the pull request each belongs to; an id that names no
 * version is absent. Callers have already authorized the units.
 */
export function reviewKeysOfVersions(
  db: Pick<Reader, "select">,
  unitIds: readonly string[],
) {
  if (unitIds.length === 0) return Promise.resolve([]);
  return db
    .select({
      id: reviewUnitVersions.id,
      pullRequestId: reviewUnitVersions.pullRequestId,
      stableKey: reviewUnitVersions.stableKey,
      semanticHash: reviewUnitVersions.semanticHash,
      contentHash: reviewUnitVersions.contentHash,
      complexity: reviewUnitVersions.complexity,
      repositoryId: pullRequests.repositoryId,
      number: pullRequests.number,
      externalId: pullRequests.externalId,
    })
    .from(reviewUnitVersions)
    .innerJoin(
      pullRequests,
      eq(reviewUnitVersions.pullRequestId, pullRequests.id),
    )
    .where(inArray(reviewUnitVersions.id, [...new Set(unitIds)]));
}

/**
 * Maps ids a client named units of one pull request by, versions of any of
 * its snapshots, to their stable keys. The newest member with that stable
 * key is the unit such an id stands for; an id that names no version of the
 * pull request is absent.
 */
export async function stableKeysOfNamedUnits(
  db: Pick<Reader, "select">,
  pullRequestId: string,
  unitIds: readonly string[],
): Promise<Map<string, string>> {
  const ids = [...new Set(unitIds)];
  if (ids.length === 0) return new Map();
  const versions = await db
    .select({
      id: reviewUnitVersions.id,
      stableKey: reviewUnitVersions.stableKey,
    })
    .from(reviewUnitVersions)
    .where(
      and(
        inArray(reviewUnitVersions.id, ids),
        eq(reviewUnitVersions.pullRequestId, pullRequestId),
      ),
    );
  return new Map(versions.map(({ id, stableKey }) => [id, stableKey]));
}

/**
 * Lists which of these ids name a unit version; an id that names none is
 * absent. Callers have already authorized the units.
 */
export async function unitVersionIdsAmong(
  db: Pick<Reader, "select">,
  unitIds: readonly string[],
): Promise<Set<string>> {
  const ids = [...new Set(unitIds)];
  if (ids.length === 0) return new Set();
  const versions = await db
    .select({ id: reviewUnitVersions.id })
    .from(reviewUnitVersions)
    .where(inArray(reviewUnitVersions.id, ids));
  return new Set(versions.map(({ id }) => id));
}

/**
 * Reports whether one snapshot lists a unit a client names, so a record
 * written about it on that snapshot names code the snapshot holds.
 */
export async function snapshotListsUnit(
  db: Pick<Reader, "select" | "execute">,
  snapshotId: string,
  unitId: string,
) {
  const [member] = await loadVersionedUnits(
    db,
    { snapshotIds: [snapshotId] },
    { columns: ["id"], ids: [unitId], order: "none", limit: 1 },
  );
  return member !== undefined;
}

/**
 * Matches the AI jobs about one unit a client names: a job is about every
 * snapshot that holds the code it was asked about.
 */
export function aiJobsAboutUnit(
  columns: { unitVersionId: AnyColumn },
  unitId: string,
) {
  return eq(columns.unitVersionId, unitId);
}

/** Matches AI jobs about no one unit, such as a pull request's review. */
export function aiJobsAboutNoUnit(columns: { unitVersionId: AnyColumn }) {
  return isNull(columns.unitVersionId);
}

/**
 * Maps the stable keys of a snapshot's units in these files to the
 * `review_unit_version` ids the files list for them, in one read of the files'
 * unit arrays.
 */
export async function unitVersionIdsByStableKey(
  db: Pick<Reader, "execute">,
  snapshotId: string,
  paths: readonly string[],
): Promise<Map<string, string>> {
  if (paths.length === 0) return new Map();
  const { rows } = await db.execute<{ stableKey: string; id: string }>(sql`
    select version."stableKey", version.id
    from ${snapshotFiles} file
    cross join lateral unnest(file."unitIds") as member(id)
    join ${reviewUnitVersions} version on version.id = member.id
    where file."snapshotId" = ${snapshotId}
      and file.path = any(${sql.param([...new Set(paths)])}::text[])`);
  return new Map(rows.map(({ stableKey, id }) => [stableKey, id]));
}

/**
 * Chooses which unit a sign-off on `requested` is saved on.
 *
 * Only an unchanged successor inherits approval: the newest member with the
 * same stable key is chosen when its semantic hash matches and no revision
 * changed what it depends on. Otherwise the version actually reviewed is
 * saved, and changed or removed code stays pending in the newest view.
 */
export function signOffTarget<
  Unit extends { id: string; semanticHash: string },
>(
  requested: Unit,
  latest: (Unit & { requiresReReview: boolean }) | undefined,
): Unit {
  return latest?.semanticHash === requested.semanticHash &&
    (latest.id === requested.id || !latest.requiresReReview)
    ? latest
    : requested;
}

/**
 * Matches the review comments recorded on one pull request, optionally only
 * those on one file, whichever revision they were written on: a comment
 * carries its pull request and path itself.
 */
export function pullRequestComments(pullRequestId: string, path?: string) {
  return and(
    eq(reviewComments.pullRequestId, pullRequestId),
    path === undefined ? undefined : eq(reviewComments.path, path),
  );
}

/**
 * Reads the comments ReviewDuck published on one pull request, with the
 * file each sits on and the version it was written on, null once that
 * version was collected.
 */
export function publishedPullRequestComments(
  db: SelectReader,
  pullRequestId: string,
) {
  return db
    .select({
      unitId: reviewComments.unitVersionId,
      userId: reviewComments.userId,
      line: reviewComments.line,
      path: reviewComments.path,
      providerExternalId: reviewComments.providerExternalId,
      providerCommentExternalId: reviewComments.providerCommentExternalId,
    })
    .from(reviewComments)
    .where(
      and(
        eq(reviewComments.status, "published"),
        eq(reviewComments.pullRequestId, pullRequestId),
      ),
    );
}

/**
 * Reads the comments written on one unit a client named, oldest first: every
 * comment written on its code, in any snapshot that holds it.
 */
export function unitComments(db: Pick<Reader, "query">, unitId: string) {
  return db.query.reviewComments.findMany({
    where: eq(reviewComments.unitVersionId, unitId),
    orderBy: [reviewComments.createdAt],
  });
}

/**
 * The complexity of the unit a sign-off was saved on, as an expression over
 * the `sign_off` row of the outer statement: its version's, null when it
 * names none.
 */
export function signOffComplexity(): SQL<number | null> {
  return sql<number | null>`(
    select ${reviewUnitVersions.complexity} from ${reviewUnitVersions}
    where ${reviewUnitVersions.id} = ${signOffs.unitVersionId}
  )`;
}

// ---------------------------------------------------------------------------
// Concept membership
// ---------------------------------------------------------------------------

/**
 * The layout whose concepts a layout shows: the one it is based on when it
 * only locks that layout for one reviewer, and otherwise itself.
 */
export function conceptSourceLayoutId(layout: {
  id: string;
  baseLayoutId: string | null;
}) {
  return layout.baseLayoutId ?? layout.id;
}

/** Lists each concept's member versions in member order. */
export function loadConceptMemberIds(
  db: Pick<Reader, "execute">,
  conceptIds: readonly string[],
) {
  return loadVersionedConceptMembers(db, conceptIds);
}

/**
 * Lists the member versions of the concepts one layout holds, each in member
 * order. A layout based on another holds none of its own; pass
 * {@link conceptSourceLayoutId}.
 */
export async function loadLayoutMemberIds(
  db: Pick<Reader, "select" | "execute">,
  layoutId: string,
) {
  const concepts = await db
    .select({ id: reviewConcepts.id })
    .from(reviewConcepts)
    .where(eq(reviewConcepts.layoutId, layoutId));
  return loadVersionedConceptMembers(
    db,
    concepts.map(({ id }) => id),
  );
}

/**
 * Selects the member versions of every concept one layout holds, as a
 * subquery. A layout based on another holds none of its own; pass
 * {@link conceptSourceLayoutId}.
 */
export function layoutMemberUnitIds(layoutId: string): SQLWrapper {
  return versionedLayoutMemberIds(layoutId);
}

/**
 * Reads one concept's member versions in member order, as review state is
 * written on them.
 *
 * A concept naming a version that is missing is refused rather than read as
 * fewer members, so a write never covers part of a concept.
 */
export async function conceptMemberUnits(
  db: Pick<Reader, "execute">,
  conceptId: string,
): Promise<ConceptMemberRow[]> {
  const { members, missing } = await loadVersionedConceptMemberRows(
    db,
    conceptId,
  );
  if (missing > 0) {
    console.warn("Concept members name units their snapshot does not hold", {
      conceptId,
      missing,
    });
    throw new TRPCError({
      code: "CONFLICT",
      message:
        "This review concept names code its revision no longer holds. Reload before continuing.",
    });
  }
  return members;
}

// ---------------------------------------------------------------------------
// Sign-offs and waits on units
// ---------------------------------------------------------------------------

/**
 * Reads one reviewer's active sign-offs on the code of these units by review
 * key, wherever they were written, each with the unit whose code it names.
 *
 * Such a sign-off shows a unit as signed off even when it was written on an
 * earlier revision, as after the code returned to what was signed; taking
 * the review back has to find it there. Every unit with the code is answered.
 */
export async function activeSignOffsOnCode(
  db: SelectReader,
  userId: string,
  units: ReadonlyArray<{
    id: string;
    pullRequestId: string;
    stableKey: string;
    semanticHash: string;
  }>,
) {
  if (units.length === 0) return [];
  const unitsOfCode = new Map<string, string[]>();
  for (const unit of units) {
    const code = signedCodeKey(unit);
    const ids = unitsOfCode.get(code) ?? [];
    if (!ids.includes(unit.id)) ids.push(unit.id);
    unitsOfCode.set(code, ids);
  }
  const keysByPullRequest = new Map<string, Set<string>>();
  for (const unit of units) {
    const keys = keysByPullRequest.get(unit.pullRequestId) ?? new Set();
    keys.add(unit.stableKey);
    keysByPullRequest.set(unit.pullRequestId, keys);
  }
  const rows = await db
    .select()
    .from(signOffs)
    .where(
      and(
        eq(signOffs.userId, userId),
        isNull(signOffs.invalidatedAt),
        or(
          ...[...keysByPullRequest].map(([pullRequestId, keys]) =>
            and(
              eq(signOffs.pullRequestId, pullRequestId),
              inArray(signOffs.stableKey, [...keys]),
            ),
          ),
        ),
      ),
    )
    .orderBy(desc(signOffs.signedOffAt));
  return rows.flatMap((signOff) =>
    (
      unitsOfCode.get(
        signedCodeKey({
          pullRequestId: signOff.pullRequestId ?? "",
          stableKey: signOff.stableKey ?? "",
          semanticHash: signOff.semanticHash,
        }),
      ) ?? []
    ).map((unitId) => ({ unitId, signOff })),
  );
}

/**
 * Lists which of these units one reviewer is waiting on, stopping after
 * `limit` when the caller only asks whether any is.
 *
 * A unit is waiting when a wait names its code, `(pullRequestId, stableKey,
 * contentHash)`, wherever it was written, as the reader shows it.
 */
export async function waitingUnits(
  db: SelectReader,
  userId: string,
  units: ReadonlyArray<{
    id: string;
    pullRequestId: string;
    stableKey: string;
    contentHash: string;
  }>,
  options: { limit?: number } = {},
) {
  if (units.length === 0) return [];
  const unitsOfCode = new Map<string, string[]>();
  const keysByPullRequest = new Map<string, Set<string>>();
  for (const unit of units) {
    const code = `${unit.pullRequestId}\u0000${unit.stableKey}\u0000${unit.contentHash}`;
    unitsOfCode.set(code, [...(unitsOfCode.get(code) ?? []), unit.id]);
    const keys = keysByPullRequest.get(unit.pullRequestId) ?? new Set();
    keys.add(unit.stableKey);
    keysByPullRequest.set(unit.pullRequestId, keys);
  }
  const waits = await db
    .select({
      pullRequestId: reviewWaits.pullRequestId,
      stableKey: reviewWaits.stableKey,
      contentHash: reviewWaits.contentHash,
    })
    .from(reviewWaits)
    .where(
      and(
        eq(reviewWaits.userId, userId),
        or(
          ...[...keysByPullRequest].map(([pullRequestId, keys]) =>
            and(
              eq(reviewWaits.pullRequestId, pullRequestId),
              inArray(reviewWaits.stableKey, [...keys]),
            ),
          ),
        ),
      ),
    );
  const waiting = new Set<string>();
  for (const wait of waits) {
    for (const id of unitsOfCode.get(
      `${wait.pullRequestId}\u0000${wait.stableKey}\u0000${wait.contentHash}`,
    ) ?? []) {
      waiting.add(id);
    }
  }
  const ids = [...waiting];
  return options.limit === undefined ? ids : ids.slice(0, options.limit);
}

/** A uuid array parameter. */
function uuidParam(ids: readonly string[]) {
  return sql`${sql.param([...ids])}::uuid[]`;
}

/** A text array parameter. */
function textParam(values: readonly string[]) {
  return sql`${sql.param([...values])}::text[]`;
}

/** The code a sign-off names: its pull request, stable key and semantics. */
export interface SignedCode {
  pullRequestId: string;
  stableKey: string;
  semanticHash: string;
}

/** Names one signed code as a map key. */
export function signedCodeKey(code: SignedCode) {
  return `${code.pullRequestId}\u0000${code.stableKey}\u0000${code.semanticHash}`;
}

/** Matches the sign-offs that name one of these codes. */
function signOffsOnCodes(codes: readonly SignedCode[]) {
  return sql`(${signOffs.pullRequestId}, ${signOffs.stableKey}, ${signOffs.semanticHash}) in (
    select * from unnest(
      ${uuidParam(codes.map(({ pullRequestId }) => pullRequestId))},
      ${textParam(codes.map(({ stableKey }) => stableKey))},
      ${textParam(codes.map(({ semanticHash }) => semanticHash))}
    )
  )`;
}

/** The code a wait watches: its pull request, stable key and content. */
export interface WaitedCode {
  pullRequestId: string;
  stableKey: string;
  contentHash: string;
}

/** Matches the waits that watch one of these codes. */
export function reviewWaitsOnCodes(codes: readonly WaitedCode[]) {
  return sql`(${reviewWaits.pullRequestId}, ${reviewWaits.stableKey}, ${reviewWaits.contentHash}) in (
    select * from unnest(
      ${uuidParam(codes.map(({ pullRequestId }) => pullRequestId))},
      ${textParam(codes.map(({ stableKey }) => stableKey))},
      ${textParam(codes.map(({ contentHash }) => contentHash))}
    )
  )`;
}

/**
 * Resolves the ids a client sends to write review state to the versions the
 * write keys by code, placed as {@link writableVersions} places them, and
 * returns the ids that name no version as `rest`.
 */
export async function writableVersionsForMember(
  db: ExecuteReader,
  userId: string,
  unitIds: readonly string[],
  requestedIn?: ReadonlyMap<string, string>,
): Promise<{ versions: WritableVersion[]; rest: string[] }> {
  const ids = [...new Set(unitIds)];
  if (ids.length === 0) return { versions: [], rest: ids };
  const versions = await writableVersions(db, userId, ids, requestedIn);
  const named = new Set(versions.map(({ requestedId }) => requestedId));
  return { versions, rest: ids.filter((id) => !named.has(id)) };
}

/**
 * Finds the members with these stable keys in their pull request's newest
 * snapshot. A sign-off saved on an unchanged successor is recorded on it.
 */
export function latestVersionsOf(
  db: ExecuteReader,
  keys: ReadonlyArray<{
    pullRequestId: string;
    stableKey: string;
    path: string;
  }>,
) {
  return latestVersionsByStableKey(db, keys);
}

/**
 * Reads one reviewer's active sign-offs on these codes, wherever they were
 * written, newest first.
 */
export function activeSignOffsByCode(
  db: SelectReader,
  userId: string,
  codes: readonly SignedCode[],
) {
  if (codes.length === 0) return Promise.resolve([]);
  return db
    .select()
    .from(signOffs)
    .where(
      and(
        eq(signOffs.userId, userId),
        isNull(signOffs.invalidatedAt),
        signOffsOnCodes(codes),
      ),
    )
    .orderBy(desc(signOffs.signedOffAt));
}

/**
 * Invalidates one reviewer's active sign-offs on these codes and returns
 * their ids.
 */
export function invalidateSignOffsByCode(
  tx: Pick<Transaction, "update">,
  userId: string,
  codes: readonly SignedCode[],
) {
  if (codes.length === 0) return Promise.resolve([]);
  return tx
    .update(signOffs)
    .set({ invalidatedAt: new Date() })
    .where(
      and(
        eq(signOffs.userId, userId),
        isNull(signOffs.invalidatedAt),
        signOffsOnCodes(codes),
      ),
    )
    .returning({ id: signOffs.id });
}

/**
 * Invalidates one reviewer's active sign-offs on any code of these stable
 * keys of one pull request, every revision's, and returns their ids.
 */
export function invalidateSignOffsOnStableKeys(
  tx: Pick<Transaction, "update">,
  userId: string,
  pullRequestId: string,
  stableKeys: readonly string[],
) {
  if (stableKeys.length === 0) return Promise.resolve([]);
  return tx
    .update(signOffs)
    .set({ invalidatedAt: new Date() })
    .where(
      and(
        eq(signOffs.pullRequestId, pullRequestId),
        eq(signOffs.userId, userId),
        sql`${signOffs.stableKey} = any(${textParam([...new Set(stableKeys)])})`,
        isNull(signOffs.invalidatedAt),
      ),
    )
    .returning({ id: signOffs.id });
}

/**
 * Reads one reviewer's active sign-offs on these units' code, newest first,
 * each with the unit it counts for.
 */
export async function activeSignOffsOfUnits(
  db: SelectReader,
  userId: string,
  units: ReadonlyArray<SignedCode & { id: string }>,
) {
  const byCode = await activeSignOffsByCode(db, userId, units);
  const unitsOfCode = new Map<string, string[]>();
  for (const unit of units) {
    const key = signedCodeKey(unit);
    unitsOfCode.set(key, [...(unitsOfCode.get(key) ?? []), unit.id]);
  }
  return byCode.flatMap((signOff) =>
    (
      unitsOfCode.get(
        signedCodeKey({
          pullRequestId: signOff.pullRequestId ?? "",
          stableKey: signOff.stableKey ?? "",
          semanticHash: signOff.semanticHash,
        }),
      ) ?? []
    ).map((unitId) => ({ unitId, signOff })),
  );
}

/**
 * Reads one reviewer's waits on members of one snapshot, each named by the
 * member's id.
 */
export async function reviewerWaitsOnMembers(
  db: SelectReader,
  userId: string,
  snapshot: { pullRequestId: string },
  unitIds: readonly string[],
) {
  if (unitIds.length === 0) return [];
  const members = new Set(unitIds);
  const waits = await waitedVersions(db, userId, snapshot.pullRequestId);
  const seen = new Set<string>();
  return waits.flatMap(({ id, providerThreadIds, observedCommentIds }) => {
    if (!members.has(id) || seen.has(id)) return [];
    seen.add(id);
    return [{ unitId: id, providerThreadIds, observedCommentIds }];
  });
}

/**
 * Reads every reviewer's sign-offs, waits and comments on some pull
 * requests, for export, each naming the version it was written on: a wait,
 * which names its code rather than a version, the newest version of that
 * code. The statement takes the pull requests as one parameter rather than
 * one per unit.
 */
export async function reviewRecordsOfPullRequests(
  db: SelectReader,
  pullRequestIds: readonly string[],
) {
  if (pullRequestIds.length === 0) {
    return { signOffs: [], waits: [], comments: [] };
  }
  const subjects = sql`any(${sql.param([...new Set(pullRequestIds)])}::uuid[])`;
  /** The version a wait watches, which it names by code rather than by id. */
  const waitedVersion = sql<string | null>`(
    select ${reviewUnitVersions.id} from ${reviewUnitVersions}
    where ${reviewUnitVersions.pullRequestId} = ${reviewWaits.pullRequestId}
      and ${reviewUnitVersions.stableKey} = ${reviewWaits.stableKey}
      and ${reviewUnitVersions.contentHash} = ${reviewWaits.contentHash}
    order by ${reviewUnitVersions.createdAt} desc
    limit 1
  )`;
  const [signOffRecords, waits, comments] = await Promise.all([
    db
      .select({
        ...getTableColumns(signOffs),
        unitId: signOffs.unitVersionId,
      })
      .from(signOffs)
      .where(sql`${signOffs.pullRequestId} = ${subjects}`),
    db
      .select({ ...getTableColumns(reviewWaits), unitId: waitedVersion })
      .from(reviewWaits)
      .where(sql`${reviewWaits.pullRequestId} = ${subjects}`),
    db
      .select({
        ...getTableColumns(reviewComments),
        unitId: reviewComments.unitVersionId,
      })
      .from(reviewComments)
      .where(sql`${reviewComments.pullRequestId} = ${subjects}`),
  ]);
  return { signOffs: signOffRecords, waits, comments };
}

/**
 * Reports whether the reviewer signed off any unit of this snapshot since it
 * was published, which locks the snapshot's concept grouping for them. A
 * sign-off since then on code the snapshot holds counts, wherever it was
 * written, since a sign-off names code rather than one snapshot's unit.
 */
export function hasSignOffSinceSnapshot(
  db: SelectReader,
  userId: string,
  snapshot: { id: string; pullRequestId: string },
) {
  return signedOffSincePublication(db, userId, snapshot);
}

// ---------------------------------------------------------------------------
// Review state
// ---------------------------------------------------------------------------

/** What one reviewer's state on one member is derived from. */
export interface MemberReviewFacts {
  /**
   * Null when the reviewer holds no active sign-off on the member; otherwise
   * whether that sign-off predates the snapshot, carried into it from an
   * earlier revision.
   */
  signOffCarried: boolean | null;
  /** The reviewer is waiting for a provider response on the member. */
  waiting: boolean;
  /** An earlier revision of the pull request held the same stable key. */
  existedBefore: boolean;
  /** The revision changed the member since the snapshot before it. */
  requiresReReview: boolean;
  /**
   * The revision changed the member and the reviewer signed off the same
   * stable key on an earlier revision.
   */
  changedSinceSignOff: boolean;
}

/** One reviewer's state on one member. */
export interface MemberReviewState {
  status: ReaderUnitStatus;
  signOffOrigin: ReaderSignOffOrigin;
  revisionState: ReaderRevisionState;
  changedSinceSignOff: boolean;
}

/**
 * Derives one reviewer's state on one member.
 *
 * A wait outranks a sign-off, and a sign-off outranks a change since the last
 * one. The first revision of a pull request has nothing to compare with, so
 * all of its members are initial.
 */
export function memberReviewState(
  facts: MemberReviewFacts,
  snapshotVersion: number,
): MemberReviewState {
  const status: ReaderUnitStatus = facts.waiting
    ? "waiting"
    : facts.signOffCarried !== null
      ? "signed_off"
      : facts.changedSinceSignOff
        ? "changed"
        : "pending";
  const signOffOrigin: ReaderSignOffOrigin =
    facts.signOffCarried === null
      ? "none"
      : facts.signOffCarried
        ? "preserved"
        : "current";
  const revisionState: ReaderRevisionState =
    snapshotVersion === 1
      ? "initial"
      : !facts.existedBefore
        ? "new"
        : facts.requiresReReview
          ? "updated"
          : "unchanged";
  return {
    status,
    signOffOrigin,
    revisionState,
    changedSinceSignOff: facts.changedSinceSignOff,
  };
}

/** The snapshot whose members review state is read for. */
export interface ReviewedSnapshot {
  id: string;
  pullRequestId: string;
  version: number;
}

/** One reviewer's sign-offs and waits on a snapshot's reviewable members. */
export interface ReviewerSnapshotState {
  /** Active sign-offs on the snapshot's reviewable members. */
  signOffs: ReadonlyArray<{ unitId: string; signedOffAt: Date }>;
  /** Waits on the snapshot's reviewable members. */
  waits: ReadonlyArray<{ unitId: string; waitingSince: Date }>;
  /** Stable keys of changed members the reviewer signed off earlier. */
  changedSinceSignOffKeys: ReadonlySet<string>;
  /**
   * Stable keys of the members new in this snapshot: a member existed before
   * unless it is one of them.
   */
  newStableKeys: ReadonlySet<string>;
}

/**
 * Reads one reviewer's sign-offs, waits and earlier sign-offs on a whole
 * snapshot in one round.
 *
 * Sign-offs and waits are the reviewer's own, matched to the pull request's
 * versions by key, so a sign-off names every version of the same code and the
 * work grows with the reviewer's state rather than with the snapshot. What is
 * new or changed since a sign-off comes from the members' flags.
 */
export async function loadReviewerSnapshotState(
  db: Database,
  userId: string,
  snapshot: ReviewedSnapshot,
): Promise<ReviewerSnapshotState> {
  const [signed, waits, members] = await Promise.all([
    signedVersions(db, userId, snapshot),
    waitedVersions(db, userId, snapshot.pullRequestId),
    newAndChangedMembers(db, userId, snapshot),
  ]);
  return {
    signOffs: signed.map(({ id, signedOffAt }) => ({
      unitId: id,
      signedOffAt,
    })),
    // Newest first, so a version waited on more than once shows the wait
    // last started, the one its conversations are polled from.
    waits: [
      ...new Map(
        waits
          .toReversed()
          .map(({ id, waitingSince }) => [id, { unitId: id, waitingSince }]),
      ).values(),
    ],
    changedSinceSignOffKeys: members.changed,
    newStableKeys: members.added,
  };
}

/**
 * Reports whether the reviewer signed off any member since the snapshot was
 * published, which locks its concept grouping for them.
 */
export function signedOffSinceSnapshot(
  state: ReviewerSnapshotState,
  snapshot: { createdAt: Date },
) {
  return state.signOffs.some(
    ({ signedOffAt }) => signedOffAt >= snapshot.createdAt,
  );
}

/**
 * Derives one reviewer's state on each member of a snapshot, in the members'
 * order, together with when they started waiting on it.
 */
export function reviewStateForMembers(
  members: ReadonlyArray<{
    id: string;
    stableKey: string;
    requiresReReview: boolean;
  }>,
  state: ReviewerSnapshotState,
  snapshot: { version: number; createdAt: Date },
) {
  const signedOffAtByUnitId = new Map(
    state.signOffs.map(({ unitId, signedOffAt }) => [unitId, signedOffAt]),
  );
  const waitByUnitId = new Map(state.waits.map((wait) => [wait.unitId, wait]));
  return members.map((member) => {
    const signedOffAt = signedOffAtByUnitId.get(member.id);
    const wait = waitByUnitId.get(member.id);
    return {
      ...memberReviewState(
        {
          signOffCarried: signedOffAt ? signedOffAt < snapshot.createdAt : null,
          waiting: Boolean(wait),
          existedBefore: !state.newStableKeys.has(member.stableKey),
          requiresReReview: member.requiresReReview,
          changedSinceSignOff:
            member.requiresReReview &&
            state.changedSinceSignOffKeys.has(member.stableKey),
        },
        snapshot.version,
      ),
      waitingSince: wait?.waitingSince ?? null,
    };
  });
}

/** Bits of one unit's review-state facts, packed into a character. */
const FACT_FLAG = {
  signed: 1,
  signedBeforeSnapshot: 2,
  waiting: 4,
  existedBefore: 8,
  requiresReReview: 16,
  changedSinceSignOff: 32,
} as const;

/** The first character of the packed flags; every flag set stays in ASCII. */
const FACT_FLAG_BASE = 48;

/** Unpacks the review-state facts of one unit from its flag character. */
function factsFromFlags(character: string): MemberReviewFacts {
  const flags = character.charCodeAt(0) - FACT_FLAG_BASE;
  return {
    signOffCarried:
      flags & FACT_FLAG.signed
        ? Boolean(flags & FACT_FLAG.signedBeforeSnapshot)
        : null,
    waiting: Boolean(flags & FACT_FLAG.waiting),
    existedBefore: Boolean(flags & FACT_FLAG.existedBefore),
    requiresReReview: Boolean(flags & FACT_FLAG.requiresReReview),
    changedSinceSignOff: Boolean(flags & FACT_FLAG.changedSinceSignOff),
  };
}

/**
 * Lists a snapshot's files with one reviewer's review-state facts on each
 * reviewable member, in review order.
 *
 * The facts are packed into one character per unit and gathered per file, so
 * a whole repository crosses the wire as one short row per file rather than a
 * row per unit.
 */
export async function loadFileReviewFacts(
  db: Pick<Reader, "select" | "execute">,
  userId: string,
  snapshot: ReviewedSnapshot,
) {
  const files = await versionedFileReviewFacts(
    db,
    userId,
    snapshot,
    FACT_FLAG satisfies FactFlagBits,
    FACT_FLAG_BASE,
  );
  return files.map(({ unitFlags: flags, ...file }) => ({
    ...file,
    unitFacts: Array.from(flags ?? "", factsFromFlags),
  }));
}

/**
 * Reads the members of one file of a snapshot, file context included, with
 * one reviewer's review-state facts on each, in review order.
 */
export async function loadFileUnitsWithReviewFacts<
  const Columns extends ReviewUnitColumns,
>(
  db: SelectReader,
  userId: string,
  snapshot: ReviewedSnapshot,
  path: string,
  columns: Columns,
) {
  const rows = await versionedFileUnitsWithFacts(
    db,
    userId,
    snapshot,
    path,
    Object.keys(columns) as ReviewUnitColumn[],
  );
  return rows.map(({ unit, fileContext, facts }) => ({
    unit: unit as SelectedReviewUnit<Columns>,
    fileContext,
    facts: facts satisfies MemberReviewFacts,
  }));
}

/** One snapshot's reviewable members and a reviewer's progress through them. */
export interface SnapshotReviewCounts {
  snapshotId: string;
  /** Reviewable members. */
  total: number;
  /** Members the reviewer has an active sign-off on. */
  signed: number;
  /** Signed members whose sign-off was carried from an earlier revision. */
  carried: number;
  /** Members a revision changed after they were first reviewed. */
  changed: number;
  /** Files that hold at least one reviewable member. */
  reviewableFiles: number;
}

/**
 * Counts each snapshot's reviewable members and one reviewer's progress
 * through them. Snapshots without reviewable members are absent from the
 * result.
 */
export async function snapshotReviewCounts(
  db: Pick<Reader, "select" | "execute">,
  userId: string,
  snapshotIds: readonly string[],
): Promise<SnapshotReviewCounts[]> {
  if (snapshotIds.length === 0) return [];
  return versionedReviewCounts(db, userId, [...new Set(snapshotIds)]);
}

/** Counts a snapshot's reviewable members and those anyone has signed off. */
export async function snapshotSignOffCounts(
  db: Pick<Reader, "execute">,
  snapshotId: string,
) {
  const [counts] = await versionedReviewCounts(db, null, [snapshotId]);
  return { signed: counts?.signed ?? 0, total: counts?.total ?? 0 };
}
