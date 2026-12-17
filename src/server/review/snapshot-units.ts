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
 * A snapshot is read from one of two stores. A snapshot stored as versions
 * lists its members in the unit arrays of its `snapshot_file` rows, and each
 * member's payload is a `review_unit_version` that every snapshot holding the
 * same code shares (see `versioned-units.ts`). Snapshots published before
 * versions existed have `review_unit` rows that hold each member with its
 * payload, and those published while both were written (`unitStorage = 2`)
 * have both. A snapshot published as versions alone (`unitStorage = 3`) has
 * no rows and is always read from versions; for one with both,
 * `REVIEW_UNIT_STORAGE` chooses the store, and a snapshot without versions is
 * read from its rows either way. Read from versions, a unit's id is its
 * version id, and a reviewer's state on it is keyed by its stable key and
 * hashes rather than by a row.
 *
 * Statements that write review state for a unit read from versions name it
 * by its review key: `(pullRequestId, userId, stableKey, semanticHash)` for a
 * sign-off and `(pullRequestId, userId, stableKey, contentHash)` for a wait,
 * and comments, AI jobs and findings by their version. They resolve the ids a
 * client sends with {@link writableVersionsForMember}, and fill the `unitId`
 * column of what they write with the `review_unit` row of the same code when
 * the snapshot has one, or leave it null ({@link legacyUnitRows}). Reading
 * from rows, a client names a unit of a snapshot without rows by its version,
 * and that id is resolved as a version too. A unit read from rows is written
 * by its row:
 * such statements translate the ids a client sends with {@link unitRowIdsOf},
 * read with `readFrom: "rows"`, and name rows back to the client with
 * {@link clientUnitIdsOf}.
 *
 * Contracts every implementation keeps:
 * - A unit read from rows names one unit of one snapshot, and its
 *   `snapshotId` is that snapshot. A unit read from versions names the same
 *   code in every snapshot that holds it, and its `snapshotId` is the
 *   snapshot it was read from or, for an id a client named, the newest
 *   published snapshot that holds it.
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
  exists,
  getTableColumns,
  getTableName,
  gte,
  inArray,
  isNotNull,
  isNull,
  lt,
  notInArray,
  or,
  type SQL,
  type SQLWrapper,
  sql,
  type Table,
} from "drizzle-orm";
import {
  type AnyPgColumn,
  alias,
  type SelectedFields,
} from "drizzle-orm/pg-core";
import type { SelectResult } from "drizzle-orm/query-builders/select.types";
import {
  providerConnections,
  pullRequests,
  repositories,
  reviewComments,
  reviewConceptMembers,
  reviewConcepts,
  reviewSnapshots,
  reviewUnitDependencies,
  reviewUnits,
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
import { publishedSnapshot } from "~/server/review/published-snapshots";
import {
  hasUnitRows,
  readsUnitVersions,
  reviewUnitStorageMode,
} from "~/server/review/unit-storage-mode";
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
  type ResolvedVersion,
  resolvedPairs,
  resolveVersions,
  signedOffSincePublication,
  signedVersions,
  type VersionResolution,
  versionedFileReviewFacts,
  versionedFileUnitsWithFacts,
  versionedLayoutMemberIds,
  versionedReviewCounts,
  versionsOfUnitRows,
  type WritableVersion,
  waitedVersions,
  writableUnitCandidates,
  writableVersions,
} from "~/server/review/versioned-units";

export type { LatestVersion, WritableVersion };

type Database = typeof database;
type Transaction = Parameters<Parameters<Database["transaction"]>[0]>[0];
type Reader = Database | Transaction;
type SelectReader = Pick<Database, "select">;
type ExecuteReader = Pick<Reader, "execute">;

/** One stored review unit, as every snapshot member's columns are shaped. */
export type ReviewUnitRow = typeof reviewUnits.$inferSelect;

/** The name of one review-unit column. */
export type ReviewUnitColumn = keyof ReviewUnitRow;

/** Picks review-unit columns, as a relational query's `columns` does. */
export type ReviewUnitColumns = { readonly [Key in ReviewUnitColumn]?: true };

/** The row a column selection returns; every column when none is given. */
export type SelectedReviewUnit<Columns extends ReviewUnitColumns | undefined> =
  Columns extends ReviewUnitColumns
    ? { [Key in keyof Columns & ReviewUnitColumn]: ReviewUnitRow[Key] }
    : ReviewUnitRow;

/** The kinds of review unit, as the schema enumerates them. */
export type ReviewUnitKind = ReviewUnitRow["kind"];

// ---------------------------------------------------------------------------
// Members and their units
// ---------------------------------------------------------------------------

/**
 * Where units are read from: one snapshot, several, the members of one
 * snapshot file, or units a caller already names by id.
 */
export type SnapshotUnitScope =
  | { snapshotId: string; unitStorage?: number }
  | { snapshotIds: readonly string[] }
  | { snapshotFileId: string }
  | { unitIds: readonly string[] };

/** Narrows and orders the units of a scope. */
export interface SnapshotUnitQuery<
  Columns extends ReviewUnitColumns | undefined,
> {
  /** The unit columns to return; every column when omitted. */
  columns?: Columns;
  /** Only these units, as ids or as a subquery that selects ids. */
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
  /**
   * `rows` reads the `review_unit` rows whatever the storage mode, for a
   * statement that writes review state against them.
   */
  readFrom?: "rows";
}

/** Matches one value, or any of several. */
function oneOf(column: AnyColumn, values: readonly string[]) {
  return values.length === 1 && values[0] !== undefined
    ? eq(column, values[0])
    : inArray(column, [...values]);
}

/** The filter that restricts unit rows to one scope. */
function unitScopeFilter(scope: SnapshotUnitScope) {
  if ("snapshotId" in scope)
    return eq(reviewUnits.snapshotId, scope.snapshotId);
  if ("snapshotIds" in scope)
    return inArray(reviewUnits.snapshotId, [...scope.snapshotIds]);
  if ("snapshotFileId" in scope)
    return eq(reviewUnits.snapshotFileId, scope.snapshotFileId);
  return oneOf(reviewUnits.id, [...new Set(scope.unitIds)]);
}

/** The filter a unit query's options add to its scope. */
function unitQueryFilter(
  query: Omit<SnapshotUnitQuery<undefined>, "columns" | "order" | "limit">,
) {
  const ids = query.ids;
  return [
    ids === undefined
      ? undefined
      : Array.isArray(ids)
        ? oneOf(reviewUnits.id, ids)
        : inArray(reviewUnits.id, ids as SQLWrapper as SQL),
    query.paths ? oneOf(reviewUnits.path, query.paths) : undefined,
    query.names ? oneOf(reviewUnits.name, query.names) : undefined,
    query.include === "reviewable"
      ? // Spelled as a literal so the planner can match the partial index.
        sql`${reviewUnits.kind} <> 'file'`
      : query.include === "fileContexts"
        ? eq(reviewUnits.kind, "file")
        : undefined,
    query.excludeKinds
      ? notInArray(reviewUnits.kind, [...query.excludeKinds])
      : undefined,
  ];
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
  db: Pick<Reader, "query" | "select" | "execute">,
  scope: SnapshotUnitScope,
  query: SnapshotUnitQuery<Columns> = {},
): Promise<SelectedReviewUnit<Columns>[]> {
  if (query.readFrom === "rows") return loadUnitRows(db, scope, query);
  const requested = query.columns
    ? (Object.keys(query.columns) as ReviewUnitColumn[])
    : undefined;
  // Units read from both stores are merged in review order, which needs the
  // columns that order is read from.
  const columns =
    requested && query.order !== "none"
      ? [
          ...new Set<ReviewUnitColumn>([
            ...requested,
            "reviewOrder",
            ...(query.order === "reviewThenId" ? (["id"] as const) : []),
          ]),
        ]
      : requested;
  if ("unitIds" in scope) {
    if (query.ids !== undefined && !Array.isArray(query.ids)) {
      return loadUnitRows(db, scope, query);
    }
    // The caller's own id filter narrows the named units before they are
    // resolved, so it applies in the id each was named by.
    const callerIds = query.ids as readonly string[] | undefined;
    const unitIds = callerIds
      ? scope.unitIds.filter((id) => callerIds.includes(id))
      : scope.unitIds;
    const resolved = await resolveVersions(db, unitIds, versionResolution());
    const named = new Set(resolved.map(({ requestedId }) => requestedId));
    const unresolved = unitIds.filter((id) => !named.has(id));
    const versionsBySnapshot = new Map<string, string[]>();
    for (const { snapshotId, versionId } of resolved) {
      const versions = versionsBySnapshot.get(snapshotId);
      if (versions) versions.push(versionId);
      else versionsBySnapshot.set(snapshotId, [versionId]);
    }
    const parts = await Promise.all([
      ...[...versionsBySnapshot].map(([snapshotId, versionIds]) =>
        loadVersionedUnits(
          db,
          { snapshotIds: [snapshotId] },
          { ...query, columns, ids: versionIds },
        ),
      ),
      unresolved.length > 0
        ? loadUnitRows(
            db,
            { unitIds: unresolved },
            { ...query, ids: undefined, columns: columnSet(columns) },
          )
        : [],
    ]);
    return mergedUnits(
      parts,
      query,
      requested,
    ) as SelectedReviewUnit<Columns>[];
  }
  const versioned = await versionedSnapshotsOfScope(db, scope);
  if (versioned === undefined) return loadUnitRows(db, scope, query);
  const versionedScope =
    "snapshotFileId" in scope
      ? { snapshotFileId: scope.snapshotFileId }
      : { snapshotIds: versioned };
  const legacySnapshots =
    "snapshotIds" in scope
      ? scope.snapshotIds.filter((id) => !versioned.includes(id))
      : [];
  if (legacySnapshots.length === 0) {
    return (await loadVersionedUnits(db, versionedScope, {
      ...query,
      columns: requested,
    })) as SelectedReviewUnit<Columns>[];
  }
  const parts = await Promise.all([
    loadVersionedUnits(db, versionedScope, { ...query, columns }),
    loadUnitRows(
      db,
      { snapshotIds: legacySnapshots },
      { ...query, columns: columnSet(columns) },
    ),
  ]);
  return mergedUnits(parts, query, requested) as SelectedReviewUnit<Columns>[];
}

/** Spells a column list as the column selection a unit-row query takes. */
function columnSet(columns: readonly ReviewUnitColumn[] | undefined) {
  return columns
    ? (Object.fromEntries(
        columns.map((column) => [column, true]),
      ) as ReviewUnitColumns)
    : undefined;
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
  if (!requested || query.order === "none") return units;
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

/**
 * Finds which snapshots of a scope are read from versions: undefined when
 * none is, so the whole scope is read from rows.
 */
async function versionedSnapshotsOfScope(
  db: SelectReader,
  scope: Exclude<SnapshotUnitScope, { unitIds: readonly string[] }>,
): Promise<string[] | undefined> {
  if ("snapshotId" in scope && scope.unitStorage !== undefined) {
    return readsUnitVersions({ unitStorage: scope.unitStorage })
      ? [scope.snapshotId]
      : undefined;
  }
  const rows =
    "snapshotFileId" in scope
      ? await db
          .select({
            id: reviewSnapshots.id,
            unitStorage: reviewSnapshots.unitStorage,
          })
          .from(snapshotFiles)
          .innerJoin(
            reviewSnapshots,
            eq(reviewSnapshots.id, snapshotFiles.snapshotId),
          )
          .where(eq(snapshotFiles.id, scope.snapshotFileId))
      : await db
          .select({
            id: reviewSnapshots.id,
            unitStorage: reviewSnapshots.unitStorage,
          })
          .from(reviewSnapshots)
          .where(
            oneOf(
              reviewSnapshots.id,
              "snapshotId" in scope ? [scope.snapshotId] : scope.snapshotIds,
            ),
          );
  const versioned = rows.filter(readsUnitVersions).map(({ id }) => id);
  return versioned.length > 0 ? versioned : undefined;
}

/**
 * How ids a client names units by resolve to versions: reading from rows, a
 * client names a unit by its row unless its snapshot has none.
 */
function versionResolution(): VersionResolution {
  return reviewUnitStorageMode() === "versioned" ? "rows" : "versionsOnly";
}

/** Reports whether one snapshot is read from versions. */
async function readsVersionsOf(
  db: SelectReader,
  snapshot: { id: string; unitStorage?: number },
) {
  return (
    (await versionedSnapshotsOfScope(db, {
      snapshotId: snapshot.id,
      unitStorage: snapshot.unitStorage,
    })) !== undefined
  );
}

/** Reads the `review_unit` rows of a scope with the chosen columns. */
async function loadUnitRows<
  const Columns extends ReviewUnitColumns | undefined = undefined,
>(
  db: Pick<Reader, "query">,
  scope: SnapshotUnitScope,
  query: SnapshotUnitQuery<Columns>,
): Promise<SelectedReviewUnit<Columns>[]> {
  const order = query.order ?? "review";
  const rows = await db.query.reviewUnits.findMany({
    ...(query.columns ? { columns: query.columns } : {}),
    where: and(unitScopeFilter(scope), ...unitQueryFilter(query)),
    ...(order === "none"
      ? {}
      : {
          orderBy:
            order === "reviewThenId"
              ? [reviewUnits.reviewOrder, reviewUnits.id]
              : [reviewUnits.reviewOrder],
        }),
    ...(query.limit === undefined ? {} : { limit: query.limit }),
  });
  return rows as unknown as SelectedReviewUnit<Columns>[];
}

/** What a snapshot records about one member, apart from its unit's payload. */
export interface SnapshotMember {
  id: string;
  stableKey: string;
  path: string;
  snapshotFileId: string | null;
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
export async function loadSnapshotMembers(
  db: SelectReader,
  snapshotId: string,
  options: {
    paths?: readonly string[];
    includeFileContexts?: boolean;
    order?: "review" | "none";
    readFrom?: "rows";
  } = {},
): Promise<SnapshotMember[]> {
  if (
    options.readFrom !== "rows" &&
    (await readsVersionsOf(db, { id: snapshotId }))
  ) {
    return loadVersionedMembers(db, snapshotId, options);
  }
  const filtered = db
    .select({
      id: reviewUnits.id,
      stableKey: reviewUnits.stableKey,
      path: reviewUnits.path,
      snapshotFileId: reviewUnits.snapshotFileId,
      reviewOrder: reviewUnits.reviewOrder,
      depth: reviewUnits.depth,
      requiresReReview: reviewUnits.requiresReReview,
      kind: reviewUnits.kind,
    })
    .from(reviewUnits)
    .where(
      and(
        eq(reviewUnits.snapshotId, snapshotId),
        options.paths ? oneOf(reviewUnits.path, options.paths) : undefined,
        options.includeFileContexts === false
          ? sql`${reviewUnits.kind} <> 'file'`
          : undefined,
      ),
    );
  const rows = await (options.order === "none"
    ? filtered
    : filtered.orderBy(reviewUnits.reviewOrder));
  return rows.map(({ kind, ...member }) => ({
    ...member,
    fileContext: kind === "file",
  }));
}

// ---------------------------------------------------------------------------
// Units a client names
// ---------------------------------------------------------------------------

/** The tables a selection over client-named units may read columns from. */
const NAMED_UNIT_TABLES = {
  unit: reviewUnits,
  snapshot: reviewSnapshots,
  pullRequest: pullRequests,
  repository: repositories,
} as const;

/** The tables a selection over client-named units may read columns from. */
export type NamedUnitTables = typeof NAMED_UNIT_TABLES;

/** The tables a selection over client-named units and their provider may read. */
const NAMED_UNIT_PROVIDER_TABLES = {
  ...NAMED_UNIT_TABLES,
  connection: providerConnections,
} as const;

/** The tables a selection over client-named units and their provider may read. */
export type NamedUnitProviderTables = typeof NAMED_UNIT_PROVIDER_TABLES;

/**
 * The snapshot of a unit resolved to its `review_unit` row, whose units are
 * read from rows: its `unitStorage` reads 1 whatever the snapshot stores, so
 * a caller that reads the snapshot's units again reads them in the same ids.
 */
const ROW_BACKED_SNAPSHOT = {
  ...getTableColumns(reviewSnapshots),
  unitStorage: sql<number>`1`.mapWith(Number),
} as unknown as typeof reviewSnapshots;

/** {@link NAMED_UNIT_TABLES} for units resolved to their rows. */
const ROW_NAMED_UNIT_TABLES = {
  ...NAMED_UNIT_TABLES,
  snapshot: ROW_BACKED_SNAPSHOT,
} as const;

/** {@link NAMED_UNIT_PROVIDER_TABLES} for units resolved to their rows. */
const ROW_NAMED_UNIT_PROVIDER_TABLES = {
  ...NAMED_UNIT_PROVIDER_TABLES,
  snapshot: ROW_BACKED_SNAPSHOT,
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
  Tables extends Record<string, Table>,
  Nullable extends keyof Tables = never,
> = {
  [Key in keyof Tables as Tables[Key]["_"]["name"]]: Key extends Nullable
    ? "nullable"
    : "not-null";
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
  /**
   * `rows` reads the ids as `review_unit` rows whatever the storage mode, for
   * a statement that writes review state against them.
   */
  readFrom?: "rows";
}

/** Keeps the named units of one reviewer's workspaces. */
function namedUnitFilter(
  userId: string,
  unitIds: readonly string[],
  options: NamedUnitOptions,
) {
  return and(
    oneOf(reviewUnits.id, [...new Set(unitIds)]),
    reviewerScope(userId, options),
  );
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
  const { versions, rowIds } = await namedUnitSources(db, unitIds, options);
  const [fromVersions, fromRows] = await Promise.all([
    versions.length > 0
      ? withLimit(
          selectNamed(
            db,
            options,
            select({
              ...NAMED_UNIT_TABLES,
              unit: namedVersionColumns(),
            }),
          )
            .from(reviewUnitVersions)
            .innerJoin(
              reviewSnapshots,
              eq(
                reviewSnapshots.pullRequestId,
                reviewUnitVersions.pullRequestId,
              ),
            )
            .innerJoin(snapshotFiles, listedIn())
            .innerJoin(
              pullRequests,
              eq(reviewSnapshots.pullRequestId, pullRequests.id),
            )
            .innerJoin(
              repositories,
              eq(pullRequests.repositoryId, repositories.id),
            )
            .innerJoin(
              workspaceMembers,
              eq(repositories.workspaceId, workspaceMembers.workspaceId),
            )
            .where(
              and(resolvedPairs(versions), reviewerScope(userId, options)),
            ),
          options.limit,
        )
      : [],
    rowIds.length > 0
      ? withLimit(
          selectNamed(db, options, select(ROW_NAMED_UNIT_TABLES))
            .from(reviewUnits)
            .innerJoin(
              reviewSnapshots,
              eq(reviewUnits.snapshotId, reviewSnapshots.id),
            )
            .innerJoin(
              pullRequests,
              eq(reviewSnapshots.pullRequestId, pullRequests.id),
            )
            .innerJoin(
              repositories,
              eq(pullRequests.repositoryId, repositories.id),
            )
            .innerJoin(
              workspaceMembers,
              eq(repositories.workspaceId, workspaceMembers.workspaceId),
            )
            .where(namedUnitFilter(userId, rowIds, options)),
          options.limit,
        )
      : [],
  ]);
  const rows = [...fromVersions, ...fromRows];
  return limited(
    options.distinct ? distinctRows(rows) : rows,
    options.limit,
  ) as unknown as NamedUnitRow<Selection>[];
}

/** Starts a selection over named units, distinct when asked to be. */
function selectNamed(
  db: Pick<Reader, "select" | "selectDistinct">,
  options: NamedUnitOptions,
  fields: SelectedFields,
) {
  return options.distinct ? db.selectDistinct(fields) : db.select(fields);
}

/** Runs a query, with a limit when one is given. */
function withLimit<
  Query extends PromiseLike<unknown[]> & {
    limit(limit: number): PromiseLike<unknown[]>;
  },
>(query: Query, limit: number | undefined): PromiseLike<unknown[]> {
  return limit === undefined ? query : query.limit(limit);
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
 * Splits the ids a client named into versions, each with the snapshot it is
 * read from, and `review_unit` rows. With `readFrom: "rows"` every id is a
 * row; see {@link versionResolution} otherwise.
 */
async function namedUnitSources(
  db: unknown,
  unitIds: readonly string[],
  options: NamedUnitOptions,
): Promise<{ versions: ResolvedVersion[]; rowIds: string[] }> {
  const ids = [...new Set(unitIds)];
  if (options.readFrom === "rows") return { versions: [], rowIds: ids };
  const versions = await resolveVersions(
    db as ExecuteReader,
    ids,
    versionResolution(),
  );
  const named = new Set(versions.map(({ requestedId }) => requestedId));
  return { versions, rowIds: ids.filter((id) => !named.has(id)) };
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
  const { versions, rowIds } = await namedUnitSources(db, unitIds, options);
  const [fromVersions, fromRows] = await Promise.all([
    versions.length > 0
      ? withLimit(
          db
            .select(
              select({
                ...NAMED_UNIT_PROVIDER_TABLES,
                unit: namedVersionColumns(),
              }) as SelectedFields,
            )
            .from(reviewUnitVersions)
            .innerJoin(
              reviewSnapshots,
              eq(
                reviewSnapshots.pullRequestId,
                reviewUnitVersions.pullRequestId,
              ),
            )
            .innerJoin(snapshotFiles, listedIn())
            .innerJoin(
              pullRequests,
              eq(reviewSnapshots.pullRequestId, pullRequests.id),
            )
            .innerJoin(
              repositories,
              eq(pullRequests.repositoryId, repositories.id),
            )
            .leftJoin(
              providerConnections,
              eq(repositories.connectionId, providerConnections.id),
            )
            .innerJoin(
              workspaceMembers,
              eq(repositories.workspaceId, workspaceMembers.workspaceId),
            )
            .where(
              and(resolvedPairs(versions), reviewerScope(userId, options)),
            ),
          options.limit,
        )
      : [],
    rowIds.length > 0
      ? withLimit(
          db
            .select(select(ROW_NAMED_UNIT_PROVIDER_TABLES) as SelectedFields)
            .from(reviewUnits)
            .innerJoin(
              reviewSnapshots,
              eq(reviewUnits.snapshotId, reviewSnapshots.id),
            )
            .innerJoin(
              pullRequests,
              eq(reviewSnapshots.pullRequestId, pullRequests.id),
            )
            .innerJoin(
              repositories,
              eq(pullRequests.repositoryId, repositories.id),
            )
            .leftJoin(
              providerConnections,
              eq(repositories.connectionId, providerConnections.id),
            )
            .innerJoin(
              workspaceMembers,
              eq(repositories.workspaceId, workspaceMembers.workspaceId),
            )
            .where(namedUnitFilter(userId, rowIds, options)),
          options.limit,
        )
      : [],
  ]);
  return limited(
    [...fromVersions, ...fromRows],
    options.limit,
  ) as unknown as NamedUnitProviderRow<Selection>[];
}

/**
 * Lists the pull requests the named units belong to, once each, without an
 * authorization check; callers have already authorized the units.
 */
export function pullRequestsOfUnits(
  db: Pick<Reader, "selectDistinct">,
  unitIds: readonly string[],
) {
  return db
    .selectDistinct({
      pullRequestId: pullRequests.id,
      repositoryId: pullRequests.repositoryId,
      number: pullRequests.number,
      externalId: pullRequests.externalId,
    })
    .from(reviewUnits)
    .innerJoin(reviewSnapshots, eq(reviewUnits.snapshotId, reviewSnapshots.id))
    .innerJoin(pullRequests, eq(reviewSnapshots.pullRequestId, pullRequests.id))
    .where(inArray(reviewUnits.id, [...unitIds]));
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
 * Maps ids a client names units by to the `review_unit` rows a statement
 * that writes review state names.
 *
 * Reading from versions, a version id names the row of the newest snapshot
 * that lists the version, a published one before a retired one, and a row id
 * names itself; an id that is both is taken as a version, and one that names
 * neither, or a version whose newest snapshot has no rows, is absent.
 * Reading from rows, every id names itself and the statement that uses it
 * checks it.
 */
export async function unitRowIdsOf(
  db: ExecuteReader,
  unitIds: readonly string[],
): Promise<Map<string, string>> {
  if (reviewUnitStorageMode() === "legacy") {
    return new Map(unitIds.map((id) => [id, id]));
  }
  const candidates = await writableUnitCandidates(db, unitIds);
  const rows = new Map<string, string>();
  for (const [id, { row, version }] of candidates) {
    const chosen = version ? version.row : row;
    if (chosen) rows.set(id, chosen);
  }
  return rows;
}

/**
 * Maps `review_unit` rows to the ids clients name them by: the version a
 * snapshot read from versions lists for the row, and otherwise the row
 * itself. Every row given is present.
 */
export async function clientUnitIdsOf(
  db: ExecuteReader,
  rowIds: readonly string[],
): Promise<Map<string, string>> {
  const ids = new Map(rowIds.map((id) => [id, id]));
  if (reviewUnitStorageMode() === "legacy" || rowIds.length === 0) return ids;
  for (const [rowId, versionId] of await versionsOfUnitRows(db, rowIds)) {
    ids.set(rowId, versionId);
  }
  return ids;
}

/**
 * Maps ids a client named units of one pull request by, versions or
 * `review_unit` rows of any of its snapshots, to their stable keys. The
 * newest member with that stable key is the unit such an id stands for; an
 * id that names neither is absent.
 */
export async function stableKeysOfNamedUnits(
  db: Pick<Reader, "select">,
  pullRequestId: string,
  unitIds: readonly string[],
): Promise<Map<string, string>> {
  const ids = [...new Set(unitIds)];
  if (ids.length === 0) return new Map();
  const [versions, rows] = await Promise.all([
    db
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
      ),
    db
      .select({ id: reviewUnits.id, stableKey: reviewUnits.stableKey })
      .from(reviewUnits)
      .innerJoin(
        reviewSnapshots,
        eq(reviewUnits.snapshotId, reviewSnapshots.id),
      )
      .where(
        and(
          inArray(reviewUnits.id, ids),
          eq(reviewSnapshots.pullRequestId, pullRequestId),
        ),
      ),
  ]);
  return new Map(
    [...rows, ...versions].map(({ id, stableKey }) => [id, stableKey]),
  );
}

/**
 * Names the unit a stored record was written on as clients name it: its
 * version when reads use versions and the record knows it, else its row, or
 * its version when it was written on a snapshot without rows.
 */
export function recordUnitId(record: {
  unitId: string | null;
  unitVersionId: string | null;
}) {
  return reviewUnitStorageMode() === "versioned"
    ? (record.unitVersionId ?? record.unitId)
    : (record.unitId ?? record.unitVersionId);
}

/**
 * Matches the AI jobs about one unit a client names. Read from versions, a
 * job is about every snapshot that holds the code it was asked about, so it
 * matches by version as well as by row. Read from rows, a job matches by row,
 * or by version when it ran on a snapshot without rows.
 */
export function aiJobsAboutUnit(
  columns: { unitId: AnyColumn; unitVersionId: AnyColumn },
  unitId: string,
) {
  return reviewUnitStorageMode() === "versioned"
    ? or(eq(columns.unitVersionId, unitId), eq(columns.unitId, unitId))
    : or(
        eq(columns.unitId, unitId),
        and(isNull(columns.unitId), eq(columns.unitVersionId, unitId)),
      );
}

/**
 * Matches AI jobs about no one unit, such as a pull request's review: a job
 * about a unit names its row, its version or both.
 */
export function aiJobsAboutNoUnit(columns: {
  unitId: AnyColumn;
  unitVersionId: AnyColumn;
}) {
  return and(isNull(columns.unitId), isNull(columns.unitVersionId));
}

/**
 * The `review_unit_version` a unit is in its snapshot, as an expression a
 * statement that writes review state for one unit can store beside the unit's
 * id.
 *
 * It is the version the unit's snapshot file lists with the unit's stable key
 * and semantic hash, and null for a unit of a snapshot stored without
 * versions. A statement that writes many units resolves them together with
 * {@link unitVersionsOfUnits}. Given a column, it is the version of the unit
 * each row of the outer statement names.
 */
export function unitVersionIdOfUnit(unitId: string | AnyColumn): SQL {
  const unitTable = sql.identifier(getTableName(reviewUnits));
  const snapshotTable = sql.identifier(getTableName(reviewSnapshots));
  const fileTable = sql.identifier(getTableName(snapshotFiles));
  const versionTable = sql.identifier(getTableName(reviewUnitVersions));
  return sql`(
    select version.id
    from ${unitTable} unit
    join ${snapshotTable} snapshot on snapshot.id = unit."snapshotId"
    join ${fileTable} file
      on file."snapshotId" = unit."snapshotId" and file.path = unit.path
    join ${versionTable} version
      on version."pullRequestId" = snapshot."pullRequestId"
      and version."stableKey" = unit."stableKey"
      and version."semanticHash" = unit."semanticHash"
      and version.id = any(file."unitIds")
    where unit.id = ${typeof unitId === "string" ? sql`${unitId}::uuid` : unitId}
    limit 1
  )`;
}

/** The name of the CTE {@link unitVersionsOfUnits} attaches. */
const UNIT_VERSION_CTE = "unit_version";

/**
 * The `review_unit_version` each of these units is in its snapshot, for a
 * statement that writes review state for many units at once.
 *
 * `cte` goes on the statement through `.with(...)`; it reads each snapshot
 * file holding one of the units once, however many of its units are named.
 * `of(unitId)` is then the version of one of those units: the one its file
 * lists with its stable key and semantic hash, and null for a unit of a
 * snapshot stored without versions or for a null unit.
 */
export function unitVersionsOfUnits(
  db: Pick<Reader, "$with">,
  unitIds: readonly (string | null)[],
) {
  const unitTable = sql.identifier(getTableName(reviewUnits));
  const snapshotTable = sql.identifier(getTableName(reviewSnapshots));
  const fileTable = sql.identifier(getTableName(snapshotFiles));
  const versionTable = sql.identifier(getTableName(reviewUnitVersions));
  const ids = [...new Set(unitIds.filter((id): id is string => id !== null))];
  const cte = db
    .$with(UNIT_VERSION_CTE, {
      unitId: sql<string>`unit_id`,
      versionId: sql<string>`version_id`,
    })
    .as(sql`
      with named as materialized (
        select
          unit.id,
          unit."snapshotId",
          unit.path,
          unit."stableKey",
          unit."semanticHash",
          snapshot."pullRequestId"
        from ${unitTable} unit
        join ${snapshotTable} snapshot on snapshot.id = unit."snapshotId"
        where unit.id = any(${sql.param(ids)}::uuid[])
      ),
      listed as materialized (
        select file."snapshotId", file.path, member.id
        from ${fileTable} file
        cross join lateral unnest(file."unitIds") as member(id)
        where (file."snapshotId", file.path) in (
          select "snapshotId", path from named
        )
      )
      select distinct on (named.id)
        named.id as unit_id,
        version.id as version_id
      from named
      join ${versionTable} version
        on version."pullRequestId" = named."pullRequestId"
        and version."stableKey" = named."stableKey"
        and version."semanticHash" = named."semanticHash"
      join listed
        on listed."snapshotId" = named."snapshotId"
        and listed.path = named.path
        and listed.id = version.id
      order by named.id`);
  const name = sql.identifier(UNIT_VERSION_CTE);
  return {
    cte,
    of: (unitId: string | null): SQL =>
      unitId === null
        ? sql`null::uuid`
        : sql`(select version_id from ${name} where unit_id = ${unitId}::uuid)`,
  };
}

/**
 * Maps the stable keys of a snapshot's units in these files to the
 * `review_unit_version` ids the files list for them, in one read of the files'
 * unit arrays. A snapshot stored without versions maps nothing.
 */
export async function unitVersionIdsByStableKey(
  db: Pick<Reader, "execute">,
  snapshotId: string,
  paths: readonly string[],
): Promise<Map<string, string>> {
  if (paths.length === 0) return new Map();
  const fileTable = sql.identifier(getTableName(snapshotFiles));
  const versionTable = sql.identifier(getTableName(reviewUnitVersions));
  const { rows } = await db.execute<{ stableKey: string; id: string }>(sql`
    select version."stableKey", version.id
    from ${fileTable} file
    cross join lateral unnest(file."unitIds") as member(id)
    join ${versionTable} version on version.id = member.id
    where file."snapshotId" = ${snapshotId}
      and file.path = any(${sql.param([...new Set(paths)])}::text[])`);
  return new Map(rows.map(({ stableKey, id }) => [stableKey, id]));
}

/**
 * Reads the published version of the snapshots holding these units, and holds
 * those snapshots with a share lock until the transaction ends.
 */
export function lockSnapshotsOfUnits(
  tx: Pick<Transaction, "select">,
  unitIds: readonly string[],
) {
  return tx
    .select({ version: reviewSnapshots.version })
    .from(reviewUnits)
    .innerJoin(reviewSnapshots, eq(reviewSnapshots.id, reviewUnits.snapshotId))
    .where(inArray(reviewUnits.id, [...new Set(unitIds)]))
    .for("share", { of: reviewSnapshots });
}

/** The newest snapshot member of one pull request that has a stable key. */
export interface LatestMember {
  id: string;
  stableKey: string;
  semanticHash: string;
  contentHash: string;
  complexity: number;
  requiresReReview: boolean;
  snapshotId: string;
  unitStorage: number;
  pullRequestId: string;
}

/**
 * Finds, per pull request, the members of its newest snapshot that have the
 * given stable keys.
 *
 * The newest snapshot is chosen before stable keys are matched, so a key the
 * newest snapshot no longer has finds nothing rather than an intermediate
 * revision. A snapshot still being prepared is not yet a snapshot, so the
 * newest published one answers.
 */
export async function latestMembersByStableKey(
  tx: Pick<Reader, "select" | "selectDistinctOn">,
  scopes: ReadonlyMap<string, ReadonlySet<string>>,
): Promise<LatestMember[]> {
  const filters = [...scopes].map(([pullRequestId, stableKeys]) =>
    and(
      eq(reviewSnapshots.pullRequestId, pullRequestId),
      eq(
        reviewSnapshots.id,
        tx
          .select({ id: reviewSnapshots.id })
          .from(reviewSnapshots)
          .where(eq(reviewSnapshots.pullRequestId, pullRequestId))
          .orderBy(desc(reviewSnapshots.version))
          .limit(1),
      ),
      inArray(reviewUnits.stableKey, [...stableKeys]),
    ),
  );
  if (filters.length === 0) return [];
  return tx
    .selectDistinctOn([reviewSnapshots.pullRequestId, reviewUnits.stableKey], {
      id: reviewUnits.id,
      stableKey: reviewUnits.stableKey,
      semanticHash: reviewUnits.semanticHash,
      contentHash: reviewUnits.contentHash,
      complexity: reviewUnits.complexity,
      requiresReReview: reviewUnits.requiresReReview,
      snapshotId: reviewUnits.snapshotId,
      unitStorage: reviewSnapshots.unitStorage,
      pullRequestId: reviewSnapshots.pullRequestId,
    })
    .from(reviewUnits)
    .innerJoin(reviewSnapshots, eq(reviewUnits.snapshotId, reviewSnapshots.id))
    .where(or(...filters))
    .orderBy(
      reviewSnapshots.pullRequestId,
      reviewUnits.stableKey,
      desc(reviewSnapshots.version),
    );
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
 * Lists every unit, across all snapshots of each pull request, that has one
 * of the given stable keys: the units a review of one of them was saved on.
 */
export function unitsWithStableKeys(
  db: Pick<Reader, "select">,
  scopes: ReadonlyArray<{
    pullRequestId: string;
    stableKeys: readonly string[];
  }>,
) {
  return db
    .select({
      id: reviewUnits.id,
      pullRequestId: reviewSnapshots.pullRequestId,
      stableKey: reviewUnits.stableKey,
    })
    .from(reviewUnits)
    .innerJoin(reviewSnapshots, eq(reviewUnits.snapshotId, reviewSnapshots.id))
    .where(
      or(
        ...scopes.map(({ pullRequestId, stableKeys }) =>
          and(
            eq(reviewSnapshots.pullRequestId, pullRequestId),
            oneOf(reviewUnits.stableKey, stableKeys),
          ),
        ),
      ),
    );
}

/**
 * Selects every review unit any revision of one pull request has held,
 * optionally only those of one file, or only those of revisions whose units
 * are not stored as versions, as a subquery.
 *
 * A comment stays published when the pull request moves on, but the unit it
 * was recorded against belongs to the revision it was written on. Who wrote a
 * provider comment is therefore a question about the pull request, never
 * about whichever revision happens to be current.
 */
export function pullRequestUnitIds(
  db: SelectReader,
  pullRequestId: string,
  {
    path,
    readFromRows = false,
  }: { path?: string; readFromRows?: boolean } = {},
) {
  return db
    .select({ id: reviewUnits.id })
    .from(reviewUnits)
    .innerJoin(reviewSnapshots, eq(reviewUnits.snapshotId, reviewSnapshots.id))
    .where(
      and(
        eq(reviewSnapshots.pullRequestId, pullRequestId),
        path === undefined ? undefined : eq(reviewUnits.path, path),
        readFromRows ? lt(reviewSnapshots.unitStorage, 2) : undefined,
      ),
    );
}

/**
 * Matches the review comments recorded on one pull request, optionally only
 * those on one file, whichever revision they were written on.
 *
 * Read from versions, a comment carries its pull request and path itself;
 * otherwise it is found through every unit any revision held, or, written on
 * a snapshot without rows, by its pull request and path.
 */
export function pullRequestComments(
  db: SelectReader,
  pullRequestId: string,
  path?: string,
) {
  const byPullRequest = and(
    eq(reviewComments.pullRequestId, pullRequestId),
    path === undefined ? undefined : eq(reviewComments.path, path),
  );
  if (reviewUnitStorageMode() === "versioned") return byPullRequest;
  return or(
    inArray(
      reviewComments.unitId,
      pullRequestUnitIds(db, pullRequestId, { path }),
    ),
    and(isNull(reviewComments.unitId), byPullRequest),
  );
}

/**
 * Reads the comments ReviewDuck published on one pull request, with the
 * file each sits on and the unit it was written on: its row, or its version
 * when it was written on a snapshot without rows.
 */
export async function publishedPullRequestComments(
  db: SelectReader,
  pullRequestId: string,
) {
  if (reviewUnitStorageMode() === "versioned") {
    return db
      .select({
        unitId: sql<string>`coalesce(${reviewComments.unitVersionId}, ${reviewComments.unitId})`,
        userId: reviewComments.userId,
        line: reviewComments.line,
        path: sql<string>`coalesce(${reviewComments.path}, ${reviewUnits.path})`,
        providerExternalId: reviewComments.providerExternalId,
        providerCommentExternalId: reviewComments.providerCommentExternalId,
      })
      .from(reviewComments)
      .leftJoin(reviewUnits, eq(reviewUnits.id, reviewComments.unitId))
      .where(
        and(
          eq(reviewComments.status, "published"),
          eq(reviewComments.pullRequestId, pullRequestId),
        ),
      );
  }
  return db
    .select({
      unitId: sql<string>`coalesce(${reviewComments.unitId}, ${reviewComments.unitVersionId})`,
      userId: reviewComments.userId,
      line: reviewComments.line,
      path: sql<string>`coalesce(${reviewUnits.path}, ${reviewComments.path})`,
      providerExternalId: reviewComments.providerExternalId,
      providerCommentExternalId: reviewComments.providerCommentExternalId,
    })
    .from(reviewComments)
    .leftJoin(reviewUnits, eq(reviewUnits.id, reviewComments.unitId))
    .where(
      and(
        eq(reviewComments.status, "published"),
        pullRequestComments(db, pullRequestId),
        or(
          isNotNull(reviewComments.unitId),
          isNotNull(reviewComments.unitVersionId),
        ),
      ),
    );
}

/**
 * Reads the comments written on one unit a client named, oldest first. A
 * unit read from versions has every comment written on its code, in any
 * snapshot that holds it.
 */
export function unitComments(
  db: Pick<Reader, "query">,
  unit: { id: string; unitStorage: number },
) {
  return db.query.reviewComments.findMany({
    where: readsUnitVersions(unit)
      ? eq(reviewComments.unitVersionId, unit.id)
      : eq(reviewComments.unitId, unit.id),
    orderBy: [reviewComments.createdAt],
  });
}

/**
 * Lists a snapshot's stored per-edge dependencies by the stable keys of the
 * two units, which name the same members however the snapshot is read.
 */
export function unitDependencyKeys(db: SelectReader, snapshotId: string) {
  const dependencyUnits = alias(reviewUnits, "dependency_unit");
  return db
    .select({
      stableKey: reviewUnits.stableKey,
      dependencyKey: dependencyUnits.stableKey,
    })
    .from(reviewUnitDependencies)
    .innerJoin(
      reviewUnits,
      and(
        eq(reviewUnits.id, reviewUnitDependencies.unitId),
        eq(reviewUnits.snapshotId, snapshotId),
      ),
    )
    .innerJoin(
      dependencyUnits,
      eq(dependencyUnits.id, reviewUnitDependencies.dependencyId),
    );
}

/**
 * The complexity of the unit a sign-off was saved on, as an expression over
 * the `sign_off` row of the outer statement: its version's, when it names
 * one, and otherwise its `review_unit` row's. Null when it names neither.
 */
export function signOffComplexity(): SQL<number | null> {
  return sql<number | null>`coalesce(
    (
      select ${reviewUnitVersions.complexity} from ${reviewUnitVersions}
      where ${reviewUnitVersions.id} = ${signOffs.unitVersionId}
    ),
    (
      select ${reviewUnits.complexity} from ${reviewUnits}
      where ${reviewUnits.id} = ${signOffs.unitId}
    )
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

/**
 * Lists each concept's member unit ids in member order, as versions when the
 * concepts' snapshot is read from versions.
 */
export async function loadConceptMemberIds(
  db: Pick<Reader, "select" | "execute">,
  conceptIds: readonly string[],
  snapshot: { unitStorage: number },
) {
  if (readsUnitVersions(snapshot)) {
    return loadVersionedConceptMembers(db, conceptIds);
  }
  const membersByConcept = new Map<string, string[]>();
  if (conceptIds.length === 0) return membersByConcept;
  const rows = await db
    .select()
    .from(reviewConceptMembers)
    .where(inArray(reviewConceptMembers.conceptId, [...conceptIds]));
  for (const member of rows.sort(
    (left, right) => left.memberOrder - right.memberOrder,
  )) {
    const existing = membersByConcept.get(member.conceptId);
    if (existing) existing.push(member.unitId);
    else membersByConcept.set(member.conceptId, [member.unitId]);
  }
  return membersByConcept;
}

/**
 * Lists the member unit ids of the concepts one layout holds, each in member
 * order, as versions when its snapshot is read from versions. A layout based
 * on another holds none of its own; pass {@link conceptSourceLayoutId}.
 */
export async function loadLayoutMemberIds(
  db: Pick<Reader, "select" | "execute">,
  layoutId: string,
  snapshot: { unitStorage: number },
) {
  if (readsUnitVersions(snapshot)) {
    const concepts = await db
      .select({ id: reviewConcepts.id })
      .from(reviewConcepts)
      .where(eq(reviewConcepts.layoutId, layoutId));
    return loadVersionedConceptMembers(
      db,
      concepts.map(({ id }) => id),
    );
  }
  const memberships = await db
    .select()
    .from(reviewConceptMembers)
    .where(eq(reviewConceptMembers.layoutId, layoutId));
  const membersByConcept = new Map<string, string[]>();
  for (const member of memberships.sort(
    (left, right) => left.memberOrder - right.memberOrder,
  )) {
    membersByConcept.set(member.conceptId, [
      ...(membersByConcept.get(member.conceptId) ?? []),
      member.unitId,
    ]);
  }
  return membersByConcept;
}

/**
 * Selects the ids of every unit the concepts of one layout hold, as a
 * subquery, as versions when its snapshot is read from versions. A layout
 * based on another holds none of its own; pass {@link conceptSourceLayoutId}.
 */
export function layoutMemberUnitIds(
  db: SelectReader,
  layoutId: string,
  snapshot: { unitStorage: number },
): SQLWrapper {
  if (readsUnitVersions(snapshot)) return versionedLayoutMemberIds(layoutId);
  return db
    .select({ id: reviewConceptMembers.unitId })
    .from(reviewConceptMembers)
    .where(eq(reviewConceptMembers.layoutId, layoutId));
}

/**
 * Reads one concept's member units in member order, each as the unit review
 * state is written on: the `review_unit` row of a snapshot that has rows, and
 * the version of one published as versions alone.
 *
 * Read from versions, membership is the concept's version array, each
 * version standing for its snapshot's row with the same stable key, if the
 * snapshot has rows; a concept stored without the array, or of a snapshot
 * read from rows, is read from its member rows. A concept naming a version
 * that is missing, or that a snapshot with rows holds no row for, is refused
 * rather than read as fewer members, so a write never covers part of a
 * concept.
 */
export async function conceptMemberUnits(
  db: Pick<Reader, "select" | "execute">,
  conceptId: string,
): Promise<ConceptMemberRow[]> {
  const listed = await loadVersionedConceptMemberRows(db, conceptId);
  if (
    listed?.unitStorage !== null &&
    listed?.unitStorage !== undefined &&
    readsUnitVersions({ unitStorage: listed.unitStorage })
  ) {
    if (listed.missing > 0) {
      console.warn("Concept members name units their snapshot does not hold", {
        conceptId,
        missing: listed.missing,
      });
      throw new TRPCError({
        code: "CONFLICT",
        message:
          "This review concept names code its revision no longer holds. Reload before continuing.",
      });
    }
    return listed.members;
  }
  return db
    .select({
      id: reviewUnits.id,
      complexity: reviewUnits.complexity,
      semanticHash: reviewUnits.semanticHash,
      contentHash: reviewUnits.contentHash,
      stableKey: reviewUnits.stableKey,
      unitStorage: reviewSnapshots.unitStorage,
      memberOrder: reviewConceptMembers.memberOrder,
    })
    .from(reviewConceptMembers)
    .innerJoin(reviewUnits, eq(reviewConceptMembers.unitId, reviewUnits.id))
    .innerJoin(reviewSnapshots, eq(reviewUnits.snapshotId, reviewSnapshots.id))
    .where(eq(reviewConceptMembers.conceptId, conceptId))
    .orderBy(reviewConceptMembers.memberOrder);
}

// ---------------------------------------------------------------------------
// Sign-offs and waits on units
// ---------------------------------------------------------------------------

/**
 * Reads one reviewer's active sign-offs on these units, optionally newest
 * first.
 */
export async function activeSignOffsOnUnits(
  db: SelectReader,
  userId: string,
  unitIds: readonly string[],
  options: { newestFirst?: boolean } = {},
): Promise<Array<typeof signOffs.$inferSelect & { unitId: string }>> {
  const query = db
    .select()
    .from(signOffs)
    .where(
      and(
        eq(signOffs.userId, userId),
        inArray(signOffs.unitId, [...unitIds]),
        isNull(signOffs.invalidatedAt),
      ),
    );
  const rows = await (options.newestFirst
    ? query.orderBy(desc(signOffs.signedOffAt))
    : query);
  return rows.flatMap(({ unitId, ...signOff }) =>
    unitId === null ? [] : [{ ...signOff, unitId }],
  );
}

/**
 * Reads one reviewer's active sign-offs on the code of these units by review
 * key, wherever they were written, each with the unit whose code it names.
 *
 * Read from versions, such a sign-off shows a unit as signed off even when it
 * sits on an earlier revision's row, as after the code returned to what was
 * signed; taking the review back has to find it there. Read from rows, a
 * unit's sign-offs are only those on its own row, so there are none for a
 * unit of a snapshot read from rows. Every unit with the code is answered.
 */
export async function activeSignOffsOnCode(
  db: SelectReader,
  userId: string,
  units: ReadonlyArray<{
    id: string;
    pullRequestId: string;
    stableKey: string;
    semanticHash: string;
    unitStorage: number;
  }>,
) {
  const versioned = units.filter(readsUnitVersions);
  if (versioned.length === 0) return [];
  const unitsOfCode = new Map<string, string[]>();
  for (const unit of versioned) {
    const code = `${unit.pullRequestId}\u0000${unit.stableKey}\u0000${unit.semanticHash}`;
    const ids = unitsOfCode.get(code) ?? [];
    if (!ids.includes(unit.id)) ids.push(unit.id);
    unitsOfCode.set(code, ids);
  }
  const keysByPullRequest = new Map<string, Set<string>>();
  for (const unit of versioned) {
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
        `${signOff.pullRequestId}\u0000${signOff.stableKey}\u0000${signOff.semanticHash}`,
      ) ?? []
    ).map((unitId) => ({ unitId, signOff })),
  );
}

/**
 * Reads one reviewer's active sign-offs on these units together with the
 * unit's complexity, pull request and stable key, which taking a review back
 * needs.
 */
export function activeSignOffsWithUnits(
  db: SelectReader,
  userId: string,
  unitIds: readonly string[],
) {
  return db
    .select({
      id: signOffs.id,
      // The join keeps only sign-offs on one of these rows.
      unitId: sql<string>`${signOffs.unitId}`,
      signedOffAt: signOffs.signedOffAt,
      durationSeconds: signOffs.durationSeconds,
      complexity: reviewUnits.complexity,
      pullRequestId: reviewSnapshots.pullRequestId,
      stableKey: reviewUnits.stableKey,
    })
    .from(signOffs)
    .innerJoin(reviewUnits, eq(signOffs.unitId, reviewUnits.id))
    .innerJoin(reviewSnapshots, eq(reviewUnits.snapshotId, reviewSnapshots.id))
    .where(
      and(
        eq(signOffs.userId, userId),
        isNull(signOffs.invalidatedAt),
        inArray(signOffs.unitId, [...unitIds]),
      ),
    );
}

/**
 * Lists which of these units one reviewer is waiting on, stopping after
 * `limit` when the caller only asks whether any is.
 */
export async function waitingUnitIds(
  db: SelectReader,
  userId: string,
  unitIds: readonly string[],
  options: { limit?: number } = {},
) {
  const query = db
    .select({ unitId: sql<string>`${reviewWaits.unitId}` })
    .from(reviewWaits)
    .where(
      and(
        eq(reviewWaits.userId, userId),
        inArray(reviewWaits.unitId, [...unitIds]),
      ),
    );
  const rows = await (options.limit === undefined
    ? query
    : query.limit(options.limit));
  return rows.map(({ unitId }) => unitId);
}

/**
 * Lists which of these units one reviewer is waiting on, stopping after
 * `limit` when the caller only asks whether any is.
 *
 * Read from versions, a unit is waiting when a wait names its code,
 * `(pullRequestId, stableKey, contentHash)`, wherever it was written, as the
 * reader shows it. Read from rows, which a snapshot stored without versions
 * always is, only a wait on the unit's own row counts.
 */
export async function waitingUnits(
  db: SelectReader,
  userId: string,
  units: ReadonlyArray<{
    id: string;
    pullRequestId: string;
    stableKey: string;
    contentHash: string;
    unitStorage: number;
  }>,
  options: { limit?: number } = {},
) {
  if (units.length === 0) return [];
  const rowUnits = units.filter((unit) => !readsUnitVersions(unit));
  const waiting = new Set(
    rowUnits.length > 0
      ? await waitingUnitIds(
          db,
          userId,
          rowUnits.map(({ id }) => id),
          options,
        )
      : [],
  );
  const versioned = units.filter(readsUnitVersions);
  if (
    versioned.length === 0 ||
    (options.limit !== undefined && waiting.size >= options.limit)
  ) {
    return [...waiting];
  }
  const unitsOfCode = new Map<string, string[]>();
  const keysByPullRequest = new Map<string, Set<string>>();
  for (const unit of versioned) {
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

/**
 * Reads the review keys of these `review_unit` rows: the pull request, stable
 * key and hashes that name their code, with their complexity. Callers have
 * already authorized the units.
 */
export function reviewKeysOfUnits(
  db: SelectReader,
  unitIds: readonly string[],
) {
  return db
    .select({
      id: reviewUnits.id,
      pullRequestId: reviewSnapshots.pullRequestId,
      stableKey: reviewUnits.stableKey,
      semanticHash: reviewUnits.semanticHash,
      contentHash: reviewUnits.contentHash,
      complexity: reviewUnits.complexity,
      unitStorage: reviewSnapshots.unitStorage,
    })
    .from(reviewUnits)
    .innerJoin(reviewSnapshots, eq(reviewUnits.snapshotId, reviewSnapshots.id))
    .where(inArray(reviewUnits.id, [...new Set(unitIds)]));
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
 * Splits the ids a client sends to write review state into the versions of
 * snapshots read from versions, which the write keys by code, and the rest,
 * which it writes by row. Reading from rows, only an id that names a version
 * and no row is a version (see {@link versionResolution}). The versions are
 * placed as {@link writableVersions} places them.
 */
export async function writableVersionsForMember(
  db: ExecuteReader,
  userId: string,
  unitIds: readonly string[],
  requestedIn?: ReadonlyMap<string, string>,
): Promise<{ versions: WritableVersion[]; rest: string[] }> {
  const ids = [...new Set(unitIds)];
  if (ids.length === 0) return { versions: [], rest: ids };
  const versions = await writableVersions(
    db,
    userId,
    ids,
    requestedIn,
    versionResolution(),
  );
  const named = new Set(versions.map(({ requestedId }) => requestedId));
  return { versions, rest: ids.filter((id) => !named.has(id)) };
}

/**
 * Finds the members with these stable keys in their pull request's newest
 * snapshot, when it is read from versions. A sign-off saved on an unchanged
 * successor is recorded on it.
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

/** Names a snapshot's unit with one stable key as a map key. */
export function snapshotKey(snapshotId: string, stableKey: string) {
  return `${snapshotId}\u0000${stableKey}`;
}

/**
 * Finds the `review_unit` rows that hold these stable keys in these
 * snapshots, keyed by {@link snapshotKey}: the `unitId` a write of review
 * state keyed by code fills in for the snapshot it resolved the unit in.
 *
 * A snapshot published as versions alone holds no rows, and each of its
 * units maps to null, which the write stores. A unit of any other snapshot
 * that holds no row for it is absent.
 */
export async function legacyUnitRows(
  db: SelectReader,
  units: ReadonlyArray<{ snapshotId: string; stableKey: string }>,
): Promise<Map<string, string | null>> {
  const found = new Map<string, string | null>();
  if (units.length === 0) return found;
  const snapshots = await db
    .select({
      id: reviewSnapshots.id,
      unitStorage: reviewSnapshots.unitStorage,
    })
    .from(reviewSnapshots)
    .where(
      inArray(reviewSnapshots.id, [
        ...new Set(units.map(({ snapshotId }) => snapshotId)),
      ]),
    );
  const withRows = new Set(snapshots.filter(hasUnitRows).map(({ id }) => id));
  const rowUnits: (typeof units)[number][] = [];
  for (const unit of units) {
    if (withRows.has(unit.snapshotId)) rowUnits.push(unit);
    else if (snapshots.some(({ id }) => id === unit.snapshotId)) {
      found.set(snapshotKey(unit.snapshotId, unit.stableKey), null);
    }
  }
  if (rowUnits.length === 0) return found;
  const rows = await db
    .select({
      id: reviewUnits.id,
      snapshotId: reviewUnits.snapshotId,
      stableKey: reviewUnits.stableKey,
    })
    .from(reviewUnits)
    .where(
      sql`(${reviewUnits.snapshotId}, ${reviewUnits.stableKey}) in (
        select * from unnest(
          ${uuidParam(rowUnits.map(({ snapshotId }) => snapshotId))},
          ${textParam(rowUnits.map(({ stableKey }) => stableKey))}
        )
      )`,
    );
  for (const row of rows) {
    found.set(snapshotKey(row.snapshotId, row.stableKey), row.id);
  }
  return found;
}

/**
 * Finds the `review_unit` row of one snapshot's unit with a stable key, which
 * a write keyed by code fills `unitId` with: null in a snapshot published as
 * versions alone. Fails when any other snapshot holds no row for it.
 */
export async function legacyUnitRow(
  db: SelectReader,
  unit: { snapshotId: string; stableKey: string },
) {
  const row = (await legacyUnitRows(db, [unit])).get(
    snapshotKey(unit.snapshotId, unit.stableKey),
  );
  if (row === undefined) throw new Error("The review unit has no stored row");
  return row;
}

/**
 * Finds the `unitId` each unit's review state is written with, as
 * {@link legacyUnitRows} does, and fails when a snapshot that holds rows has
 * none for one of them.
 */
export async function requireLegacyUnitRows(
  db: SelectReader,
  units: ReadonlyArray<{ snapshotId: string; stableKey: string }>,
) {
  const rows = await legacyUnitRows(db, units);
  return (unit: { snapshotId: string; stableKey: string }) => {
    const row = rows.get(snapshotKey(unit.snapshotId, unit.stableKey));
    if (row === undefined) throw new Error("The review unit has no stored row");
    return row;
  };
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
 * Invalidates one reviewer's active sign-offs on these codes, every copy of
 * each review wherever it was written, and returns their ids.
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
 * Reads one reviewer's active sign-offs on these units, newest first, each
 * with the unit it counts for: by code for a unit read from versions, by row
 * otherwise.
 */
export async function activeSignOffsOfUnits(
  db: SelectReader,
  userId: string,
  units: ReadonlyArray<SignedCode & { id: string; unitStorage: number }>,
) {
  const versioned = units.filter(readsUnitVersions);
  const rowUnits = units.filter((unit) => !readsUnitVersions(unit));
  const [byCode, byRow] = await Promise.all([
    activeSignOffsByCode(db, userId, versioned),
    rowUnits.length > 0
      ? activeSignOffsOnUnits(
          db,
          userId,
          rowUnits.map(({ id }) => id),
          { newestFirst: true },
        )
      : [],
  ]);
  const unitsOfCode = new Map<string, string[]>();
  for (const unit of versioned) {
    const key = signedCodeKey(unit);
    unitsOfCode.set(key, [...(unitsOfCode.get(key) ?? []), unit.id]);
  }
  return [
    ...byCode.flatMap((signOff) =>
      (
        unitsOfCode.get(
          signedCodeKey({
            pullRequestId: signOff.pullRequestId ?? "",
            stableKey: signOff.stableKey ?? "",
            semanticHash: signOff.semanticHash,
          }),
        ) ?? []
      ).map((unitId) => ({ unitId, signOff })),
    ),
    ...byRow.map((signOff) => ({ unitId: signOff.unitId, signOff })),
  ];
}

/**
 * The ids a review record written on a unit a client names stores: the
 * `review_unit` row it fills `unitId` with, null when the snapshot it is
 * written on has no rows, and the version its code is, when its snapshot is
 * stored as versions.
 *
 * A version id names the row of the newest snapshot that lists it, and a row
 * id names itself and the version its snapshot lists for it. An id that is
 * both is taken as a version reading from versions and as a row reading from
 * rows. An id that names nothing is absent.
 */
export async function unitRecordIdsOf(
  db: ExecuteReader,
  unitIds: readonly string[],
): Promise<
  Map<string, { unitId: string | null; unitVersionId: string | null }>
> {
  const ids = [...new Set(unitIds)];
  const records = new Map<
    string,
    { unitId: string | null; unitVersionId: string | null }
  >();
  if (ids.length === 0) return records;
  const candidates = await writableUnitCandidates(db, ids);
  const prefersRow = reviewUnitStorageMode() === "legacy";
  const rows: string[] = [];
  for (const [id, { row, version }] of candidates) {
    if (version && !(prefersRow && row)) {
      records.set(id, { unitId: version.row, unitVersionId: id });
    } else if (row) rows.push(row);
  }
  const versions = await versionsOfUnitRows(db, rows);
  for (const row of rows) {
    records.set(row, { unitId: row, unitVersionId: versions.get(row) ?? null });
  }
  return records;
}

/**
 * Finds the unit a client names among one snapshot's members, as a record
 * written about it stores it: the `review_unit` row the snapshot holds for it,
 * if it has rows, and, when the snapshot is stored as versions, its version.
 * Absent when the snapshot does not hold the unit.
 */
export async function snapshotUnitRecord(
  db: Pick<Reader, "query" | "select" | "execute">,
  snapshot: { id: string; unitStorage: number },
  unitId: string,
): Promise<
  | { unitId: string | null; unitVersionId: string }
  | { unitId: string; unitVersionId: null }
  | undefined
> {
  const record = (await unitRecordIdsOf(db, [unitId])).get(unitId);
  if (!record) return undefined;
  if (readsUnitVersions(snapshot)) {
    if (!record.unitVersionId) return undefined;
    const [member] = await loadSnapshotUnits(
      db,
      { snapshotId: snapshot.id, unitStorage: snapshot.unitStorage },
      {
        columns: { stableKey: true },
        ids: [record.unitVersionId],
        order: "none",
        limit: 1,
      },
    );
    if (!member) return undefined;
    return {
      unitId: await legacyUnitRow(db, {
        snapshotId: snapshot.id,
        stableKey: member.stableKey,
      }),
      unitVersionId: record.unitVersionId,
    };
  }
  if (!record.unitId) return undefined;
  const [row] = await loadSnapshotUnits(
    db,
    { snapshotId: snapshot.id },
    {
      columns: { id: true },
      ids: [record.unitId],
      order: "none",
      limit: 1,
      readFrom: "rows",
    },
  );
  return row ? { unitId: record.unitId, unitVersionId: null } : undefined;
}

/**
 * Reads one reviewer's waits on members of one snapshot, each named by the
 * member's id as the snapshot is read.
 */
export async function reviewerWaitsOnMembers(
  db: SelectReader,
  userId: string,
  snapshot: { id: string; pullRequestId: string; unitStorage: number },
  unitIds: readonly string[],
) {
  if (unitIds.length === 0) return [];
  if (readsUnitVersions(snapshot)) {
    const members = new Set(unitIds);
    const waits = await waitedVersions(db, userId, snapshot.pullRequestId);
    const seen = new Set<string>();
    return waits.flatMap(({ id, providerThreadIds, observedCommentIds }) => {
      if (!members.has(id) || seen.has(id)) return [];
      seen.add(id);
      return [{ unitId: id, providerThreadIds, observedCommentIds }];
    });
  }
  return db
    .select({
      unitId: sql<string>`${reviewWaits.unitId}`,
      providerThreadIds: reviewWaits.providerThreadIds,
      observedCommentIds: reviewWaits.observedCommentIds,
    })
    .from(reviewWaits)
    .where(
      and(
        eq(reviewWaits.userId, userId),
        inArray(reviewWaits.unitId, [...unitIds]),
      ),
    );
}

/**
 * Reads every reviewer's sign-offs, waits and comments on the units of the
 * published snapshots of some pull requests, for export, each naming its unit
 * as {@link loadSnapshotUnits} names it: read from versions, the version it
 * was written on, or the version its row's snapshot lists for the row, or the
 * row when that snapshot is stored without versions; read from rows, the row,
 * or the version when it names no row. A record written on a snapshot without
 * rows, or whose row's snapshot was deleted, is found by its pull request. The
 * statement takes the pull requests as one parameter rather than one per
 * unit.
 */
export async function reviewRecordsOfPullRequests(
  db: SelectReader,
  pullRequestIds: readonly string[],
) {
  if (pullRequestIds.length === 0) {
    return { signOffs: [], waits: [], comments: [] };
  }
  const subjects = sql`any(${sql.param([...new Set(pullRequestIds)])}::uuid[])`;
  const exportedUnits = db
    .select({ id: reviewUnits.id })
    .from(reviewUnits)
    .innerJoin(reviewSnapshots, eq(reviewUnits.snapshotId, reviewSnapshots.id))
    .where(
      and(
        sql`${reviewSnapshots.pullRequestId} = ${subjects}`,
        publishedSnapshot(),
      ),
    );
  /** Matches the records on an exported unit, or on none, of these pull requests. */
  const exported = (columns: { unitId: AnyColumn; pullRequestId: AnyColumn }) =>
    or(
      inArray(columns.unitId, exportedUnits),
      and(isNull(columns.unitId), sql`${columns.pullRequestId} = ${subjects}`),
    );
  /** The version a wait watches, which it names by code rather than by id. */
  const waitedVersion = sql`(
    select ${reviewUnitVersions.id} from ${reviewUnitVersions}
    where ${reviewUnitVersions.pullRequestId} = ${reviewWaits.pullRequestId}
      and ${reviewUnitVersions.stableKey} = ${reviewWaits.stableKey}
      and ${reviewUnitVersions.contentHash} = ${reviewWaits.contentHash}
    order by ${reviewUnitVersions.createdAt} desc
    limit 1
  )`;
  const versioned = reviewUnitStorageMode() === "versioned";
  const [signOffRecords, waits, comments] = await Promise.all([
    db
      .select({
        ...getTableColumns(signOffs),
        unitId: versioned
          ? sql<string>`coalesce(${signOffs.unitVersionId}, ${unitVersionIdOfUnit(signOffs.unitId)}, ${signOffs.unitId})`
          : sql<string>`coalesce(${signOffs.unitId}, ${signOffs.unitVersionId})`,
      })
      .from(signOffs)
      .where(exported(signOffs)),
    db
      .select({
        ...getTableColumns(reviewWaits),
        unitId: versioned
          ? sql<string>`coalesce(${unitVersionIdOfUnit(reviewWaits.unitId)}, ${reviewWaits.unitId}, ${waitedVersion})`
          : sql<string>`coalesce(${reviewWaits.unitId}, ${waitedVersion})`,
      })
      .from(reviewWaits)
      .where(exported(reviewWaits)),
    db
      .select({
        ...getTableColumns(reviewComments),
        unitId: versioned
          ? sql<string>`coalesce(${reviewComments.unitVersionId}, ${unitVersionIdOfUnit(reviewComments.unitId)}, ${reviewComments.unitId})`
          : sql<string>`coalesce(${reviewComments.unitId}, ${reviewComments.unitVersionId})`,
      })
      .from(reviewComments)
      .where(exported(reviewComments)),
  ]);
  return { signOffs: signOffRecords, waits, comments };
}

/**
 * Reports whether the reviewer signed off any unit of this snapshot since it
 * was published, which locks the snapshot's concept grouping for them. Read
 * from versions, a sign-off since then on code the snapshot holds counts,
 * wherever it was written, since a sign-off names code rather than one
 * snapshot's unit.
 */
export async function hasSignOffSinceSnapshot(
  db: SelectReader,
  userId: string,
  snapshot: {
    id: string;
    createdAt: Date;
    pullRequestId: string;
    unitStorage: number;
  },
) {
  if (readsUnitVersions(snapshot)) {
    return signedOffSincePublication(db, userId, snapshot);
  }
  const signed = await db
    .select({ id: signOffs.id })
    .from(signOffs)
    .innerJoin(reviewUnits, eq(signOffs.unitId, reviewUnits.id))
    .where(
      and(
        eq(reviewUnits.snapshotId, snapshot.id),
        eq(signOffs.userId, userId),
        isNull(signOffs.invalidatedAt),
        gte(signOffs.signedOffAt, snapshot.createdAt),
      ),
    )
    .limit(1);
  return signed.length > 0;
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

/**
 * Finds the reviewer's active sign-off on the same stable key as the outer
 * review unit in an earlier snapshot of its pull request.
 *
 * The lookup is correlated with the outer unit, so Postgres answers it with a
 * few index probes per unit instead of reading every sign-off the reviewer
 * has carried forward across revisions. A first snapshot has nothing earlier.
 */
function priorSignOffOfUnit(
  db: SelectReader,
  userId: string,
  snapshot: Pick<ReviewedSnapshot, "pullRequestId" | "version">,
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

/** One reviewer's sign-offs and waits on a snapshot's reviewable members. */
export interface ReviewerSnapshotState {
  /** Active sign-offs on the snapshot's reviewable members. */
  signOffs: ReadonlyArray<{ unitId: string; signedOffAt: Date }>;
  /** Waits on the snapshot's reviewable members. */
  waits: ReadonlyArray<{ unitId: string; waitingSince: Date }>;
  /** Stable keys of changed members the reviewer signed off earlier. */
  changedSinceSignOffKeys: ReadonlySet<string>;
  /** Stable keys of the previous snapshot's members. */
  previousStableKeys: ReadonlySet<string>;
  /**
   * Stable keys of the members new in this snapshot. When given, a member
   * existed before unless it is one of them, and `previousStableKeys` is not
   * read.
   */
  newStableKeys?: ReadonlySet<string>;
}

/**
 * Reads one reviewer's sign-offs, waits and earlier sign-offs on a whole
 * snapshot, and the previous snapshot's stable keys, in one round.
 *
 * Sign-offs and waits are joined to the snapshot's reviewable units rather
 * than listed by unit id, which keeps a whole-repository snapshot from
 * sending tens of thousands of parameters. Only a member a revision changed
 * can have changed since a sign-off, so earlier sign-offs are looked up for
 * those members alone.
 */
export async function loadReviewerSnapshotState(
  db: Database,
  userId: string,
  snapshot: ReviewedSnapshot & { unitStorage: number },
  previousSnapshot: { id: string } | undefined,
): Promise<ReviewerSnapshotState> {
  if (readsUnitVersions(snapshot)) {
    return loadVersionedReviewerState(db, userId, snapshot);
  }
  const priorSignOff = priorSignOffOfUnit(db, userId, snapshot);
  /** Joins a unit reference to the snapshot's reviewable units. */
  const reviewableUnitOf = (unitId: AnyPgColumn) =>
    and(
      eq(reviewUnits.id, unitId),
      eq(reviewUnits.snapshotId, snapshot.id),
      sql`${reviewUnits.kind} <> 'file'`,
    );
  const [changedUnits, previousUnits, userSignOffs, userWaits] =
    await Promise.all([
      priorSignOff
        ? db
            .select({ stableKey: reviewUnits.stableKey })
            .from(reviewUnits)
            .where(
              and(
                eq(reviewUnits.snapshotId, snapshot.id),
                eq(reviewUnits.requiresReReview, true),
                exists(priorSignOff),
              ),
            )
        : [],
      previousSnapshot
        ? db.query.reviewUnits.findMany({
            where: eq(reviewUnits.snapshotId, previousSnapshot.id),
            columns: { stableKey: true },
          })
        : [],
      db
        .select({
          // The join keeps only sign-offs on a row of this snapshot.
          unitId: sql<string>`${signOffs.unitId}`,
          signedOffAt: signOffs.signedOffAt,
        })
        .from(signOffs)
        .innerJoin(reviewUnits, reviewableUnitOf(signOffs.unitId))
        .where(
          and(eq(signOffs.userId, userId), isNull(signOffs.invalidatedAt)),
        ),
      db
        .select({
          unitId: sql<string>`${reviewWaits.unitId}`,
          waitingSince: reviewWaits.waitingSince,
        })
        .from(reviewWaits)
        .innerJoin(reviewUnits, reviewableUnitOf(reviewWaits.unitId))
        .where(eq(reviewWaits.userId, userId)),
    ]);
  return {
    signOffs: userSignOffs,
    waits: userWaits,
    changedSinceSignOffKeys: new Set(
      changedUnits.map(({ stableKey }) => stableKey),
    ),
    previousStableKeys: new Set(
      previousUnits.map(({ stableKey }) => stableKey),
    ),
  };
}

/**
 * Reads one reviewer's state on a snapshot read from versions.
 *
 * Sign-offs and waits are the reviewer's own, matched to the pull request's
 * versions by key, so a sign-off names every version of the same code and the
 * work grows with the reviewer's state rather than with the snapshot. What is
 * new or changed since a sign-off comes from the members' flags.
 */
async function loadVersionedReviewerState(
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
    // Newest first, so a version waited on from several snapshots' rows
    // shows the wait last started, the one its conversations are polled from.
    waits: [
      ...new Map(
        waits
          .toReversed()
          .map(({ id, waitingSince }) => [id, { unitId: id, waitingSince }]),
      ).values(),
    ],
    changedSinceSignOffKeys: members.changed,
    previousStableKeys: new Set(),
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
          existedBefore: state.newStableKeys
            ? !state.newStableKeys.has(member.stableKey)
            : state.previousStableKeys.has(member.stableKey),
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

/**
 * Per-unit review-state columns for one reviewer, answered by index probes.
 *
 * Each column looks a unit up by its own id or stable key, so the cost grows
 * with the units read rather than with the reviewer's whole sign-off history.
 * "Changed since your sign-off" is only asked of units a later revision
 * changed, and only of the snapshots before this one. The outer statement
 * must read review units joined to their snapshot.
 */
function reviewFactColumns(
  db: SelectReader,
  userId: string,
  snapshot: ReviewedSnapshot,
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
    signOffCarried: sql<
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

/** Writes a flag value into the statement as a literal rather than a parameter. */
function flagLiteral(value: number) {
  return sql.raw(String(value));
}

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
 * reviewable member, in review order, in a single statement.
 *
 * Each unit answers its facts through index probes, so the work grows with
 * the snapshot's units and never with the reviewer's history or the pull
 * request's earlier snapshots. Each fact is referenced once below, because
 * the planner inlines the subquery and would otherwise run a probe once per
 * reference. The facts are packed into one character per unit and gathered
 * per file, so a whole repository crosses the wire as one short row per file
 * rather than a row per unit.
 */
export async function loadFileReviewFacts(
  db: Pick<Reader, "select" | "execute">,
  userId: string,
  snapshot: ReviewedSnapshot & { unitStorage: number },
  previousSnapshotId: string | null,
) {
  if (readsUnitVersions(snapshot)) {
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
  const facts = reviewFactColumns(db, userId, snapshot, previousSnapshotId);
  const units = db
    .select({
      path: reviewUnits.path,
      reviewOrder: reviewUnits.reviewOrder,
      id: reviewUnits.id,
      signOffCarried: sql<boolean | null>`${facts.signOffCarried}`.as(
        "signOffPreserved",
      ),
      waiting: sql<boolean>`${facts.waiting}`.as("waiting"),
      existedBefore: sql<boolean>`${facts.existedBefore}`.as("existedBefore"),
      changedSinceSignOff: sql<boolean>`${facts.changedSinceSignOff}`.as(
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
          ${flagLiteral(FACT_FLAG_BASE)}
          + coalesce(
              ${units.signOffCarried}::int
                * ${flagLiteral(FACT_FLAG.signedBeforeSnapshot)}
                + ${flagLiteral(FACT_FLAG.signed)},
              0
            )
          + case when ${units.waiting}
              then ${flagLiteral(FACT_FLAG.waiting)} else 0 end
          + case when ${units.existedBefore}
              then ${flagLiteral(FACT_FLAG.existedBefore)} else 0 end
          + case when ${units.requiresReReview}
              then ${flagLiteral(FACT_FLAG.requiresReReview)} else 0 end
          + case when ${units.changedSinceSignOff}
              then ${flagLiteral(FACT_FLAG.changedSinceSignOff)} else 0 end
        ),
        ''
        order by ${units.reviewOrder}, ${units.id}
      )`.as("flags"),
    })
    .from(units)
    .groupBy(units.path)
    .as("reader_unit_flags");
  const files = await db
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
  snapshot: ReviewedSnapshot & { unitStorage: number },
  previousSnapshotId: string | null,
  path: string,
  columns: Columns,
) {
  if (readsUnitVersions(snapshot)) {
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
  const tableColumns = getTableColumns(reviewUnits);
  const selected = Object.fromEntries(
    Object.keys(columns).map((key) => [
      key,
      tableColumns[key as ReviewUnitColumn],
    ]),
  );
  const { requiresReReview, ...facts } = reviewFactColumns(
    db,
    userId,
    snapshot,
    previousSnapshotId,
  );
  const rows = await db
    .select({
      unit: selected,
      kind: reviewUnits.kind,
      ...facts,
      factRequiresReReview: requiresReReview,
    })
    .from(reviewUnits)
    .innerJoin(reviewSnapshots, eq(reviewUnits.snapshotId, reviewSnapshots.id))
    .where(
      and(eq(reviewUnits.snapshotId, snapshot.id), eq(reviewUnits.path, path)),
    )
    .orderBy(reviewUnits.reviewOrder, reviewUnits.id);
  return rows.map((row) => ({
    unit: row.unit as SelectedReviewUnit<Columns>,
    fileContext: row.kind === "file",
    facts: {
      signOffCarried: row.signOffCarried,
      waiting: row.waiting,
      existedBefore: row.existedBefore,
      changedSinceSignOff: row.changedSinceSignOff,
      requiresReReview: row.factRequiresReReview,
    } satisfies MemberReviewFacts,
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
 * through them.
 *
 * Postgres returns one row per snapshot, and every unit column it reads is in
 * the partial review_unit_progress_idx, so the wide unit rows are never
 * fetched. Snapshots without reviewable members are absent from the result.
 */
export async function snapshotReviewCounts(
  db: Pick<Reader, "select" | "execute">,
  userId: string,
  snapshotIds: readonly string[],
): Promise<SnapshotReviewCounts[]> {
  if (snapshotIds.length === 0) return [];
  const versioned =
    (await versionedSnapshotsOfScope(db, { snapshotIds })) ?? [];
  const fromRows = snapshotIds.filter((id) => !versioned.includes(id));
  const [versionCounts, rowCounts] = await Promise.all([
    versionedReviewCounts(db, userId, versioned),
    fromRows.length > 0 ? snapshotRowCounts(db, userId, fromRows) : [],
  ]);
  return [...versionCounts, ...rowCounts];
}

/** Counts review progress from the snapshots' `review_unit` rows. */
function snapshotRowCounts(
  db: SelectReader,
  userId: string,
  snapshotIds: readonly string[],
): Promise<SnapshotReviewCounts[]> {
  return db
    .select({
      snapshotId: reviewUnits.snapshotId,
      total: sql<number>`count(distinct ${reviewUnits.id})`.mapWith(Number),
      signed: sql<number>`count(distinct ${signOffs.unitId})`.mapWith(Number),
      carried:
        sql<number>`count(distinct ${signOffs.unitId}) filter (where ${signOffs.signedOffAt} < ${reviewUnits.createdAt})`.mapWith(
          Number,
        ),
      changed:
        sql<number>`count(distinct ${reviewUnits.id}) filter (where ${reviewUnits.requiresReReview})`.mapWith(
          Number,
        ),
      reviewableFiles:
        sql<number>`count(distinct ${reviewUnits.snapshotFileId})`.mapWith(
          Number,
        ),
    })
    .from(reviewUnits)
    .leftJoin(
      signOffs,
      and(
        eq(signOffs.unitId, reviewUnits.id),
        eq(signOffs.userId, userId),
        isNull(signOffs.invalidatedAt),
      ),
    )
    .where(
      and(
        inArray(reviewUnits.snapshotId, [...snapshotIds]),
        // Spelled as a literal so the planner can match the partial index.
        sql`${reviewUnits.kind} <> 'file'`,
      ),
    )
    .groupBy(reviewUnits.snapshotId);
}
