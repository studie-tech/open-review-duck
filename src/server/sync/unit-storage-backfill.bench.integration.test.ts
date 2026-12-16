import { randomUUID } from "node:crypto";
import { appendFileSync } from "node:fs";
import {
  eq,
  getTableName,
  like,
  sql,
  TransactionRollbackError,
} from "drizzle-orm";
import { afterAll, describe, expect, it } from "vitest";
import {
  providerConnections,
  pullRequests,
  repositories,
  reviewConceptLayouts,
  reviewConceptMembers,
  reviewConcepts,
  reviewSnapshots,
  reviewUnits,
  reviewUnitVersions,
  signOffs,
  snapshotFiles,
  users,
  workspaces,
} from "@/drizzle/schema";
import { db } from "~/server/db";
import { pruneUnlistedUnitVersions } from "./retention";
import { deleteReviewSnapshot, unitVersionListed } from "./snapshot-deletion";
import {
  backfillUnitStorage,
  type UnitStorageBackfillSlice,
} from "./unit-storage-backfill";
import { verifyUnitStorage } from "./unit-storage-verification";

/**
 * Times storing repository snapshots kept as unit rows as unit versions, a
 * transaction at a time, and collecting versions once they are stored. It
 * only runs when asked for:
 *
 *   UNIT_STORAGE_BENCH_UNITS=46000 UNIT_STORAGE_BENCH_SNAPSHOTS=2 \
 *   UNIT_STORAGE_BENCH_REVIEWERS=5 UNIT_STORAGE_BENCH_REPORT=/tmp/unit-storage.txt \
 *     pnpm test:integration src/server/sync/unit-storage-backfill.bench.integration.test.ts
 *
 * Every snapshot holds the same files of twenty units, and in each after
 * the first a tenth of the units changed. Every file is a concept of the
 * baseline layout, and every reviewer signed off every unit of every
 * snapshot, as synchronization carries sign-offs onto each new snapshot.
 */
const UNITS = Number(process.env.UNIT_STORAGE_BENCH_UNITS ?? 0);
const SNAPSHOTS = Number(process.env.UNIT_STORAGE_BENCH_SNAPSHOTS ?? 2);
const REVIEWERS = Number(process.env.UNIT_STORAGE_BENCH_REVIEWERS ?? 5);
const REPORT = process.env.UNIT_STORAGE_BENCH_REPORT;
const UNITS_PER_FILE = 20;
const INSERT_BATCH = 2_000;

/** Prints one measurement, and appends it to the report file when one is named. */
function report(line: string) {
  console.log(line);
  if (REPORT) appendFileSync(REPORT, `${line}\n`);
}

/** The value at a fraction of the way through ascending numbers. */
function percentile(sorted: readonly number[], fraction: number) {
  return (
    sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * fraction))] ??
    0
  );
}

/** Times an operation in milliseconds. */
async function timedRun<T>(operation: () => Promise<T>) {
  const startedAt = performance.now();
  const value = await operation();
  return { value, ms: Math.round(performance.now() - startedAt) };
}

const ownerId = `unit-storage-bench-${randomUUID()}`;
const pullRequestId = randomUUID();

/** Inserts rows a batch at a time. */
async function insertInBatches<Row>(
  rows: readonly Row[],
  insert: (batch: Row[]) => Promise<unknown>,
) {
  for (let offset = 0; offset < rows.length; offset += INSERT_BATCH) {
    await insert(rows.slice(offset, offset + INSERT_BATCH));
  }
}

/**
 * Writes one snapshot as unit rows only: its files, its units, and a baseline
 * layout with a concept per file.
 */
async function seedSnapshot(
  version: number,
  changed: (unit: number) => boolean,
) {
  const snapshotId = randomUUID();
  await db.insert(reviewSnapshots).values({
    id: snapshotId,
    pullRequestId,
    headSha: version.toString(16).padStart(40, "0"),
    baseSha: "0".repeat(40),
    version,
  });
  const fileCount = Math.ceil(UNITS / UNITS_PER_FILE);
  /** The path of the file with this index. */
  const pathOf = (file: number) =>
    `src/package-${Math.floor(file / 50)}/file-${file}.ts`;
  await insertInBatches(
    Array.from({ length: fileCount }, (_, file) => ({
      snapshotId,
      path: pathOf(file),
      language: "typescript",
      changeType: "modified" as const,
    })),
    (batch) => db.insert(snapshotFiles).values(batch),
  );
  const unitIds: string[] = [];
  await insertInBatches(
    Array.from({ length: UNITS }, (_, unit) => {
      const file = Math.floor(unit / UNITS_PER_FILE);
      const first = unit % UNITS_PER_FILE === 0;
      const hash = (changed(unit) ? `${version}` : "0").padEnd(64, "a");
      return {
        snapshotId,
        stableKey: first
          ? `${pathOf(file)}#file`
          : `${pathOf(file)}#unit${unit}`,
        path: pathOf(file),
        language: "typescript",
        kind: first ? ("file" as const) : ("function" as const),
        name: first ? pathOf(file) : `unit${unit}`,
        signature: first ? null : `unit${unit}(value: number)`,
        startLine: (unit % UNITS_PER_FILE) * 10 + 1,
        endLine: (unit % UNITS_PER_FILE) * 10 + 8,
        startByte: (unit % UNITS_PER_FILE) * 400,
        endByte: (unit % UNITS_PER_FILE) * 400 + 380,
        contentHash: hash,
        semanticHash: hash,
        complexity: 1 + (unit % 7),
        changedLineCount: changed(unit) ? 4 : 0,
        reviewOrder: unit,
        depth: unit % 3,
        requiresReReview: changed(unit),
      };
    }),
    async (batch) => {
      const inserted = await db
        .insert(reviewUnits)
        .values(batch)
        .returning({ id: reviewUnits.id });
      unitIds.push(...inserted.map(({ id }) => id));
    },
  );
  const [layout] = await db
    .insert(reviewConceptLayouts)
    .values({ snapshotId, source: "deterministic" })
    .returning({ id: reviewConceptLayouts.id });
  const layoutId = layout?.id ?? "";
  const conceptIds: string[] = [];
  await insertInBatches(
    Array.from({ length: fileCount }, (_, file) => ({
      layoutId,
      stableKey: pathOf(file),
      title: pathOf(file),
      reviewOrder: file,
      changedLineCount: 1,
      fileCount: 1,
    })),
    async (batch) => {
      const inserted = await db
        .insert(reviewConcepts)
        .values(batch)
        .returning({ id: reviewConcepts.id });
      conceptIds.push(...inserted.map(({ id }) => id));
    },
  );
  await insertInBatches(
    unitIds.flatMap((unitId, unit) =>
      unit % UNITS_PER_FILE === 0
        ? []
        : [
            {
              layoutId,
              conceptId: conceptIds[Math.floor(unit / UNITS_PER_FILE)] ?? "",
              unitId,
              snapshotId,
              memberOrder: unit % UNITS_PER_FILE,
            },
          ],
    ),
    (batch) => db.insert(reviewConceptMembers).values(batch),
  );
  return { snapshotId, unitIds };
}

afterAll(async () => {
  if (UNITS === 0) return;
  // The snapshots go the way retention deletes them, in short steps, so
  // the cleanup does not run into the client's query timeout.
  const snapshots = await db
    .select({ id: reviewSnapshots.id })
    .from(reviewSnapshots)
    .where(eq(reviewSnapshots.pullRequestId, pullRequestId));
  for (const { id } of snapshots) {
    const deleted = await timedRun(() =>
      deleteReviewSnapshot((work) => db.transaction(work), id),
    );
    report(`delete snapshot: ${deleted.ms} ms`);
  }
  await db.delete(pullRequests).where(eq(pullRequests.id, pullRequestId));
  await db.delete(users).where(like(users.id, `${ownerId}%`));
}, 600_000);

describe.skipIf(UNITS === 0)("unit storage backfill bench", () => {
  it("converts a repository snapshot in short transactions", async () => {
    const workspaceId = randomUUID();
    const connectionId = randomUUID();
    const repositoryId = randomUUID();
    await db.insert(users).values({ id: ownerId });
    await db.insert(workspaces).values({
      id: workspaceId,
      ownerId,
      name: "Unit storage bench",
      slug: `bench-${workspaceId}`,
    });
    await db.insert(providerConnections).values({
      id: connectionId,
      workspaceId,
      provider: "github",
      externalAccountId: `bench-${workspaceId}`,
      displayName: "Bench",
    });
    await db.insert(repositories).values({
      id: repositoryId,
      workspaceId,
      connectionId,
      externalId: `bench-${workspaceId}`,
      owner: "bench",
      name: "monorepo",
      defaultBranch: "main",
      webUrl: "https://github.com/bench/monorepo",
    });
    await db.insert(pullRequests).values({
      id: pullRequestId,
      repositoryId,
      externalId: `bench-${workspaceId}`,
      number: 1,
      title: "Bench",
      authorLogin: "bench",
      sourceBranch: "main",
      targetBranch: "main",
      headSha: "a".repeat(40),
      baseSha: "a".repeat(40),
      webUrl: "https://github.com/bench/monorepo/pull/1",
    });
    const reviewers = Array.from(
      { length: REVIEWERS },
      (_, index) => `${ownerId}-reviewer-${index}`,
    );
    if (reviewers.length > 0) {
      await db.insert(users).values(reviewers.map((id) => ({ id })));
    }
    const snapshots = [];
    for (let version = 1; version <= SNAPSHOTS; version++) {
      const snapshot = await seedSnapshot(
        version,
        (unit) => version > 1 && unit % 10 === version % 10,
      );
      // Every reviewer signed off every unit, and synchronization carried
      // each sign-off onto every later snapshot.
      await insertInBatches(
        snapshot.unitIds.flatMap((unitId) =>
          reviewers.map((userId) => ({
            unitId,
            userId,
            semanticHash: "0".padEnd(64, "a"),
          })),
        ),
        (batch) => db.insert(signOffs).values(batch),
      );
      snapshots.push(snapshot);
    }
    report(
      `units ${UNITS} a snapshot, ${SNAPSHOTS} snapshots, ${reviewers.length} reviewers signed off every unit (${UNITS * SNAPSHOTS * reviewers.length} sign-offs)`,
    );

    const slices: UnitStorageBackfillSlice[] = [];
    const startedAt = performance.now();
    const sweep = await backfillUnitStorage(db, Date.now() + 1_800_000, {
      phases: ["units"],
      pullRequestIds: [pullRequestId],
      idleRatio: 0,
      observe: (slice) => {
        slices.push(slice);
      },
    });
    const total = Math.round(performance.now() - startedAt);
    expect(sweep).toMatchObject({
      snapshots: SNAPSHOTS,
      more: false,
      setAside: 0,
    });
    report(
      `backfill: ${total} ms in ${slices.length} transactions, ${sweep.versions} versions, ${sweep.reviewKeys} review state rows linked`,
    );
    const steps = new Map<string, UnitStorageBackfillSlice[]>();
    for (const slice of slices) {
      steps.set(slice.step, [...(steps.get(slice.step) ?? []), slice]);
    }
    for (const [step, taken] of steps) {
      const times = taken
        .map(({ milliseconds }) => milliseconds)
        .sort((a, b) => a - b);
      const rows = taken.reduce((sum, { rows }) => sum + rows, 0);
      report(
        `  ${step}: ${taken.length} transactions, ${rows} rows, median ${Math.round(percentile(times, 0.5))} ms, p95 ${Math.round(percentile(times, 0.95))} ms, longest ${Math.round(times.at(-1) ?? 0)} ms, total ${Math.round(times.reduce((sum, time) => sum + time, 0))} ms`,
      );
    }
    for (const [index, { snapshotId }] of snapshots.entries()) {
      const own = slices.filter((slice) => slice.snapshotId === snapshotId);
      report(
        `  snapshot ${index + 1}: ${own.length} transactions, ${Math.round(own.reduce((sum, { milliseconds }) => sum + milliseconds, 0))} ms`,
      );
    }

    // Collecting versions checks each candidate against one file of every
    // snapshot of the pull request.
    const newestListed = await db
      .select({ unitIds: snapshotFiles.unitIds })
      .from(snapshotFiles)
      .where(eq(snapshotFiles.snapshotId, snapshots.at(-1)?.snapshotId ?? ""));
    const candidates = newestListed
      .flatMap(({ unitIds }) => unitIds ?? [])
      .slice(0, 1_000);
    const explained: string[] = [];
    await db
      .transaction(async (tx) => {
        const { rows } = await tx.execute<{ "QUERY PLAN": string }>(sql`
          explain (analyze, buffers)
          delete from ${sql.identifier(getTableName(reviewUnitVersions))} version
          where version.id = any(${sql.param(candidates)}::uuid[])
            and version."pullRequestId" = ${pullRequestId}
            and not ${unitVersionListed(pullRequestId, sql`version`)}`);
        explained.push(...rows.map((row) => row["QUERY PLAN"]));
        tx.rollback();
      })
      .catch((cause: unknown) => {
        if (!(cause instanceof TransactionRollbackError)) throw cause;
      });
    report(
      `collect versions: ${candidates.length} listed candidates against ${SNAPSHOTS} snapshots\n${explained.map((line) => `    ${line}`).join("\n")}`,
    );
    const swept = await timedRun(() =>
      pruneUnlistedUnitVersions(db, Date.now() + 600_000, {
        createdBefore: new Date(Date.now() + 60_000),
        pullRequestIds: [pullRequestId],
      }),
    );
    report(
      `sweep of unlisted versions over ${sweep.versions} versions: ${swept.ms} ms, deleted ${swept.value.deleted}`,
    );

    const verifiedAt = performance.now();
    const verification = await verifyUnitStorage(db, {
      snapshotIds: snapshots.map(({ snapshotId }) => snapshotId),
      deadline: Date.now() + 600_000,
    });
    report(
      `verify: ${Math.round(performance.now() - verifiedAt)} ms for ${verification.units} units, mismatches ${JSON.stringify(verification.mismatches)}`,
    );
    expect(verification).toMatchObject({
      snapshots: SNAPSHOTS,
      mismatches: {},
      complete: true,
    });
  }, 1_800_000);
});
