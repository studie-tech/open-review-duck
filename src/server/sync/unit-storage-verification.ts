import { and, asc, type Column, eq, getTableName, gt, sql } from "drizzle-orm";
import {
  aiJobs,
  aiReviewFindings,
  reviewComments,
  reviewConceptLayouts,
  reviewConceptMembers,
  reviewConcepts,
  reviewSnapshots,
  reviewUnits,
  reviewUnitVersions,
  reviewWaits,
  signOffs,
  snapshotFiles,
} from "@/drizzle/schema";
import type { db as database } from "~/server/db";
import { isStatementTimeout } from "~/server/db/adaptive-batches";
import {
  boundedTransactions,
  SweepDeadlineReached,
} from "./bounded-transactions";
import { digestKey, UNIT_FLAGS } from "./persist-snapshot-analysis";
import {
  UNIT_VERSION_PAYLOAD_COLUMNS,
  type UnitVersionPayload,
  unitVersionDigest,
  unitVersionPayloadOfRow,
} from "./unit-version";

type Database = typeof database;
type Transaction = Parameters<Parameters<Database["transaction"]>[0]>[0];

/** The longest any statement of a verification may run. */
const VERIFICATION_STATEMENT_MILLISECONDS = 5_000;

/** How long a verification runs when its caller sets no deadline. */
const DEFAULT_VERIFICATION_MILLISECONDS = 25_000;

/** About how many units one step of a verification reads. */
const UNITS_PER_STEP = 2_000;

/** The most files one step of a verification reads. */
const FILES_PER_STEP = 500;

/** How many concepts one step of a verification reads. */
const CONCEPTS_PER_STEP = 500;

/** How many mismatches a report describes; the rest are only counted. */
const MAXIMUM_EXAMPLES = 20;

/**
 * The ways a snapshot's versions can disagree with its unit rows.
 *
 * - `unitList`: a file lists other stable keys than its unit rows hold.
 * - `version`: a listed version is missing, belongs to another review
 *   subject, is listed twice, or does not match its own digest.
 * - `payload`: a version's payload differs from its unit row's.
 * - `reviewOrder`, `depth`, `requiresReReview`, `fileContext`: a file's
 *   arrays differ from the unit row on that per-snapshot fact.
 * - `arrayOrder`: a file's arrays are not in review order.
 * - `existedBefore`: a file's flags say a unit was or was not in the
 *   snapshot published right before, and that snapshot says otherwise.
 *   Checked only while that snapshot is kept.
 * - `counts`: the snapshot's stored counts differ from its unit rows'.
 * - `conceptMembers`: a concept's member array differs from its members.
 * - `unitState`: review state on a unit names another version, or lacks or
 *   differs in its subject keys.
 */
export type UnitStorageMismatchKind =
  | "unitList"
  | "version"
  | "payload"
  | "reviewOrder"
  | "depth"
  | "requiresReReview"
  | "fileContext"
  | "arrayOrder"
  | "existedBefore"
  | "counts"
  | "conceptMembers"
  | "unitState";

/** One mismatch a verification found. */
export interface UnitStorageMismatch {
  snapshotId: string;
  kind: UnitStorageMismatchKind;
  detail: string;
}

/** What a verification checked and found. */
export interface UnitStorageVerification {
  /** Snapshots checked completely. */
  snapshots: number;
  /** Units those snapshots hold. */
  units: number;
  /** Mismatches by kind. */
  mismatches: Partial<Record<UnitStorageMismatchKind, number>>;
  /** Up to twenty mismatches, described. */
  examples: UnitStorageMismatch[];
  /** Whether the verification checked every snapshot it chose. */
  complete: boolean;
  /**
   * When verifying every snapshot stopped early, the id to pass as `after`
   * to continue.
   */
  next?: string;
}

/** Which snapshots stored both ways a verification checks. */
export interface UnitStorageVerificationOptions {
  /** These snapshots. */
  snapshotIds?: readonly string[];
  /** This many snapshots at random, or every one in id order. */
  sample?: number | "all";
  /** With `sample: "all"`, start after this snapshot id. */
  after?: string;
  deadline?: number;
}

/** How many snapshots the nightly verification samples. */
const NIGHTLY_SAMPLE = 2;

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Reads which snapshots a maintenance request asks to verify.
 * `verifyUnitStorage` is `all`, a number of snapshots to sample, or
 * comma-separated snapshot ids; `verifyAfter` continues an `all` run that
 * stopped at its deadline. Without them a small nightly sample is checked.
 */
export function unitStorageVerificationRequest(
  params: URLSearchParams,
  deadline: number,
): UnitStorageVerificationOptions {
  const requested = params.get("verifyUnitStorage")?.trim();
  const after = params.get("verifyAfter")?.trim() || undefined;
  if (after && !UUID_PATTERN.test(after)) {
    throw new Error("verifyAfter must be a snapshot id");
  }
  if (!requested) return { sample: NIGHTLY_SAMPLE, deadline };
  if (requested === "all") return { sample: "all", after, deadline };
  if (/^\d+$/.test(requested)) {
    const sample = Number(requested);
    if (sample < 1 || sample > 1_000) {
      throw new Error("verifyUnitStorage must sample 1 to 1000 snapshots");
    }
    return { sample, deadline };
  }
  const snapshotIds = requested.split(",").map((id) => id.trim());
  if (
    snapshotIds.length > 100 ||
    !snapshotIds.every((id) => UUID_PATTERN.test(id))
  ) {
    throw new Error(
      "verifyUnitStorage must be all, a sample size, or up to 100 snapshot ids",
    );
  }
  return { snapshotIds, deadline };
}

/** A snapshot a verification checks. */
type VerifiedSnapshot = Pick<
  typeof reviewSnapshots.$inferSelect,
  | "id"
  | "pullRequestId"
  | "version"
  | "analysisVersion"
  | "reviewableUnitCount"
  | "changedUnitCount"
  | "reviewableFileCount"
>;

/** The version a snapshot lists for one of its unit rows. */
interface ExpectedLink {
  versionId: string;
  stableKey: string;
  path: string;
  contentHash: string;
}

/**
 * Checks that snapshots stored both as unit rows and as versions say the
 * same thing both ways: each file's arrays list exactly its unit rows' stable
 * keys, in review order, with their review orders, depths, re-review and
 * file context flags, through versions of the same subject whose payloads
 * are the rows'; the stored counts are those the rows give; every concept's
 * member array names its member rows' versions in member order; and the
 * review state on every unit names the version its snapshot lists for it,
 * with the subject's keys. Ids may differ between the two.
 *
 * Every statement is bounded and the work stops at the deadline. Mismatches
 * are counted by kind, a few are described, and the outcome is logged.
 */
export async function verifyUnitStorage(
  db: Database,
  {
    snapshotIds,
    sample = 1,
    after,
    deadline = Date.now() + DEFAULT_VERIFICATION_MILLISECONDS,
  }: UnitStorageVerificationOptions = {},
): Promise<UnitStorageVerification> {
  const bounded = boundedTransactions(db, deadline);
  /** Runs one bounded read. */
  const read: Read = (work, options) =>
    bounded(work, {
      ...options,
      statementMilliseconds: VERIFICATION_STATEMENT_MILLISECONDS,
    });
  const report: UnitStorageVerification = {
    snapshots: 0,
    units: 0,
    mismatches: {},
    examples: [],
    complete: false,
  };
  /** Counts one mismatch and keeps it as an example while there is room. */
  const mismatch = (
    snapshotId: string,
    kind: UnitStorageMismatchKind,
    detail: string,
  ) => {
    report.mismatches[kind] = (report.mismatches[kind] ?? 0) + 1;
    if (report.examples.length < MAXIMUM_EXAMPLES) {
      report.examples.push({ snapshotId, kind, detail });
    }
  };
  const columns = {
    id: reviewSnapshots.id,
    pullRequestId: reviewSnapshots.pullRequestId,
    version: reviewSnapshots.version,
    analysisVersion: reviewSnapshots.analysisVersion,
    reviewableUnitCount: reviewSnapshots.reviewableUnitCount,
    changedUnitCount: reviewSnapshots.changedUnitCount,
    reviewableFileCount: reviewSnapshots.reviewableFileCount,
  };
  try {
    const versioned = and(
      eq(reviewSnapshots.unitStorage, 2),
      sql`${reviewSnapshots.version} > 0`,
    );
    const chosen: VerifiedSnapshot[] = await read((tx) => {
      const query = tx.select(columns).from(reviewSnapshots);
      if (snapshotIds) {
        return query.where(
          and(versioned, anyOf(reviewSnapshots.id, snapshotIds, "uuid")),
        );
      }
      if (sample === "all") {
        return query
          .where(
            and(
              versioned,
              after ? sql`${reviewSnapshots.id} > ${after}::uuid` : undefined,
            ),
          )
          .orderBy(asc(reviewSnapshots.id));
      }
      return query.where(versioned).orderBy(sql`random()`).limit(sample);
    });
    for (const snapshot of chosen) {
      // A snapshot retention deletes while it is checked loses rows and
      // files mid-check, so what it shows counts only if it is still
      // published once the check is done.
      const found: [UnitStorageMismatchKind, string][] = [];
      const units = await verifySnapshot(read, snapshot, (kind, detail) =>
        found.push([kind, detail]),
      );
      const [still] = await read((tx) =>
        tx
          .select({ id: reviewSnapshots.id })
          .from(reviewSnapshots)
          .where(and(eq(reviewSnapshots.id, snapshot.id), versioned)),
      );
      if (still) {
        for (const [kind, detail] of found) mismatch(snapshot.id, kind, detail);
        report.units += units;
        report.snapshots += 1;
      }
      if (sample === "all" && !snapshotIds) report.next = snapshot.id;
    }
    report.complete = true;
    delete report.next;
  } catch (cause) {
    if (isStatementTimeout(cause)) {
      console.warn(
        "Unit storage verification stopped early: a read timed out",
        cause,
      );
    } else if (!(cause instanceof SweepDeadlineReached)) {
      throw cause;
    }
  }
  const found = Object.values(report.mismatches).reduce(
    (sum, count) => sum + (count ?? 0),
    0,
  );
  if (found > 0) {
    console.warn("Unit storage verification found mismatches", {
      snapshots: report.snapshots,
      mismatches: report.mismatches,
      examples: report.examples,
    });
  } else {
    console.info("Unit storage verification found no mismatches", {
      snapshots: report.snapshots,
      units: report.units,
      complete: report.complete,
    });
  }
  return report;
}

/** Matches a column against a list passed as one array parameter. */
function anyOf(
  column: Column,
  values: readonly string[],
  type: "uuid" | "text",
) {
  return sql`${column} = any(${sql.param([...values])}::${sql.raw(type)}[])`;
}

/** Runs one bounded read of a verification. */
type Read = <T>(
  work: (tx: Transaction) => Promise<T>,
  options?: { repeatableRead?: boolean },
) => Promise<T>;

/** One file of a snapshot as its arrays record its units. */
type VerifiedFile = Pick<
  typeof snapshotFiles.$inferSelect,
  "id" | "path" | "unitIds" | "unitReviewOrders" | "unitDepths" | "unitFlags"
>;

/** Picks a version's payload columns. */
function versionPayload(
  version: typeof reviewUnitVersions.$inferSelect,
): UnitVersionPayload {
  return Object.fromEntries(
    UNIT_VERSION_PAYLOAD_COLUMNS.map((column) => [column, version[column]]),
  ) as UnitVersionPayload;
}

/** Names the payload columns on which two payloads differ. */
function differingColumns(left: UnitVersionPayload, right: UnitVersionPayload) {
  return UNIT_VERSION_PAYLOAD_COLUMNS.filter(
    (column) =>
      JSON.stringify(left[column] ?? null) !==
      JSON.stringify(right[column] ?? null),
  );
}

/**
 * Verifies one snapshot and returns how many unit rows it holds. Mismatches
 * go to `mismatch`.
 */
async function verifySnapshot(
  read: Read,
  snapshot: VerifiedSnapshot,
  mismatch: (kind: UnitStorageMismatchKind, detail: string) => void,
) {
  const files: VerifiedFile[] = await read((tx) =>
    tx
      .select({
        id: snapshotFiles.id,
        path: snapshotFiles.path,
        unitIds: snapshotFiles.unitIds,
        unitReviewOrders: snapshotFiles.unitReviewOrders,
        unitDepths: snapshotFiles.unitDepths,
        unitFlags: snapshotFiles.unitFlags,
      })
      .from(snapshotFiles)
      .where(eq(snapshotFiles.snapshotId, snapshot.id))
      .orderBy(asc(snapshotFiles.path)),
  );
  const unitTable = sql.identifier(getTableName(reviewUnits));
  const [counts] = await read(
    async (tx) =>
      (
        await tx.execute<{
          units: number;
          reviewable: number;
          changed: number;
          files: number;
        }>(sql`
          select count(*)::int as units,
                 count(*) filter (where kind <> 'file')::int as reviewable,
                 count(*) filter (where kind <> 'file' and "requiresReReview")::int as changed,
                 count(distinct path) filter (where kind <> 'file')::int as files
          from ${unitTable} where "snapshotId" = ${snapshot.id}`)
      ).rows,
  );
  const stored = {
    reviewable: snapshot.reviewableUnitCount,
    changed: snapshot.changedUnitCount,
    files: snapshot.reviewableFileCount,
  };
  const fromRows = {
    reviewable: counts?.reviewable ?? 0,
    changed: counts?.changed ?? 0,
    files: counts?.files ?? 0,
  };
  if (JSON.stringify(stored) !== JSON.stringify(fromRows)) {
    mismatch(
      "counts",
      `stored ${JSON.stringify(stored)}, unit rows ${JSON.stringify(fromRows)}`,
    );
  }

  // Whether a unit existed before is told by the snapshot published right
  // before this one, so it is only checked while that snapshot is kept.
  const [adjacent] = await read((tx) =>
    tx
      .select({ id: reviewSnapshots.id })
      .from(reviewSnapshots)
      .where(
        and(
          eq(reviewSnapshots.pullRequestId, snapshot.pullRequestId),
          eq(reviewSnapshots.version, snapshot.version - 1),
          sql`${reviewSnapshots.version} > 0`,
        ),
      ),
  );
  const expectedByUnit = new Map<string, ExpectedLink>();
  const seenVersions = new Set<string>();
  let unitsRead = 0;
  for (let offset = 0; offset < files.length; ) {
    const batch: VerifiedFile[] = [];
    let listed = 0;
    while (offset < files.length) {
      const file = files[offset] as VerifiedFile;
      const length = file.unitIds?.length ?? 0;
      if (
        batch.length > 0 &&
        (listed + length > UNITS_PER_STEP || batch.length >= FILES_PER_STEP)
      ) {
        break;
      }
      batch.push(file);
      listed += length;
      offset += 1;
    }
    unitsRead += await verifyFiles(
      read,
      snapshot,
      batch,
      { expectedByUnit, seenVersions, predecessorId: adjacent?.id },
      mismatch,
    );
  }
  if (unitsRead !== (counts?.units ?? 0)) {
    mismatch(
      "unitList",
      `${(counts?.units ?? 0) - unitsRead} unit rows have no file in their snapshot`,
    );
  }
  await verifyUnitState(read, snapshot, expectedByUnit, mismatch);
  await verifyConcepts(read, snapshot.id, expectedByUnit, mismatch);
  return counts?.units ?? 0;
}

/**
 * Verifies a run of a snapshot's files against their unit rows, records the
 * version each row's file lists for it, and returns how many rows it read.
 */
async function verifyFiles(
  read: Read,
  snapshot: VerifiedSnapshot,
  files: readonly VerifiedFile[],
  state: {
    expectedByUnit: Map<string, ExpectedLink>;
    seenVersions: Set<string>;
    /** The snapshot published right before, while it is kept. */
    predecessorId: string | undefined;
  },
  mismatch: (kind: UnitStorageMismatchKind, detail: string) => void,
) {
  const paths = files.map(({ path }) => path);
  const ids = files.flatMap(({ unitIds }) => unitIds ?? []);
  const [units, versions, earlier] = await read(async (tx) => {
    const rows = await tx
      .select()
      .from(reviewUnits)
      .where(
        and(
          eq(reviewUnits.snapshotId, snapshot.id),
          anyOf(reviewUnits.path, paths, "text"),
        ),
      );
    return [
      rows,
      ids.length === 0
        ? []
        : await tx
            .select()
            .from(reviewUnitVersions)
            .where(anyOf(reviewUnitVersions.id, ids, "uuid")),
      state.predecessorId && rows.length > 0
        ? await tx
            .select({ stableKey: reviewUnits.stableKey })
            .from(reviewUnits)
            .where(
              and(
                eq(reviewUnits.snapshotId, state.predecessorId),
                anyOf(
                  reviewUnits.stableKey,
                  rows.map(({ stableKey }) => stableKey),
                  "text",
                ),
              ),
            )
        : undefined,
    ] as const;
  });
  const existedBefore = earlier
    ? new Set(earlier.map(({ stableKey }) => stableKey))
    : undefined;
  const versionById = new Map(versions.map((version) => [version.id, version]));
  const unitsByPath = new Map<string, (typeof units)[number][]>();
  for (const unit of units) {
    const pathUnits = unitsByPath.get(unit.path);
    if (pathUnits) pathUnits.push(unit);
    else unitsByPath.set(unit.path, [unit]);
  }
  for (const file of files) {
    const rows = unitsByPath.get(file.path) ?? [];
    const rowByKey = new Map(rows.map((row) => [row.stableKey, row]));
    const unitIds = file.unitIds ?? [];
    if (file.unitIds === null) {
      mismatch("unitList", `${file.path} has no unit arrays`);
    }
    const listedKeys = new Set<string>();
    let previousOrder = Number.NEGATIVE_INFINITY;
    unitIds.forEach((versionId, index) => {
      const version = versionById.get(versionId);
      if (state.seenVersions.has(versionId)) {
        mismatch("version", `${file.path} lists ${versionId} again`);
      }
      state.seenVersions.add(versionId);
      if (!version || version.pullRequestId !== snapshot.pullRequestId) {
        mismatch(
          "version",
          `${file.path} lists ${versionId}, which is ${version ? "another subject's" : "missing"}`,
        );
        return;
      }
      const reviewOrder = file.unitReviewOrders?.[index];
      if (reviewOrder === undefined || reviewOrder < previousOrder) {
        mismatch(
          "arrayOrder",
          `${file.path} is out of review order at ${index}`,
        );
      }
      previousOrder = reviewOrder ?? previousOrder;
      const payload = versionPayload(version);
      if (
        digestKey(unitVersionDigest(payload)) !==
        digestKey(version.payloadDigest)
      ) {
        mismatch("version", `${versionId} does not match its digest`);
      }
      listedKeys.add(version.stableKey);
      const row = rowByKey.get(version.stableKey);
      if (!row) {
        mismatch(
          "unitList",
          `${file.path} lists ${version.stableKey}, which has no unit row`,
        );
        return;
      }
      state.expectedByUnit.set(row.id, {
        versionId,
        stableKey: row.stableKey,
        path: row.path,
        contentHash: row.contentHash,
      });
      const expected = unitVersionPayloadOfRow(row, snapshot.analysisVersion);
      const differing = differingColumns(expected, payload);
      if (differing.length > 0) {
        mismatch(
          "payload",
          `${row.stableKey} differs in ${differing.join(", ")}`,
        );
      }
      if (reviewOrder !== row.reviewOrder) {
        mismatch(
          "reviewOrder",
          `${row.stableKey} is listed at ${reviewOrder}, its row says ${row.reviewOrder}`,
        );
      }
      const depth = file.unitDepths?.[index];
      if (depth !== row.depth) {
        mismatch(
          "depth",
          `${row.stableKey} is listed at depth ${depth}, its row says ${row.depth}`,
        );
      }
      const flags = file.unitFlags?.[index] ?? 0;
      if (
        Boolean(flags & UNIT_FLAGS.requiresReReview) !== row.requiresReReview
      ) {
        mismatch(
          "requiresReReview",
          `${row.stableKey} is flagged ${Boolean(flags & UNIT_FLAGS.requiresReReview)}, its row says ${row.requiresReReview}`,
        );
      }
      if (
        existedBefore &&
        Boolean(flags & UNIT_FLAGS.existedBefore) !==
          existedBefore.has(row.stableKey)
      ) {
        mismatch(
          "existedBefore",
          `${row.stableKey} is flagged ${Boolean(flags & UNIT_FLAGS.existedBefore)} for existing before, the snapshot before says ${existedBefore.has(row.stableKey)}`,
        );
      }
      if (Boolean(flags & UNIT_FLAGS.fileContext) !== (row.kind === "file")) {
        mismatch(
          "fileContext",
          `${row.stableKey} is ${flags & UNIT_FLAGS.fileContext ? "" : "not "}flagged as file context, its row is a ${row.kind}`,
        );
      }
    });
    for (const row of rows) {
      if (!listedKeys.has(row.stableKey)) {
        mismatch(
          "unitList",
          `${file.path} does not list ${row.stableKey}, which has a unit row`,
        );
      }
    }
  }
  return units.length;
}

/**
 * Verifies that the review state on a snapshot's units names the versions
 * its files list for them and carries its subject's keys.
 */
async function verifyUnitState(
  read: Read,
  snapshot: VerifiedSnapshot,
  expectedByUnit: ReadonlyMap<string, ExpectedLink>,
  mismatch: (kind: UnitStorageMismatchKind, detail: string) => void,
) {
  const unitIds = [...expectedByUnit.keys()];
  /** Reports a review state row whose column is not the expected value. */
  const check = (
    table: string,
    row: { id: string; unitId: string | null } & Record<string, unknown>,
    expected: (link: ExpectedLink) => Record<string, unknown>,
  ) => {
    const link = row.unitId ? expectedByUnit.get(row.unitId) : undefined;
    if (!link) return;
    for (const [column, value] of Object.entries(expected(link))) {
      if (row[column] !== value) {
        mismatch(
          "unitState",
          `${table} ${row.id} has ${column} ${String(row[column])}, expected ${String(value)}`,
        );
      }
    }
  };
  for (let offset = 0; offset < unitIds.length; offset += UNITS_PER_STEP) {
    const batch = unitIds.slice(offset, offset + UNITS_PER_STEP);
    const state = await read(async (tx) => ({
      signOffs: await tx
        .select({
          id: signOffs.id,
          unitId: signOffs.unitId,
          unitVersionId: signOffs.unitVersionId,
          pullRequestId: signOffs.pullRequestId,
          stableKey: signOffs.stableKey,
        })
        .from(signOffs)
        .where(anyOf(signOffs.unitId, batch, "uuid")),
      waits: await tx
        .select({
          id: reviewWaits.id,
          unitId: reviewWaits.unitId,
          pullRequestId: reviewWaits.pullRequestId,
          stableKey: reviewWaits.stableKey,
          contentHash: reviewWaits.contentHash,
        })
        .from(reviewWaits)
        .where(anyOf(reviewWaits.unitId, batch, "uuid")),
      comments: await tx
        .select({
          id: reviewComments.id,
          unitId: reviewComments.unitId,
          unitVersionId: reviewComments.unitVersionId,
          pullRequestId: reviewComments.pullRequestId,
          path: reviewComments.path,
        })
        .from(reviewComments)
        .where(anyOf(reviewComments.unitId, batch, "uuid")),
      jobs: await tx
        .select({
          id: aiJobs.id,
          unitId: aiJobs.unitId,
          unitVersionId: aiJobs.unitVersionId,
        })
        .from(aiJobs)
        .where(anyOf(aiJobs.unitId, batch, "uuid")),
      findings: await tx
        .select({
          id: aiReviewFindings.id,
          unitId: aiReviewFindings.unitId,
          unitVersionId: aiReviewFindings.unitVersionId,
        })
        .from(aiReviewFindings)
        .where(anyOf(aiReviewFindings.unitId, batch, "uuid")),
    }));
    for (const row of state.signOffs) {
      check("sign_off", row, (link) => ({
        unitVersionId: link.versionId,
        pullRequestId: snapshot.pullRequestId,
        stableKey: link.stableKey,
      }));
    }
    for (const row of state.waits) {
      check("review_wait", row, (link) => ({
        pullRequestId: snapshot.pullRequestId,
        stableKey: link.stableKey,
        contentHash: link.contentHash,
      }));
    }
    for (const row of state.comments) {
      check("review_comment", row, (link) => ({
        unitVersionId: link.versionId,
        pullRequestId: snapshot.pullRequestId,
        path: link.path,
      }));
    }
    for (const row of state.jobs) {
      check("ai_job", row, (link) => ({ unitVersionId: link.versionId }));
    }
    for (const row of state.findings) {
      check("ai_review_finding", row, (link) => ({
        unitVersionId: link.versionId,
      }));
    }
  }
}

/**
 * Verifies that every concept of a snapshot's layouts names its member rows'
 * versions, in member order, in its member array. Each batch of concepts is
 * read with its member rows in one transaction, so a layout replaced in the
 * meantime is compared as one state.
 */
async function verifyConcepts(
  read: Read,
  snapshotId: string,
  expectedByUnit: ReadonlyMap<string, ExpectedLink>,
  mismatch: (kind: UnitStorageMismatchKind, detail: string) => void,
) {
  for (let after: string | undefined, more = true; more; ) {
    const from = after;
    const { batch, members } = await read(
      async (tx) => {
        const batch = await tx
          .select({
            id: reviewConcepts.id,
            stableKey: reviewConcepts.stableKey,
            memberUnitIds: reviewConcepts.memberUnitIds,
          })
          .from(reviewConcepts)
          .innerJoin(
            reviewConceptLayouts,
            eq(reviewConceptLayouts.id, reviewConcepts.layoutId),
          )
          .where(
            and(
              eq(reviewConceptLayouts.snapshotId, snapshotId),
              from === undefined ? undefined : gt(reviewConcepts.id, from),
            ),
          )
          .orderBy(asc(reviewConcepts.id))
          .limit(CONCEPTS_PER_STEP);
        const members =
          batch.length === 0
            ? []
            : await tx
                .select({
                  conceptId: reviewConceptMembers.conceptId,
                  unitId: reviewConceptMembers.unitId,
                })
                .from(reviewConceptMembers)
                .where(
                  anyOf(
                    reviewConceptMembers.conceptId,
                    batch.map(({ id }) => id),
                    "uuid",
                  ),
                )
                .orderBy(
                  asc(reviewConceptMembers.conceptId),
                  asc(reviewConceptMembers.memberOrder),
                );
        return { batch, members };
      },
      { repeatableRead: true },
    );
    more = batch.length === CONCEPTS_PER_STEP;
    after = batch.at(-1)?.id;
    const expectedOf = new Map<string, (string | undefined)[]>();
    for (const { conceptId, unitId } of members) {
      const list = expectedOf.get(conceptId) ?? [];
      list.push(expectedByUnit.get(unitId)?.versionId);
      expectedOf.set(conceptId, list);
    }
    for (const concept of batch) {
      const expected = expectedOf.get(concept.id) ?? [];
      const actual = concept.memberUnitIds;
      if (
        actual === null ||
        actual.length !== expected.length ||
        actual.some((id, index) => id !== expected[index])
      ) {
        mismatch(
          "conceptMembers",
          `concept ${concept.stableKey} (${concept.id}) lists ${actual === null ? "no array" : `${actual.length} members`} for ${expected.length} member rows`,
        );
      }
    }
  }
}
