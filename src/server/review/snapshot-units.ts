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
 * Contracts every implementation keeps:
 * - A unit id names one unit of one snapshot, and its `snapshotId` is that
 *   snapshot.
 * - Within a snapshot a stable key names at most one member.
 * - Members are returned in review order unless a caller asks for no order.
 * - A file context (a unit of kind `file`) is a member, but it is never
 *   reviewed; "reviewable" members exclude it.
 */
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
  reviewConceptMembers,
  reviewSnapshots,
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

type Database = typeof database;
type Transaction = Parameters<Parameters<Database["transaction"]>[0]>[0];
type Reader = Database | Transaction;
type SelectReader = Pick<Database, "select">;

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
  db: Pick<Reader, "query">,
  scope: SnapshotUnitScope,
  query: SnapshotUnitQuery<Columns> = {},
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
  } = {},
): Promise<SnapshotMember[]> {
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
}

/** Keeps the named units of one reviewer's workspaces. */
function namedUnitFilter(
  userId: string,
  unitIds: readonly string[],
  options: NamedUnitOptions,
) {
  return and(
    oneOf(reviewUnits.id, [...new Set(unitIds)]),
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
  db: Pick<Reader, "select" | "selectDistinct">,
  userId: string,
  unitIds: readonly string[],
  select: (tables: NamedUnitTables) => Selection,
  options: NamedUnitOptions = {},
): Promise<NamedUnitRow<Selection>[]> {
  const fields: SelectedFields = select(NAMED_UNIT_TABLES);
  const query = (
    options.distinct ? db.selectDistinct(fields) : db.select(fields)
  )
    .from(reviewUnits)
    .innerJoin(reviewSnapshots, eq(reviewUnits.snapshotId, reviewSnapshots.id))
    .innerJoin(pullRequests, eq(reviewSnapshots.pullRequestId, pullRequests.id))
    .innerJoin(repositories, eq(pullRequests.repositoryId, repositories.id))
    .innerJoin(
      workspaceMembers,
      eq(repositories.workspaceId, workspaceMembers.workspaceId),
    )
    .where(namedUnitFilter(userId, unitIds, options));
  const rows = await (options.limit === undefined
    ? query
    : query.limit(options.limit));
  return rows as unknown as NamedUnitRow<Selection>[];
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
  db: Pick<Reader, "select">,
  userId: string,
  unitIds: readonly string[],
  select: (tables: NamedUnitProviderTables) => Selection,
  options: Omit<NamedUnitOptions, "distinct"> = {},
): Promise<NamedUnitProviderRow<Selection>[]> {
  const fields: SelectedFields = select(NAMED_UNIT_PROVIDER_TABLES);
  const query = db
    .select(fields)
    .from(reviewUnits)
    .innerJoin(reviewSnapshots, eq(reviewUnits.snapshotId, reviewSnapshots.id))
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
    .where(namedUnitFilter(userId, unitIds, options));
  const rows = await (options.limit === undefined
    ? query
    : query.limit(options.limit));
  return rows as unknown as NamedUnitProviderRow<Selection>[];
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
 * The `review_unit_version` a unit is in its snapshot, as an expression a
 * statement that writes review state for one unit can store beside the unit's
 * id.
 *
 * It is the version the unit's snapshot file lists with the unit's stable key
 * and semantic hash, and null for a unit of a snapshot stored without
 * versions. A statement that writes many units resolves them together with
 * {@link unitVersionsOfUnits}.
 */
export function unitVersionIdOfUnit(unitId: string): SQL {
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
    where unit.id = ${unitId}::uuid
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
  complexity: number;
  requiresReReview: boolean;
  snapshotId: string;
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
      complexity: reviewUnits.complexity,
      requiresReReview: reviewUnits.requiresReReview,
      snapshotId: reviewUnits.snapshotId,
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
 * optionally only those of one file, as a subquery.
 *
 * A comment stays published when the pull request moves on, but the unit it
 * was recorded against belongs to the revision it was written on. Who wrote a
 * provider comment is therefore a question about the pull request, never
 * about whichever revision happens to be current.
 */
export function pullRequestUnitIds(
  db: SelectReader,
  pullRequestId: string,
  path?: string,
) {
  return db
    .select({ id: reviewUnits.id })
    .from(reviewUnits)
    .innerJoin(reviewSnapshots, eq(reviewUnits.snapshotId, reviewSnapshots.id))
    .where(
      path === undefined
        ? eq(reviewSnapshots.pullRequestId, pullRequestId)
        : and(
            eq(reviewSnapshots.pullRequestId, pullRequestId),
            eq(reviewUnits.path, path),
          ),
    );
}

/**
 * Joins the unit a sign-off, wait, comment or dependency names into a
 * caller's statement, optionally only when it belongs to one snapshot. Read
 * the unit's columns through `columns`.
 */
export function joinedUnit(
  unitId: AnyPgColumn,
  options: { snapshotId?: string } = {},
) {
  return {
    table: reviewUnits,
    on:
      options.snapshotId === undefined
        ? eq(reviewUnits.id, unitId)
        : and(
            eq(reviewUnits.id, unitId),
            eq(reviewUnits.snapshotId, options.snapshotId),
          ),
    columns: reviewUnits,
  } as const;
}

// ---------------------------------------------------------------------------
// Concept membership
// ---------------------------------------------------------------------------

/** Lists each concept's member unit ids in member order. */
export async function loadConceptMemberIds(
  db: SelectReader,
  conceptIds: readonly string[],
) {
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

/** Lists one layout's concepts' member unit ids, each in member order. */
export async function loadLayoutMemberIds(db: SelectReader, layoutId: string) {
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

/** Selects the ids of every unit one layout places in a concept, as a subquery. */
export function layoutMemberUnitIds(db: SelectReader, layoutId: string) {
  return db
    .select({ id: reviewConceptMembers.unitId })
    .from(reviewConceptMembers)
    .where(eq(reviewConceptMembers.layoutId, layoutId));
}

/** Reads one concept's member units in member order. */
export function conceptMemberUnits(db: SelectReader, conceptId: string) {
  return db
    .select({
      id: reviewUnits.id,
      complexity: reviewUnits.complexity,
      semanticHash: reviewUnits.semanticHash,
      stableKey: reviewUnits.stableKey,
      memberOrder: reviewConceptMembers.memberOrder,
    })
    .from(reviewConceptMembers)
    .innerJoin(reviewUnits, eq(reviewConceptMembers.unitId, reviewUnits.id))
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
export function activeSignOffsOnUnits(
  db: SelectReader,
  userId: string,
  unitIds: readonly string[],
  options: { newestFirst?: boolean } = {},
) {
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
  return options.newestFirst
    ? query.orderBy(desc(signOffs.signedOffAt))
    : query;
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
      unitId: signOffs.unitId,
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
    .select({ unitId: reviewWaits.unitId })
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

/** Reads one reviewer's waits on these units. */
export function reviewerWaitsOnUnits(
  db: SelectReader,
  userId: string,
  unitIds: readonly string[],
) {
  return db
    .select()
    .from(reviewWaits)
    .where(
      and(
        eq(reviewWaits.userId, userId),
        inArray(reviewWaits.unitId, [...unitIds]),
      ),
    );
}

/** Reads every reviewer's sign-offs and waits on these units, for export. */
export async function reviewRecordsOfUnits(
  db: SelectReader,
  unitIds: readonly string[],
) {
  if (unitIds.length === 0) return { signOffs: [], waits: [] };
  const [signOffRecords, waits] = await Promise.all([
    db
      .select()
      .from(signOffs)
      .where(inArray(signOffs.unitId, [...unitIds])),
    db
      .select()
      .from(reviewWaits)
      .where(inArray(reviewWaits.unitId, [...unitIds])),
  ]);
  return { signOffs: signOffRecords, waits };
}

/**
 * Reports whether the reviewer signed off any unit of this snapshot since it
 * was published, which locks the snapshot's concept grouping for them.
 */
export async function hasSignOffSinceSnapshot(
  db: SelectReader,
  userId: string,
  snapshot: { id: string; createdAt: Date },
) {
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
  snapshot: ReviewedSnapshot,
  previousSnapshot: { id: string } | undefined,
): Promise<ReviewerSnapshotState> {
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
          unitId: signOffs.unitId,
          signedOffAt: signOffs.signedOffAt,
        })
        .from(signOffs)
        .innerJoin(reviewUnits, reviewableUnitOf(signOffs.unitId))
        .where(
          and(eq(signOffs.userId, userId), isNull(signOffs.invalidatedAt)),
        ),
      db
        .select({
          unitId: reviewWaits.unitId,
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
          existedBefore: state.previousStableKeys.has(member.stableKey),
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
  db: SelectReader,
  userId: string,
  snapshot: ReviewedSnapshot,
  previousSnapshotId: string | null,
) {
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
  snapshot: ReviewedSnapshot,
  previousSnapshotId: string | null,
  path: string,
  columns: Columns,
) {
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
export function snapshotReviewCounts(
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
