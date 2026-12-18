import { randomBytes } from "node:crypto";
import { and, desc, eq, inArray, lt, sql } from "drizzle-orm";
import {
  reviewSnapshots,
  reviewUnitVersions,
  reviewWaits,
  signOffs,
  snapshotFiles,
} from "@/drizzle/schema";
import { db } from "~/server/db";
import { UNIT_FLAGS } from "~/server/sync/persist-snapshot-analysis";

type Database = typeof db;
type Transaction = Parameters<Parameters<Database["transaction"]>[0]>[0];
type Writer = Database | Transaction;

type VersionColumns = Omit<
  typeof reviewUnitVersions.$inferInsert,
  "pullRequestId" | "payloadDigest" | "analysisVersion"
>;

/**
 * A unit a fixture lists in a snapshot: the payload of its version, with the
 * defaults a fixture leaves out, and what the snapshot records about it.
 */
export type FixtureUnit = Omit<
  VersionColumns,
  "startByte" | "endByte" | "complexity" | "changedLineCount" | "changeType"
> &
  Partial<
    Pick<
      VersionColumns,
      "startByte" | "endByte" | "complexity" | "changedLineCount" | "changeType"
    >
  > & {
    snapshotId: string;
    reviewOrder: number;
    depth?: number;
    requiresReReview?: boolean;
    /**
     * Whether an earlier revision held the stable key; by default, whether
     * the pull request's newest published snapshot before this one lists it.
     */
    existedBefore?: boolean;
  };

/**
 * Lists units in snapshots as publication does: each unit's payload is a
 * `review_unit_version` of the snapshot's pull request, and the file it sits
 * in lists it, in review order, with its depth and flags.
 *
 * A unit whose `id` names an existing version lists that version again. A
 * file the snapshot does not hold yet is created with the unit's language and
 * change type. Returns the units as listed, in the order given.
 */
export async function insertUnits(
  units: readonly FixtureUnit[],
  writer: Writer = db,
) {
  const snapshotIds = [...new Set(units.map(({ snapshotId }) => snapshotId))];
  if (snapshotIds.length === 0) return [];
  const snapshots = new Map(
    (
      await writer
        .select({
          id: reviewSnapshots.id,
          pullRequestId: reviewSnapshots.pullRequestId,
          version: reviewSnapshots.version,
          analysisVersion: reviewSnapshots.analysisVersion,
        })
        .from(reviewSnapshots)
        .where(inArray(reviewSnapshots.id, snapshotIds))
    ).map((snapshot) => [snapshot.id, snapshot]),
  );
  const listed = new Map<
    FixtureUnit,
    typeof reviewUnitVersions.$inferSelect & {
      snapshotId: string;
      reviewOrder: number;
      depth: number;
      requiresReReview: boolean;
    }
  >();
  for (const snapshotId of snapshotIds) {
    const snapshot = snapshots.get(snapshotId);
    if (!snapshot) throw new Error(`No snapshot ${snapshotId}`);
    const own = units.filter((unit) => unit.snapshotId === snapshotId);
    const earlierKeys = await earlierStableKeys(writer, snapshot);
    const values = own.map(
      ({
        snapshotId: _snapshotId,
        reviewOrder: _reviewOrder,
        depth: _depth,
        requiresReReview: _requiresReReview,
        existedBefore: _existedBefore,
        ...payload
      }) => ({
        startByte: 0,
        endByte: 0,
        complexity: 1,
        changedLineCount: 1,
        changeType: "modified" as const,
        ...payload,
        pullRequestId: snapshot.pullRequestId,
        payloadDigest: randomBytes(32),
        analysisVersion: snapshot.analysisVersion,
      }),
    );
    await writer
      .insert(reviewUnitVersions)
      .values(values)
      .onConflictDoNothing({ target: reviewUnitVersions.id });
    const named = values.flatMap(({ id }) => (id ? [id] : []));
    const versions = new Map(
      (named.length > 0
        ? await writer
            .select()
            .from(reviewUnitVersions)
            .where(inArray(reviewUnitVersions.id, named))
        : []
      ).map((version) => [version.id, version]),
    );
    // Versions inserted without an id are found again by their digest.
    const digests = values.filter(({ id }) => !id);
    for (const { payloadDigest } of digests) {
      const [version] = await writer
        .select()
        .from(reviewUnitVersions)
        .where(
          and(
            eq(reviewUnitVersions.pullRequestId, snapshot.pullRequestId),
            eq(reviewUnitVersions.payloadDigest, payloadDigest),
          ),
        );
      if (version)
        versions.set(`digest:${payloadDigest.toString("hex")}`, version);
    }
    const members = own.map((unit, index) => {
      const value = values[index];
      const version = value?.id
        ? versions.get(value.id)
        : versions.get(`digest:${value?.payloadDigest.toString("hex")}`);
      if (!version) throw new Error(`Unit ${unit.stableKey} was not stored`);
      return {
        unit,
        version,
        reviewOrder: unit.reviewOrder,
        depth: unit.depth ?? 0,
        requiresReReview: unit.requiresReReview ?? false,
        existedBefore: unit.existedBefore ?? earlierKeys.has(version.stableKey),
      };
    });
    const byPath = new Map<string, typeof members>();
    for (const member of members) {
      const list = byPath.get(member.version.path) ?? [];
      list.push(member);
      byPath.set(member.version.path, list);
    }
    for (const [path, added] of byPath) {
      await listInFile(writer, snapshotId, path, added);
    }
    for (const member of members) {
      listed.set(member.unit, {
        ...member.version,
        snapshotId,
        reviewOrder: member.reviewOrder,
        depth: member.depth,
        requiresReReview: member.requiresReReview,
      });
    }
  }
  return units.map((unit) => {
    const row = listed.get(unit);
    if (!row) throw new Error(`Unit ${unit.stableKey} was not listed`);
    return row;
  });
}

/** The stable keys the pull request's snapshot before this one lists. */
async function earlierStableKeys(
  writer: Writer,
  snapshot: { pullRequestId: string; version: number },
) {
  const [previous] = await writer
    .select({ id: reviewSnapshots.id })
    .from(reviewSnapshots)
    .where(
      and(
        eq(reviewSnapshots.pullRequestId, snapshot.pullRequestId),
        lt(reviewSnapshots.version, snapshot.version),
        sql`${reviewSnapshots.version} > 0`,
      ),
    )
    .orderBy(desc(reviewSnapshots.version))
    .limit(1);
  if (!previous) return new Set<string>();
  const { rows } = await writer.execute<{ stableKey: string }>(sql`
    select version."stableKey"
    from ${snapshotFiles} file
    cross join lateral unnest(file."unitIds") as member(id)
    join ${reviewUnitVersions} version on version.id = member.id
    where file."snapshotId" = ${previous.id}`);
  return new Set(rows.map(({ stableKey }) => stableKey));
}

/** Adds units to the arrays of one file of a snapshot, in review order. */
async function listInFile(
  writer: Writer,
  snapshotId: string,
  path: string,
  added: ReadonlyArray<{
    version: typeof reviewUnitVersions.$inferSelect;
    reviewOrder: number;
    depth: number;
    requiresReReview: boolean;
    existedBefore: boolean;
  }>,
) {
  const [file] = await writer
    .select()
    .from(snapshotFiles)
    .where(
      and(
        eq(snapshotFiles.snapshotId, snapshotId),
        eq(snapshotFiles.path, path),
      ),
    )
    .limit(1);
  const entries = (file?.unitIds ?? []).map((id, index) => ({
    id,
    reviewOrder: file?.unitReviewOrders?.[index] ?? 0,
    depth: file?.unitDepths?.[index] ?? 0,
    flags: file?.unitFlags?.[index] ?? 0,
  }));
  for (const member of added) {
    if (entries.some(({ id }) => id === member.version.id)) continue;
    entries.push({
      id: member.version.id,
      reviewOrder: member.reviewOrder,
      depth: member.depth,
      flags:
        (member.requiresReReview ? UNIT_FLAGS.requiresReReview : 0) |
        (member.existedBefore ? UNIT_FLAGS.existedBefore : 0) |
        (member.version.kind === "file" ? UNIT_FLAGS.fileContext : 0),
    });
  }
  entries.sort((left, right) => left.reviewOrder - right.reviewOrder);
  const arrays = {
    unitIds: entries.map(({ id }) => id),
    unitReviewOrders: entries.map(({ reviewOrder }) => reviewOrder),
    unitDepths: entries.map(({ depth }) => depth),
    unitFlags: entries.map(({ flags }) => flags),
  };
  if (file) {
    await writer
      .update(snapshotFiles)
      .set(arrays)
      .where(eq(snapshotFiles.id, file.id));
    return;
  }
  const [first] = added;
  await writer.insert(snapshotFiles).values({
    snapshotId,
    path,
    language: first?.version.language ?? "typescript",
    changeType: first?.version.changeType ?? "modified",
    ...arrays,
  });
}

/** Reads the review keys of a unit version. */
async function reviewTargetOf(unitId: string) {
  const [version] = await db
    .select({
      pullRequestId: reviewUnitVersions.pullRequestId,
      stableKey: reviewUnitVersions.stableKey,
      contentHash: reviewUnitVersions.contentHash,
      semanticHash: reviewUnitVersions.semanticHash,
    })
    .from(reviewUnitVersions)
    .where(eq(reviewUnitVersions.id, unitId));
  if (!version) throw new Error(`No review unit ${unitId}`);
  return version;
}

/**
 * Records sign-offs on units a client names, on their current code, with
 * the version and keys every write gives them.
 */
export async function insertSignOffs(
  entries: readonly (Partial<typeof signOffs.$inferInsert> & {
    unitId: string;
    userId: string;
  })[],
) {
  if (entries.length === 0) return [];
  const values = [];
  for (const { unitId, ...entry } of entries) {
    const target = await reviewTargetOf(unitId);
    values.push({
      semanticHash: target.semanticHash,
      pullRequestId: target.pullRequestId,
      stableKey: target.stableKey,
      unitVersionId: unitId,
      ...entry,
    });
  }
  return db.insert(signOffs).values(values).returning();
}

/**
 * Records a wait on a unit a client names, with the keys every write gives
 * it, without asking a provider for its conversations.
 */
export async function insertWait(
  unitId: string,
  userId: string,
  values: Partial<typeof reviewWaits.$inferInsert> = {},
) {
  const target = await reviewTargetOf(unitId);
  const [wait] = await db
    .insert(reviewWaits)
    .values({
      userId,
      pullRequestId: target.pullRequestId,
      stableKey: target.stableKey,
      contentHash: target.contentHash,
      ...values,
    })
    .returning();
  if (!wait) throw new Error("The wait was not recorded");
  return wait;
}

/**
 * The review key columns of a sign-off on a unit version, read from the
 * version, for fixtures that insert sign-offs directly.
 */
export function signOffKeyOfUnit(unitId: string) {
  return {
    unitVersionId: unitId,
    pullRequestId: sql<string>`(
      select ${reviewUnitVersions.pullRequestId} from ${reviewUnitVersions}
      where ${reviewUnitVersions.id} = ${unitId}
    )`,
    stableKey: sql<string>`(
      select ${reviewUnitVersions.stableKey} from ${reviewUnitVersions}
      where ${reviewUnitVersions.id} = ${unitId}
    )`,
  };
}

/** The review key columns of a wait on a unit version; see {@link signOffKeyOfUnit}. */
export function waitKeyOfUnit(unitId: string) {
  return {
    pullRequestId: sql<string>`(
      select ${reviewUnitVersions.pullRequestId} from ${reviewUnitVersions}
      where ${reviewUnitVersions.id} = ${unitId}
    )`,
    stableKey: sql<string>`(
      select ${reviewUnitVersions.stableKey} from ${reviewUnitVersions}
      where ${reviewUnitVersions.id} = ${unitId}
    )`,
    contentHash: sql<string>`(
      select ${reviewUnitVersions.contentHash} from ${reviewUnitVersions}
      where ${reviewUnitVersions.id} = ${unitId}
    )`,
  };
}

/**
 * Gives sign-offs a fixture writes on unit versions, each naming its unit
 * as `unitId`, the keys of their versions; see {@link signOffKeyOfUnit}.
 */
export function keyedSignOffs<Row extends { unitId: string }>(rows: Row[]) {
  return rows.map(({ unitId, ...row }) => ({
    ...signOffKeyOfUnit(unitId),
    ...row,
  }));
}

/**
 * Gives waits a fixture writes on unit versions, each naming its unit as
 * `unitId`, the keys of their versions; see {@link waitKeyOfUnit}.
 */
export function keyedWaits<Row extends { unitId: string }>(rows: Row[]) {
  return rows.map(({ unitId, ...row }) => ({
    ...waitKeyOfUnit(unitId),
    ...row,
  }));
}
