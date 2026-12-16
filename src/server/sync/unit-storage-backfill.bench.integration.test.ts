import { randomUUID } from "node:crypto";
import { appendFileSync } from "node:fs";
import { eq } from "drizzle-orm";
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
  signOffs,
  snapshotFiles,
  users,
  workspaces,
} from "@/drizzle/schema";
import { db } from "~/server/db";
import {
  backfillUnitStorage,
  type UnitStorageBackfillSlice,
} from "./unit-storage-backfill";
import { verifyUnitStorage } from "./unit-storage-verification";

/**
 * Times storing two repository snapshots kept as unit rows as unit versions,
 * a transaction at a time. It only runs when asked for:
 *
 *   UNIT_STORAGE_BENCH_UNITS=46000 \
 *   UNIT_STORAGE_BENCH_REPORT=/tmp/unit-storage.txt \
 *     pnpm test:integration src/server/sync/unit-storage-backfill.bench.integration.test.ts
 *
 * Both snapshots hold the same files of twenty units; a tenth of the newer
 * snapshot's units changed. Every file is a concept of the baseline layout,
 * and a reviewer signed off a unit in every tenth file of the older snapshot.
 */
const UNITS = Number(process.env.UNIT_STORAGE_BENCH_UNITS ?? 0);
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
    headSha: String(version).repeat(40),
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
  await db.delete(pullRequests).where(eq(pullRequests.id, pullRequestId));
  await db.delete(users).where(eq(users.id, ownerId));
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
    const older = await seedSnapshot(1, () => false);
    const newer = await seedSnapshot(2, (unit) => unit % 10 === 3);
    await insertInBatches(
      older.unitIds.filter((_, unit) => unit % (UNITS_PER_FILE * 10) === 1),
      (batch) =>
        db.insert(signOffs).values(
          batch.map((unitId) => ({
            unitId,
            userId: ownerId,
            semanticHash: "0".padEnd(64, "a"),
          })),
        ),
    );
    report(`units ${UNITS} a snapshot, two snapshots`);

    const slices: UnitStorageBackfillSlice[] = [];
    const startedAt = performance.now();
    const sweep = await backfillUnitStorage(db, Date.now() + 1_800_000, {
      phases: ["units"],
      idleRatio: 0,
      observe: (slice) => slices.push(slice),
    });
    const total = Math.round(performance.now() - startedAt);
    expect(sweep).toMatchObject({ snapshots: 2, more: false, setAside: 0 });
    report(
      `backfill: ${total} ms in ${slices.length} transactions, ${sweep.versions} versions`,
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
    for (const { snapshotId } of [newer, older]) {
      const ownSlices = slices.filter(
        (slice) => slice.snapshotId === snapshotId,
      );
      report(
        `  snapshot ${snapshotId === newer.snapshotId ? "newer" : "older"}: ${ownSlices.length} transactions, ${Math.round(ownSlices.reduce((sum, { milliseconds }) => sum + milliseconds, 0))} ms`,
      );
    }

    const verifiedAt = performance.now();
    const verification = await verifyUnitStorage(db, {
      snapshotIds: [newer.snapshotId, older.snapshotId],
      deadline: Date.now() + 600_000,
    });
    report(
      `verify: ${Math.round(performance.now() - verifiedAt)} ms for ${verification.units} units, mismatches ${JSON.stringify(verification.mismatches)}`,
    );
    expect(verification).toMatchObject({
      snapshots: 2,
      mismatches: {},
      complete: true,
    });
  }, 1_800_000);
});
