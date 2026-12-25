/**
 * Reads of a snapshot's units from its unit arrays and unit versions.
 *
 * A snapshot stored as versions lists its members on its `snapshot_file`
 * rows: four parallel arrays of version ids, review orders, depths and flags,
 * in review order within each file. A member's payload is its
 * `review_unit_version` row, shared by every snapshot of the pull request that
 * holds the same code, and its id is the version id a client names it by.
 *
 * A reviewer's state on a member is keyed by the code, not by a snapshot: a
 * sign-off by `(pullRequestId, userId, stableKey, semanticHash)` and a wait by
 * `(pullRequestId, userId, stableKey, contentHash)`. So the state of a whole
 * snapshot is read from the reviewer's own sign-offs and waits, and never
 * from one probe per unit.
 *
 * `snapshot-units.ts` is the interface the rest of the server reads units
 * through; nothing else imports this module.
 */
import {
  type AnyColumn,
  and,
  desc,
  eq,
  getTableColumns,
  getTableName,
  inArray,
  isNull,
  type SQL,
  type SQLWrapper,
  sql,
} from "drizzle-orm";
import {
  pullRequests,
  repositories,
  reviewConcepts,
  reviewSnapshots,
  reviewUnitVersions,
  reviewWaits,
  signOffs,
  snapshotFiles,
  workspaceMembers,
} from "@/drizzle/schema";
import type { db as database } from "~/server/db";
import { UNIT_FLAGS } from "~/server/sync/persist-snapshot-analysis";

type Database = typeof database;
type Transaction = Parameters<Parameters<Database["transaction"]>[0]>[0];
type Reader = Database | Transaction;
type SelectReader = Pick<Database, "select">;
type ExecuteReader = Pick<Reader, "execute">;

/**
 * One snapshot member with its unit's payload: the columns of its
 * `review_unit_version`, keyed by the version id, together with what the
 * snapshot records about it. Its `createdAt` is its snapshot's.
 */
export type ReviewUnitRow = Omit<
  typeof reviewUnitVersions.$inferSelect,
  "pullRequestId" | "payloadDigest" | "analysisVersion"
> & {
  snapshotId: string;
  snapshotFileId: string;
  depth: number;
  reviewOrder: number;
  requiresReReview: boolean;
};

/** The name of one review-unit column. */
export type ReviewUnitColumn = keyof ReviewUnitRow;

/** The kinds of review unit, as the schema enumerates them. */
export type ReviewUnitKind = ReviewUnitRow["kind"];

const snapshotTable = sql.identifier(getTableName(reviewSnapshots));
const fileTable = sql.identifier(getTableName(snapshotFiles));
const versionTable = sql.identifier(getTableName(reviewUnitVersions));
const signOffTable = sql.identifier(getTableName(signOffs));
const waitTable = sql.identifier(getTableName(reviewWaits));
const conceptTable = sql.identifier(getTableName(reviewConcepts));
const pullRequestTable = sql.identifier(getTableName(pullRequests));
const repositoryTable = sql.identifier(getTableName(repositories));
const memberTable = sql.identifier(getTableName(workspaceMembers));

/** Writes a flag into a statement as a literal, so plans do not depend on it. */
function flag(bit: number) {
  return sql.raw(String(bit));
}

/** A uuid array parameter. */
function uuidArray(ids: readonly string[]) {
  return sql`${sql.param([...ids])}::uuid[]`;
}

/**
 * Leaves units of these kinds out, spelled as literals so the planner can
 * match the partial name index, which leaves out the same kinds.
 */
function kindsExcluded(kinds: readonly ReviewUnitKind[]) {
  for (const kind of kinds) {
    if (!/^[a-z_]+$/.test(kind)) throw new Error(`Unknown unit kind ${kind}`);
  }
  return sql`${reviewUnitVersions.kind} not in (${sql.raw(
    kinds.map((kind) => `'${kind}'`).join(", "),
  )})`;
}

// ---------------------------------------------------------------------------
// Members and their units
// ---------------------------------------------------------------------------

/** What a snapshot records about each member, as columns of a statement. */
interface MemberColumns {
  snapshotFileId: SQLWrapper;
  snapshotId: SQLWrapper;
  id: SQLWrapper;
  reviewOrder: SQLWrapper;
  depth: SQLWrapper;
  flags: SQLWrapper;
}

/**
 * Lists the members of the matching snapshot files, one row each, as a
 * subquery. The arrays are unnested side by side, so entry i of each array
 * describes the same member.
 */
function memberRows(db: SelectReader, files: SQL | undefined) {
  return db
    .select({
      snapshotFileId: sql<string>`${snapshotFiles.id}`.as("member_file_id"),
      snapshotId: sql<string>`${snapshotFiles.snapshotId}`.as(
        "member_snapshot_id",
      ),
      id: sql<string>`unnest(${snapshotFiles.unitIds})`.as("member_id"),
      reviewOrder: sql<number>`unnest(${snapshotFiles.unitReviewOrders})`.as(
        "member_review_order",
      ),
      depth: sql<number>`unnest(${snapshotFiles.unitDepths})`.as(
        "member_depth",
      ),
      flags: sql<number>`unnest(${snapshotFiles.unitFlags})`.as("member_flags"),
    })
    .from(snapshotFiles)
    .where(files)
    .as("snapshot_member");
}

/**
 * Reads one version's member columns from the file row that lists it, for a
 * statement that starts from versions rather than from a snapshot's files.
 */
function listedMemberColumns(): MemberColumns {
  const position = sql`array_position(${snapshotFiles.unitIds}, ${reviewUnitVersions.id})`;
  return {
    snapshotFileId: snapshotFiles.id,
    snapshotId: snapshotFiles.snapshotId,
    id: reviewUnitVersions.id,
    reviewOrder: sql<number>`${snapshotFiles.unitReviewOrders}[${position}]`,
    depth: sql<number>`${snapshotFiles.unitDepths}[${position}]`,
    flags: sql<number>`${snapshotFiles.unitFlags}[${position}]`,
  };
}

/** Orders uuids as PostgreSQL does, which for their text is code-unit order. */
function compareIds(left: string, right: string) {
  return left < right ? -1 : left > right ? 1 : 0;
}

/** Every review-unit column. */
const UNIT_COLUMNS = {
  id: true,
  snapshotId: true,
  snapshotFileId: true,
  currentBlobId: true,
  previousBlobId: true,
  stableKey: true,
  path: true,
  language: true,
  kind: true,
  name: true,
  signature: true,
  startLine: true,
  endLine: true,
  startByte: true,
  endByte: true,
  previousStartByte: true,
  previousEndByte: true,
  relatedRanges: true,
  contentHash: true,
  semanticHash: true,
  changeType: true,
  depth: true,
  reviewOrder: true,
  complexity: true,
  changedLineCount: true,
  requiresReReview: true,
  createdAt: true,
} as const satisfies Record<ReviewUnitColumn, true>;

/** Every review-unit column, in the order units are shaped. */
const ALL_UNIT_COLUMNS = Object.keys(UNIT_COLUMNS) as ReviewUnitColumn[];

/**
 * Selects review-unit columns from a member and its version: what the
 * snapshot records about the member from its arrays, the rest from the
 * version. A unit's `createdAt` is its snapshot's.
 */
function unitFields(
  member: MemberColumns,
  columns: readonly ReviewUnitColumn[],
) {
  const versionColumns = getTableColumns(reviewUnitVersions);
  const fields: Record<string, SQL | AnyColumn> = {};
  for (const column of columns) {
    switch (column) {
      case "snapshotId":
      case "snapshotFileId":
      case "reviewOrder":
      case "depth":
        fields[column] = sql`${member[column]}`;
        break;
      case "requiresReReview":
        fields[column] = sql<boolean>`(${member.flags} & ${flag(
          UNIT_FLAGS.requiresReReview,
        )}) <> 0`;
        break;
      case "createdAt":
        fields[column] = reviewSnapshots.createdAt;
        break;
      case "id":
        fields[column] = versionColumns.id;
        break;
      default:
        fields[column] = versionColumns[column];
    }
  }
  return fields;
}

/** Narrows and orders the versioned units of some snapshot files. */
export interface VersionedUnitQuery {
  columns?: readonly ReviewUnitColumn[];
  ids?: readonly string[] | SQLWrapper;
  paths?: readonly string[];
  names?: readonly string[];
  include?: "all" | "reviewable" | "fileContexts";
  excludeKinds?: readonly ReviewUnitKind[];
  order?: "review" | "reviewThenId" | "none";
  limit?: number;
}

/** Where versioned units are read from. */
export type VersionedUnitScope =
  | { snapshotIds: readonly string[] }
  | { snapshotFileId: string };

/** Keeps the snapshot files of one scope, optionally only some paths. */
function filesOf(scope: VersionedUnitScope, paths?: readonly string[]) {
  return and(
    "snapshotFileId" in scope
      ? eq(snapshotFiles.id, scope.snapshotFileId)
      : scope.snapshotIds.length === 1 && scope.snapshotIds[0] !== undefined
        ? eq(snapshotFiles.snapshotId, scope.snapshotIds[0])
        : inArray(snapshotFiles.snapshotId, [...scope.snapshotIds]),
    paths
      ? paths.length === 1 && paths[0] !== undefined
        ? eq(snapshotFiles.path, paths[0])
        : inArray(snapshotFiles.path, [...paths])
      : undefined,
  );
}

/** Keeps members that are, or are not, whole-file contexts. */
function includedMembers(
  member: MemberColumns,
  include: VersionedUnitQuery["include"],
) {
  if (include === "reviewable") {
    return sql`(${member.flags} & ${flag(UNIT_FLAGS.fileContext)}) = 0`;
  }
  if (include === "fileContexts") {
    return sql`(${member.flags} & ${flag(UNIT_FLAGS.fileContext)}) <> 0`;
  }
  return undefined;
}

/** Keeps members with these ids, given as a list or as a subquery. */
function namedMembers(
  member: MemberColumns,
  ids: VersionedUnitQuery["ids"],
): SQL | undefined {
  if (ids === undefined) return undefined;
  if (Array.isArray(ids)) {
    return sql`${member.id} = any(${uuidArray(ids as readonly string[])})`;
  }
  return sql`${member.id} in ${ids as SQLWrapper}`;
}

/**
 * Logs members whose version is missing, which publication and version
 * collection are meant to rule out; the reader carries on without them.
 */
function reportMissingVersions(scope: VersionedUnitScope, missing: number) {
  if (missing === 0) return;
  console.warn("Snapshot members name unit versions that do not exist", {
    scope,
    missing,
  });
}

/**
 * Reads the units of a scope from its unit arrays and versions, shaped like
 * stored review units, with their version ids as ids.
 *
 * A lookup by name in one snapshot starts from the versions, through the
 * name index, and keeps those the snapshot's file of their path lists; every
 * other query starts from the snapshot's files.
 */
export async function loadVersionedUnits(
  db: SelectReader,
  scope: VersionedUnitScope,
  query: VersionedUnitQuery,
): Promise<Record<string, unknown>[]> {
  const requested = query.columns ?? ALL_UNIT_COLUMNS;
  const order = query.order ?? "review";
  const [onlySnapshot] = "snapshotIds" in scope ? scope.snapshotIds : [];
  const byName =
    query.names !== undefined &&
    query.paths === undefined &&
    onlySnapshot !== undefined &&
    "snapshotIds" in scope &&
    scope.snapshotIds.length === 1;
  const members = byName
    ? undefined
    : memberRows(db, filesOf(scope, query.paths));
  const member: MemberColumns = members ?? listedMemberColumns();
  const fields = unitFields(member, requested);
  // A whole snapshot's members are sorted here rather than by the statement:
  // sorting the joined rows costs the database more than the join itself.
  const sortHere =
    members !== undefined && order !== "none" && query.limit === undefined;
  // The columns a caller asked for answer whether a member's version exists
  // and where it sorts when they can, so rows need no copying afterwards. A
  // missing version reads a null id, and its member is left out.
  const hidden: Record<string, SQL> = {};
  if (!requested.includes("id")) {
    hidden.id = sql<string | null>`${reviewUnitVersions.id}`;
  }
  if (sortHere && !requested.includes("reviewOrder")) {
    hidden.reviewOrder = sql<number>`${member.reviewOrder}`;
  }
  const hiddenKeys = Object.keys(hidden);
  const select = db.select({ ...fields, ...hidden } as Record<string, SQL>);
  const joined = members
    ? select
        .from(members)
        .leftJoin(reviewUnitVersions, eq(reviewUnitVersions.id, members.id))
    : select
        .from(reviewUnitVersions)
        .innerJoin(
          snapshotFiles,
          and(
            filesOf(scope),
            eq(snapshotFiles.path, reviewUnitVersions.path),
            sql`${reviewUnitVersions.id} = any(${snapshotFiles.unitIds})`,
          ),
        );
  const withSnapshot = requested.includes("createdAt")
    ? joined.innerJoin(
        reviewSnapshots,
        eq(reviewSnapshots.id, sql`${member.snapshotId}`),
      )
    : joined;
  const filtered = withSnapshot.where(
    and(
      byName
        ? eq(
            reviewUnitVersions.pullRequestId,
            sql`(select ${reviewSnapshots.pullRequestId} from ${reviewSnapshots} where ${reviewSnapshots.id} = ${onlySnapshot})`,
          )
        : undefined,
      query.names
        ? inArray(reviewUnitVersions.name, [...query.names])
        : undefined,
      namedMembers(member, query.ids),
      includedMembers(member, query.include),
      query.excludeKinds?.length
        ? kindsExcluded(query.excludeKinds)
        : undefined,
    ),
  );
  const ordered =
    order === "none" || sortHere
      ? filtered
      : filtered.orderBy(
          sql`${member.reviewOrder}`,
          ...(order === "reviewThenId" ? [sql`${member.id}`] : []),
        );
  const rows = (await (query.limit === undefined
    ? ordered
    : ordered.limit(query.limit))) as Array<
    Record<string, unknown> & { id: string | null; reviewOrder?: number }
  >;
  const units = rows.filter(({ id }) => id !== null);
  reportMissingVersions(scope, rows.length - units.length);
  if (sortHere) {
    units.sort(
      order === "reviewThenId"
        ? (left, right) =>
            (left.reviewOrder ?? 0) - (right.reviewOrder ?? 0) ||
            compareIds(left.id ?? "", right.id ?? "")
        : (left, right) => (left.reviewOrder ?? 0) - (right.reviewOrder ?? 0),
    );
  }
  if (hiddenKeys.length === 0) return units;
  return units.map((row) => {
    const unit: Record<string, unknown> = {};
    for (const column of requested) unit[column] = row[column];
    return unit;
  });
}

/** What a snapshot records about one member, with the member's stable key. */
export interface VersionedMember {
  id: string;
  stableKey: string;
  path: string;
  snapshotFileId: string;
  reviewOrder: number;
  depth: number;
  requiresReReview: boolean;
  fileContext: boolean;
}

/** Lists a snapshot's members from its unit arrays and versions. */
export async function loadVersionedMembers(
  db: SelectReader,
  snapshotId: string,
  options: {
    paths?: readonly string[];
    includeFileContexts?: boolean;
    order?: "review" | "none";
  },
): Promise<VersionedMember[]> {
  const member = memberRows(
    db,
    filesOf({ snapshotIds: [snapshotId] }, options.paths),
  );
  const filtered = db
    .select({
      id: member.id,
      stableKey: reviewUnitVersions.stableKey,
      path: reviewUnitVersions.path,
      snapshotFileId: member.snapshotFileId,
      reviewOrder: member.reviewOrder,
      depth: member.depth,
      flags: member.flags,
    })
    .from(member)
    .innerJoin(reviewUnitVersions, eq(reviewUnitVersions.id, member.id))
    .where(
      options.includeFileContexts === false
        ? includedMembers(member, "reviewable")
        : undefined,
    );
  // Sorted here for the reason loadVersionedUnits sorts a snapshot's units.
  const rows = await filtered;
  if (options.order !== "none") {
    rows.sort((left, right) => left.reviewOrder - right.reviewOrder);
  }
  return rows.map(({ flags, ...row }) => ({
    ...row,
    requiresReReview: (flags & UNIT_FLAGS.requiresReReview) !== 0,
    fileContext: (flags & UNIT_FLAGS.fileContext) !== 0,
  }));
}

// ---------------------------------------------------------------------------
// Ids clients name units by
// ---------------------------------------------------------------------------

/** A unit a client named, as a version of one snapshot. */
export interface ResolvedVersion {
  /** The id the client sent. */
  requestedId: string;
  versionId: string;
  /** The newest published snapshot that lists the version. */
  snapshotId: string;
}

/**
 * Resolves ids a client names units by to versions and the newest published
 * snapshot that lists each. An id that names no listed version is absent.
 */
export async function resolveVersions(
  db: ExecuteReader,
  ids: readonly string[],
): Promise<ResolvedVersion[]> {
  if (ids.length === 0) return [];
  const { rows } = await db.execute<{
    requested_id: string;
    version_id: string;
    snapshot_id: string;
  }>(sql`
    select distinct on (version.id)
      version.id as requested_id, version.id as version_id,
      snapshot.id as snapshot_id
    from ${versionTable} version
    join ${snapshotTable} snapshot
      on snapshot."pullRequestId" = version."pullRequestId"
      and snapshot.version > 0
    join ${fileTable} file
      on file."snapshotId" = snapshot.id
      and file.path = version.path
      and version.id = any(file."unitIds")
    where version.id = any(${uuidArray([...new Set(ids)])})
    order by version.id, snapshot.version desc`);
  return rows.map((row) => ({
    requestedId: row.requested_id,
    versionId: row.version_id,
    snapshotId: row.snapshot_id,
  }));
}

/**
 * The columns of a unit, as columns and expressions a statement selects or
 * filters by, each typed by the value it reads.
 */
export type ReviewUnitFields = {
  readonly [Column in ReviewUnitColumn]: SQL<ReviewUnitRow[Column]>;
};

/**
 * The columns of a version as one snapshot holds it, for a statement over a
 * client-named unit that joins `review_unit_version`, `review_snapshot` and
 * the `snapshot_file` that lists the version.
 */
export function namedVersionColumns(): ReviewUnitFields {
  const member = listedMemberColumns();
  return Object.fromEntries(
    ALL_UNIT_COLUMNS.map((column) => [
      column,
      column === "snapshotId"
        ? reviewSnapshots.id
        : unitFields(member, [column])[column],
    ]),
  ) as unknown as ReviewUnitFields;
}

/** Keeps the pairs of version and snapshot that named units resolved to. */
export function resolvedPairs(resolved: readonly ResolvedVersion[]) {
  return sql`(${reviewUnitVersions.id}, ${reviewSnapshots.id}) in (
    select * from unnest(
      ${uuidArray(resolved.map(({ versionId }) => versionId))},
      ${uuidArray(resolved.map(({ snapshotId }) => snapshotId))}
    )
  )`;
}

// ---------------------------------------------------------------------------
// Concept membership
// ---------------------------------------------------------------------------

/**
 * Lists each concept's member versions in member order. A concept stored
 * without its version array lists none, and is reported.
 */
export async function loadVersionedConceptMembers(
  db: ExecuteReader,
  conceptIds: readonly string[],
): Promise<Map<string, string[]>> {
  const membersByConcept = new Map<string, string[]>();
  if (conceptIds.length === 0) return membersByConcept;
  const { rows } = await db.execute<{
    concept_id: string;
    member_ids: string[] | null;
  }>(sql`
    select concept.id as concept_id, concept."memberUnitIds" as member_ids
    from ${conceptTable} concept
    where concept.id = any(${uuidArray(conceptIds)})`);
  let unlisted = 0;
  for (const row of rows) {
    if (row.member_ids) membersByConcept.set(row.concept_id, row.member_ids);
    else unlisted += 1;
  }
  if (unlisted > 0) {
    console.warn("Concepts have no member versions", { concepts: unlisted });
  }
  return membersByConcept;
}

/** One member of a concept, as the version review state is written on. */
export interface ConceptMemberRow {
  /** The member's version. */
  id: string;
  complexity: number;
  semanticHash: string;
  contentHash: string;
  stableKey: string;
  memberOrder: number;
}

/**
 * Reads one concept's members from its version array, in member order.
 *
 * A listed version that is missing is left out of `members` and counted in
 * `missing`, and so is the whole concept when it was stored without its
 * version array.
 */
export async function loadVersionedConceptMemberRows(
  db: ExecuteReader,
  conceptId: string,
): Promise<{ members: ConceptMemberRow[]; missing: number }> {
  const { rows } = await db.execute<{
    listed: boolean;
    member_id: string | null;
    id: string | null;
    complexity: number | null;
    semantic_hash: string | null;
    content_hash: string | null;
    stable_key: string | null;
    member_order: number | null;
  }>(sql`
    select
      concept."memberUnitIds" is not null as listed,
      member.id as member_id,
      version.id,
      version.complexity,
      version."semanticHash" as semantic_hash,
      version."contentHash" as content_hash,
      version."stableKey" as stable_key,
      (member.ordinality - 1)::int as member_order
    from ${conceptTable} concept
    left join lateral unnest(concept."memberUnitIds")
      with ordinality as member(id, ordinality) on true
    left join ${versionTable} version on version.id = member.id
    where concept.id = ${conceptId}::uuid
    order by member.ordinality`);
  if (rows.length === 0) return { members: [], missing: 0 };
  if (!rows[0]?.listed) return { members: [], missing: 1 };
  const members: ConceptMemberRow[] = [];
  let missing = 0;
  for (const row of rows) {
    if (row.member_id === null) continue;
    if (
      row.id === null ||
      row.complexity === null ||
      row.semantic_hash === null ||
      row.content_hash === null ||
      row.stable_key === null ||
      row.member_order === null
    ) {
      missing += 1;
      continue;
    }
    members.push({
      id: row.id,
      complexity: row.complexity,
      semanticHash: row.semantic_hash,
      contentHash: row.content_hash,
      stableKey: row.stable_key,
      memberOrder: row.member_order,
    });
  }
  return { members, missing };
}

/** Selects the member versions of one layout's concepts, as a subquery. */
export function versionedLayoutMemberIds(layoutId: string) {
  return sql`(select unnest(${reviewConcepts.memberUnitIds}) from ${reviewConcepts} where ${eq(reviewConcepts.layoutId, layoutId)})`;
}

// ---------------------------------------------------------------------------
// Review state
// ---------------------------------------------------------------------------

/** The snapshot a reviewer's state is read on. */
export interface VersionedSnapshot {
  id: string;
  pullRequestId: string;
  version: number;
}

/** The snapshot's own publication time, read where it is compared. */
function snapshotCreatedAt(snapshotId: string) {
  return sql`(select ${reviewSnapshots.createdAt} from ${reviewSnapshots} where ${reviewSnapshots.id} = ${snapshotId})`;
}

/**
 * Reads, for every member of the snapshot the reviewer holds an active
 * sign-off on, when they first signed its code and whether that predates the
 * snapshot. The reviewer's sign-offs are grouped by the code they name first,
 * so copies of one review on several snapshots are read once, and each is
 * matched only to the versions the snapshot's file at that path lists: a long
 * pull request has many versions of the same code, with its lines shifted.
 */
export function signedVersions(
  db: SelectReader,
  userId: string,
  snapshot: Pick<VersionedSnapshot, "id" | "pullRequestId">,
  stableKeys?: readonly string[],
) {
  const keyed = db
    .select({
      stableKey: signOffs.stableKey,
      semanticHash: signOffs.semanticHash,
      signedOffAt: sql<Date>`min(${signOffs.signedOffAt})`
        .mapWith(signOffs.signedOffAt)
        .as("signed_off_at"),
      carried:
        sql<boolean>`bool_or(${signOffs.signedOffAt} < ${snapshotCreatedAt(
          snapshot.id,
        )})`.as("carried"),
    })
    .from(signOffs)
    .where(
      and(
        eq(signOffs.pullRequestId, snapshot.pullRequestId),
        eq(signOffs.userId, userId),
        stableKeys ? inArray(signOffs.stableKey, [...stableKeys]) : undefined,
        isNull(signOffs.invalidatedAt),
      ),
    )
    .groupBy(signOffs.stableKey, signOffs.semanticHash)
    .as("signed_key");
  return db
    .select({
      id: reviewUnitVersions.id,
      signedOffAt: keyed.signedOffAt,
      carried: keyed.carried,
    })
    .from(keyed)
    .innerJoin(
      reviewUnitVersions,
      and(
        eq(reviewUnitVersions.pullRequestId, snapshot.pullRequestId),
        eq(reviewUnitVersions.stableKey, sql`${keyed.stableKey}`),
        eq(reviewUnitVersions.semanticHash, keyed.semanticHash),
      ),
    )
    .innerJoin(
      snapshotFiles,
      and(
        eq(snapshotFiles.snapshotId, snapshot.id),
        eq(snapshotFiles.path, reviewUnitVersions.path),
        sql`${reviewUnitVersions.id} = any(${snapshotFiles.unitIds})`,
      ),
    );
}

/**
 * Reads, for every version of the pull request the reviewer is waiting on,
 * when they started waiting, with the conversations the wait watches.
 */
export function waitedVersions(
  db: SelectReader,
  userId: string,
  pullRequestId: string,
  stableKeys?: readonly string[],
) {
  return db
    .select({
      id: reviewUnitVersions.id,
      waitingSince: reviewWaits.waitingSince,
      providerThreadIds: reviewWaits.providerThreadIds,
      observedCommentIds: reviewWaits.observedCommentIds,
    })
    .from(reviewWaits)
    .innerJoin(
      reviewUnitVersions,
      and(
        eq(reviewUnitVersions.pullRequestId, pullRequestId),
        eq(reviewUnitVersions.stableKey, sql`${reviewWaits.stableKey}`),
        eq(reviewUnitVersions.contentHash, sql`${reviewWaits.contentHash}`),
      ),
    )
    .where(
      and(
        eq(reviewWaits.pullRequestId, pullRequestId),
        eq(reviewWaits.userId, userId),
        stableKeys
          ? inArray(reviewWaits.stableKey, [...stableKeys])
          : undefined,
      ),
    )
    .orderBy(desc(reviewWaits.waitingSince));
}

/**
 * The exception: an active sign-off of the reviewer on the member's stable
 * key that names different code, as a condition on a statement that reads
 * the member's version.
 */
function signedDifferently(userId: string, pullRequestId: string) {
  return sql`exists (
    select 1 from ${signOffTable} prior
    where prior."pullRequestId" = ${pullRequestId}
      and prior."userId" = ${userId}
      and prior."stableKey" = ${reviewUnitVersions.stableKey}
      and prior."semanticHash" <> ${reviewUnitVersions.semanticHash}
      and prior."invalidatedAt" is null
  )`;
}

/**
 * Lists the stable keys of a snapshot's reviewable members that are new in
 * it, and of those a revision changed after the reviewer signed off different
 * code under the same stable key. Both are few: most members existed before
 * and did not change. A first snapshot has nothing earlier, so it lists
 * neither.
 */
export async function newAndChangedMembers(
  db: ExecuteReader,
  userId: string,
  snapshot: VersionedSnapshot,
) {
  const added = new Set<string>();
  const changed = new Set<string>();
  if (snapshot.version <= 1) return { added, changed };
  const { rows } = await db.execute<{
    stable_key: string;
    added: boolean;
    changed: boolean;
  }>(sql`
    select version."stableKey" as stable_key,
      (member.flags & ${flag(UNIT_FLAGS.existedBefore)}) = 0 as added,
      (member.flags & ${flag(UNIT_FLAGS.requiresReReview)}) <> 0 and exists (
        select 1 from ${signOffTable} prior
        where prior."pullRequestId" = ${snapshot.pullRequestId}
          and prior."userId" = ${userId}
          and prior."stableKey" = version."stableKey"
          and prior."semanticHash" <> version."semanticHash"
          and prior."invalidatedAt" is null
      ) as changed
    from ${fileTable} file
    cross join lateral unnest(file."unitIds", file."unitFlags") as member(id, flags)
    join ${versionTable} version on version.id = member.id
    where file."snapshotId" = ${snapshot.id}
      and (member.flags & ${flag(UNIT_FLAGS.fileContext)}) = 0
      and (member.flags & ${flag(
        UNIT_FLAGS.existedBefore | UNIT_FLAGS.requiresReReview,
      )}) <> ${flag(UNIT_FLAGS.existedBefore)}`);
  for (const row of rows) {
    if (row.added) added.add(row.stable_key);
    if (row.changed) changed.add(row.stable_key);
  }
  return { added, changed };
}

/**
 * Reports whether the reviewer signed off code the snapshot holds since it
 * was published, which locks its concept grouping for them. Only code the
 * snapshot's files list counts, as {@link signedVersions} reads it, so a
 * sign-off on an earlier revision's code another tab still shows does not.
 */
export async function signedOffSincePublication(
  db: SelectReader,
  userId: string,
  snapshot: { id: string; pullRequestId: string },
) {
  const signed = await db
    .select({ id: signOffs.id })
    .from(signOffs)
    .innerJoin(
      reviewUnitVersions,
      and(
        eq(reviewUnitVersions.pullRequestId, snapshot.pullRequestId),
        eq(reviewUnitVersions.stableKey, sql`${signOffs.stableKey}`),
        eq(reviewUnitVersions.semanticHash, signOffs.semanticHash),
      ),
    )
    .innerJoin(
      snapshotFiles,
      and(
        eq(snapshotFiles.snapshotId, snapshot.id),
        eq(snapshotFiles.path, reviewUnitVersions.path),
        sql`${reviewUnitVersions.id} = any(${snapshotFiles.unitIds})`,
      ),
    )
    .where(
      and(
        eq(signOffs.userId, userId),
        sql`${signOffs.signedOffAt} >= ${snapshotCreatedAt(snapshot.id)}`,
        eq(signOffs.pullRequestId, snapshot.pullRequestId),
        isNull(signOffs.invalidatedAt),
      ),
    )
    .limit(1);
  return signed.length > 0;
}

/** Bits of one unit's review-state facts, as the reader index packs them. */
export interface FactFlagBits {
  signed: number;
  signedBeforeSnapshot: number;
  waiting: number;
  existedBefore: number;
  requiresReReview: number;
  changedSinceSignOff: number;
}

/**
 * Lists a snapshot's files with one character of the reviewer's review-state
 * facts per reviewable member, in review order, in one statement.
 *
 * The reviewer's sign-offs and waits are matched to versions once, and the
 * members are joined to those few versions by hash, so the work grows with
 * the snapshot's files and the reviewer's own review state rather than with a
 * probe per unit. Only members a revision changed are asked whether a sign-off
 * names different code.
 */
export async function versionedFileReviewFacts(
  db: ExecuteReader,
  userId: string,
  snapshot: VersionedSnapshot,
  bits: FactFlagBits,
  base: number,
) {
  const created = snapshotCreatedAt(snapshot.id);
  const { rows } = await db.execute<{
    id: string;
    path: string;
    previousPath: string | null;
    changeType: (typeof snapshotFiles.$inferSelect)["changeType"];
    additions: number;
    deletions: number;
    isBinary: boolean;
    skipReason: string | null;
    unitFlags: string | null;
  }>(sql`
    with signed_key as (
      select sign_off."stableKey", sign_off."semanticHash",
        bool_or(sign_off."signedOffAt" < ${created}) as carried
      from ${signOffTable} sign_off
      where sign_off."pullRequestId" = ${snapshot.pullRequestId}
        and sign_off."userId" = ${userId}
        and sign_off."invalidatedAt" is null
      group by sign_off."stableKey", sign_off."semanticHash"
    ),
    signed as materialized (
      select version.id, bool_or(signed_key.carried) as carried
      from signed_key
      join ${versionTable} version
        on version."pullRequestId" = ${snapshot.pullRequestId}
        and version."stableKey" = signed_key."stableKey"
        and version."semanticHash" = signed_key."semanticHash"
      group by version.id
    ),
    waiting as materialized (
      select distinct version.id
      from ${waitTable} wait
      join ${versionTable} version
        on version."pullRequestId" = ${snapshot.pullRequestId}
        and version."stableKey" = wait."stableKey"
        and version."contentHash" = wait."contentHash"
      where wait."pullRequestId" = ${snapshot.pullRequestId}
        and wait."userId" = ${userId}
    ),
    member as (
      select file.path, member.id, member.review_order, member.flags
      from ${fileTable} file
      cross join lateral unnest(
        file."unitIds", file."unitReviewOrders", file."unitFlags"
      ) as member(id, review_order, flags)
      where file."snapshotId" = ${snapshot.id}
        and (member.flags & ${flag(UNIT_FLAGS.fileContext)}) = 0
    ),
    fact as (
      select member.path, member.id, member.review_order,
        case when signed.id is null then 0
          else ${flag(bits.signed)}
            + case when signed.carried then ${flag(bits.signedBeforeSnapshot)} else 0 end
        end
        + case when waiting.id is null then 0 else ${flag(bits.waiting)} end
        + case when (member.flags & ${flag(UNIT_FLAGS.existedBefore)}) <> 0
            then ${flag(bits.existedBefore)} else 0 end
        + case when (member.flags & ${flag(UNIT_FLAGS.requiresReReview)}) <> 0
            then ${flag(bits.requiresReReview)}
              + case when exists (
                  select 1
                  from ${versionTable} version
                  join ${signOffTable} prior
                    on prior."pullRequestId" = ${snapshot.pullRequestId}
                    and prior."userId" = ${userId}
                    and prior."stableKey" = version."stableKey"
                    and prior."semanticHash" <> version."semanticHash"
                    and prior."invalidatedAt" is null
                  where version.id = member.id
                ) then ${flag(bits.changedSinceSignOff)} else 0 end
            else 0 end as bits
      from member
      left join signed on signed.id = member.id
      left join waiting on waiting.id = member.id
    ),
    file_fact as (
      select path,
        string_agg(chr(${flag(base)} + bits), '' order by review_order, id) as flags
      from fact
      group by path
    )
    select file.id, file.path, file."previousPath" as "previousPath",
      file."changeType" as "changeType", file.additions, file.deletions,
      file."isBinary" as "isBinary", file."skipReason" as "skipReason",
      file_fact.flags as "unitFlags"
    from ${fileTable} file
    left join file_fact on file_fact.path = file.path
    where file."snapshotId" = ${snapshot.id}`);
  return rows;
}

/**
 * The review-state facts of each member of one file, as columns of a
 * statement that reads the file's members joined to their versions. Each
 * answers from the key indexes for the member's own stable key, so a file
 * costs a few probes per member.
 */
function memberFactColumns(
  userId: string,
  snapshot: VersionedSnapshot,
  flags: SQLWrapper,
) {
  const created = snapshotCreatedAt(snapshot.id);
  return {
    signOffCarried: sql<boolean | null>`(
      select bool_or(sign_off."signedOffAt" < ${created})
      from ${signOffTable} sign_off
      where sign_off."pullRequestId" = ${snapshot.pullRequestId}
        and sign_off."userId" = ${userId}
        and sign_off."stableKey" = ${reviewUnitVersions.stableKey}
        and sign_off."semanticHash" = ${reviewUnitVersions.semanticHash}
        and sign_off."invalidatedAt" is null
    )`,
    waiting: sql<boolean>`exists (
      select 1 from ${waitTable} wait
      where wait."pullRequestId" = ${snapshot.pullRequestId}
        and wait."userId" = ${userId}
        and wait."stableKey" = ${reviewUnitVersions.stableKey}
        and wait."contentHash" = ${reviewUnitVersions.contentHash}
    )`,
    existedBefore: sql<boolean>`(${flags} & ${flag(UNIT_FLAGS.existedBefore)}) <> 0`,
    requiresReReview: sql<boolean>`(${flags} & ${flag(UNIT_FLAGS.requiresReReview)}) <> 0`,
    changedSinceSignOff: sql<boolean>`(${flags} & ${flag(
      UNIT_FLAGS.requiresReReview,
    )}) <> 0 and ${signedDifferently(userId, snapshot.pullRequestId)}`,
  };
}

/**
 * Reads the members of one file with their versions' chosen columns and one
 * reviewer's facts on each, in review order.
 */
export async function versionedFileUnitsWithFacts(
  db: SelectReader,
  userId: string,
  snapshot: VersionedSnapshot,
  path: string,
  columns: readonly ReviewUnitColumn[],
) {
  const member = memberRows(
    db,
    filesOf({ snapshotIds: [snapshot.id] }, [path]),
  );
  const facts = memberFactColumns(userId, snapshot, member.flags);
  const joined = db
    .select({
      unit: unitFields(member, columns) as Record<string, SQL>,
      flags: member.flags,
      ...facts,
    })
    .from(member)
    .innerJoin(reviewUnitVersions, eq(reviewUnitVersions.id, member.id));
  const rows = await (columns.includes("createdAt")
    ? joined.innerJoin(
        reviewSnapshots,
        eq(reviewSnapshots.id, member.snapshotId),
      )
    : joined
  ).orderBy(member.reviewOrder, member.id);
  return rows.map((row) => ({
    unit: row.unit as Record<string, unknown>,
    fileContext: ((row.flags as number) & UNIT_FLAGS.fileContext) !== 0,
    facts: {
      signOffCarried: row.signOffCarried as boolean | null,
      waiting: row.waiting as boolean,
      existedBefore: row.existedBefore as boolean,
      requiresReReview: row.requiresReReview as boolean,
      changedSinceSignOff: row.changedSinceSignOff as boolean,
    },
  }));
}

/** One snapshot's reviewable members and a reviewer's progress through them. */
export interface VersionedReviewCounts {
  snapshotId: string;
  total: number;
  signed: number;
  carried: number;
  changed: number;
  reviewableFiles: number;
}

/**
 * Counts each snapshot's reviewable members and one reviewer's progress
 * through them, or everybody's together when no reviewer is named.
 *
 * The totals are the counts publication stored on the snapshot, or are
 * counted from the flags when it stored none. What the reviewer signed is
 * found from the sign-offs on the pull request, each matched to the
 * versions that name its code and kept when the snapshot lists one, so the
 * work grows with their sign-offs rather than with the snapshot's members.
 * Snapshots without reviewable members are absent.
 */
export async function versionedReviewCounts(
  db: ExecuteReader,
  userId: string | null,
  snapshotIds: readonly string[],
): Promise<VersionedReviewCounts[]> {
  if (snapshotIds.length === 0) return [];
  const { rows } = await db.execute<{
    snapshot_id: string;
    total: number | null;
    changed: number | null;
    reviewable_files: number | null;
    signed: number;
    carried: number;
  }>(sql`
    select snapshot.id as snapshot_id,
      snapshot."reviewableUnitCount" as total,
      snapshot."changedUnitCount" as changed,
      snapshot."reviewableFileCount" as reviewable_files,
      coalesce(progress.signed, 0)::int as signed,
      coalesce(progress.carried, 0)::int as carried
    from ${snapshotTable} snapshot
    left join lateral (
      select count(distinct version.id) as signed,
        count(distinct version.id) filter (where signed_key.carried) as carried
      from (
        select sign_off."stableKey", sign_off."semanticHash",
          bool_or(sign_off."signedOffAt" < snapshot."createdAt") as carried
        from ${signOffTable} sign_off
        where sign_off."pullRequestId" = snapshot."pullRequestId"
          ${userId === null ? sql`` : sql`and sign_off."userId" = ${userId}`}
          and sign_off."invalidatedAt" is null
        group by sign_off."stableKey", sign_off."semanticHash"
      ) signed_key
      join ${versionTable} version
        on version."pullRequestId" = snapshot."pullRequestId"
        and version."stableKey" = signed_key."stableKey"
        and version."semanticHash" = signed_key."semanticHash"
        and version.kind <> 'file'
      join ${fileTable} file
        on file."snapshotId" = snapshot.id
        and file.path = version.path
        and version.id = any(file."unitIds")
    ) progress on true
    where snapshot.id = any(${uuidArray(snapshotIds)})`);
  const uncounted = rows
    .filter(
      (row) =>
        row.total === null ||
        row.changed === null ||
        row.reviewable_files === null,
    )
    .map((row) => row.snapshot_id);
  const counted = new Map<
    string,
    { total: number; changed: number; reviewableFiles: number }
  >();
  if (uncounted.length > 0) {
    const { rows: totals } = await db.execute<{
      snapshot_id: string;
      total: number;
      changed: number;
      reviewable_files: number;
    }>(sql`
      select file."snapshotId" as snapshot_id,
        count(*)::int as total,
        count(*) filter (
          where (member.flags & ${flag(UNIT_FLAGS.requiresReReview)}) <> 0
        )::int as changed,
        count(distinct file.id)::int as reviewable_files
      from ${fileTable} file
      cross join lateral unnest(file."unitFlags") as member(flags)
      where file."snapshotId" = any(${uuidArray(uncounted)})
        and (member.flags & ${flag(UNIT_FLAGS.fileContext)}) = 0
      group by file."snapshotId"`);
    for (const row of totals) {
      counted.set(row.snapshot_id, {
        total: row.total,
        changed: row.changed,
        reviewableFiles: row.reviewable_files,
      });
    }
  }
  return rows.flatMap((row) => {
    const totals =
      row.total !== null &&
      row.changed !== null &&
      row.reviewable_files !== null
        ? {
            total: row.total,
            changed: row.changed,
            reviewableFiles: row.reviewable_files,
          }
        : counted.get(row.snapshot_id);
    if (!totals || totals.total === 0) return [];
    return [
      {
        snapshotId: row.snapshot_id,
        ...totals,
        signed: row.signed,
        carried: row.carried,
      },
    ];
  });
}

// ---------------------------------------------------------------------------
// Units a write of review state names
// ---------------------------------------------------------------------------

/** A unit a client named, as the version a write of review state keys. */
export interface WritableVersion {
  /** The id the client sent. */
  requestedId: string;
  /** The version id. */
  id: string;
  /**
   * The snapshot the write is made on: the one the request came from when it
   * is published and lists the version, else the newest published one that
   * lists it, else the retired one a write then refuses.
   */
  snapshotId: string;
  /** Whether that snapshot is the revision the pull request is at. */
  current: boolean;
  /** Whether the reviewer's workspaces reach the pull request. */
  authorized: boolean;
  pullRequestId: string;
  repositoryId: string;
  number: number;
  externalId: string;
  path: string;
  stableKey: string;
  semanticHash: string;
  contentHash: string;
  complexity: number;
}

/**
 * Resolves ids a client sends to write review state to versions, in one
 * statement. An id that names no listed version is absent.
 *
 * Each version is placed in the snapshot the request came from, the one
 * `requestedIn` names for it, such as the snapshot of the reviewer's session
 * or of the file signed off.
 */
export async function writableVersions(
  db: ExecuteReader,
  userId: string,
  ids: readonly string[],
  requestedIn: ReadonlyMap<string, string> = new Map(),
): Promise<WritableVersion[]> {
  if (ids.length === 0) return [];
  const distinctIds = [...new Set(ids)];
  const { rows } = await db.execute<{
    requested_id: string;
    id: string;
    snapshot_id: string;
    current: boolean;
    authorized: boolean;
    pull_request_id: string;
    repository_id: string;
    number: number;
    external_id: string;
    path: string;
    stable_key: string;
    semantic_hash: string;
    content_hash: string;
    complexity: number;
  }>(sql`
    with requested as (
      select id, snapshot_id
      from unnest(
        ${uuidArray(distinctIds)},
        ${sql.param(distinctIds.map((id) => requestedIn.get(id) ?? null))}::uuid[]
      ) as requested(id, snapshot_id)
    ),
    named as (
      select requested.id as requested_id, version.id as version_id,
        requested.snapshot_id as requested_snapshot_id
      from requested
      join ${versionTable} version on version.id = requested.id
    )
    select distinct on (named.requested_id)
      named.requested_id,
      version.id,
      snapshot.id as snapshot_id,
      snapshot."headSha" = pull_request."headSha"
        and snapshot."baseSha" = pull_request."baseSha" as current,
      exists (
        select 1 from ${memberTable} member
        where member."workspaceId" = repository."workspaceId"
          and member."userId" = ${userId}
      ) as authorized,
      pull_request.id as pull_request_id,
      pull_request."repositoryId" as repository_id,
      pull_request.number,
      pull_request."externalId" as external_id,
      version.path,
      version."stableKey" as stable_key,
      version."semanticHash" as semantic_hash,
      version."contentHash" as content_hash,
      version.complexity
    from named
    join ${versionTable} version on version.id = named.version_id
    join ${snapshotTable} snapshot
      on snapshot."pullRequestId" = version."pullRequestId"
    join ${fileTable} file
      on file."snapshotId" = snapshot.id
      and file.path = version.path
      and version.id = any(file."unitIds")
    join ${pullRequestTable} pull_request
      on pull_request.id = version."pullRequestId"
    join ${repositoryTable} repository
      on repository.id = pull_request."repositoryId"
    order by named.requested_id,
      (snapshot.version > 0) desc,
      snapshot.id is not distinct from named.requested_snapshot_id desc,
      abs(snapshot.version) desc`);
  return rows.map((row) => ({
    requestedId: row.requested_id,
    id: row.id,
    snapshotId: row.snapshot_id,
    current: row.current,
    authorized: row.authorized,
    pullRequestId: row.pull_request_id,
    repositoryId: row.repository_id,
    number: row.number,
    externalId: row.external_id,
    path: row.path,
    stableKey: row.stable_key,
    semanticHash: row.semantic_hash,
    contentHash: row.content_hash,
    complexity: row.complexity,
  }));
}

/** The member with one stable key in its pull request's newest snapshot. */
export interface LatestVersion {
  id: string;
  pullRequestId: string;
  stableKey: string;
  semanticHash: string;
  contentHash: string;
  complexity: number;
  requiresReReview: boolean;
  snapshotId: string;
}

/**
 * Finds, per pull request, the members of its newest snapshot with the given
 * stable keys, reading only the files those keys belong to.
 *
 * The newest snapshot is chosen before keys are matched, so a key it no
 * longer has finds nothing.
 */
export async function latestVersionsByStableKey(
  db: ExecuteReader,
  keys: ReadonlyArray<{
    pullRequestId: string;
    stableKey: string;
    path: string;
  }>,
): Promise<LatestVersion[]> {
  if (keys.length === 0) return [];
  const { rows } = await db.execute<{
    id: string;
    pull_request_id: string;
    stable_key: string;
    semantic_hash: string;
    content_hash: string;
    complexity: number;
    requires_re_review: boolean;
    snapshot_id: string;
  }>(sql`
    with requested as (
      select distinct * from unnest(
        ${uuidArray(keys.map(({ pullRequestId }) => pullRequestId))},
        ${sql.param(keys.map(({ stableKey }) => stableKey))}::text[],
        ${sql.param(keys.map(({ path }) => path))}::text[]
      ) as requested(pull_request_id, stable_key, path)
    ),
    latest as (
      select distinct on (snapshot."pullRequestId")
        snapshot.id, snapshot."pullRequestId"
      from ${snapshotTable} snapshot
      where snapshot."pullRequestId" in (
        select pull_request_id from requested
      )
      order by snapshot."pullRequestId", snapshot.version desc
    )
    select version.id,
      version."pullRequestId" as pull_request_id,
      version."stableKey" as stable_key,
      version."semanticHash" as semantic_hash,
      version."contentHash" as content_hash,
      version.complexity,
      (file."unitFlags"[array_position(file."unitIds", version.id)]
        & ${flag(UNIT_FLAGS.requiresReReview)}) <> 0 as requires_re_review,
      latest.id as snapshot_id
    from requested
    join latest
      on latest."pullRequestId" = requested.pull_request_id
    join ${fileTable} file
      on file."snapshotId" = latest.id and file.path = requested.path
    join ${versionTable} version
      on version.id = any(file."unitIds")
      and version."stableKey" = requested.stable_key`);
  return rows.map((row) => ({
    id: row.id,
    pullRequestId: row.pull_request_id,
    stableKey: row.stable_key,
    semanticHash: row.semantic_hash,
    contentHash: row.content_hash,
    complexity: row.complexity,
    requiresReReview: row.requires_re_review,
    snapshotId: row.snapshot_id,
  }));
}
