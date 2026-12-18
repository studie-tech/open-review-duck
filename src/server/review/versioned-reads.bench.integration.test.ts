import { randomBytes, randomUUID } from "node:crypto";
import { appendFileSync } from "node:fs";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  providerConnections,
  pullRequests,
  repositories,
  repositoryBranchMonitors,
  reviewConceptLayouts,
  reviewConcepts,
  reviewSnapshots,
  reviewUnitVersions,
  signOffs,
  snapshotFiles,
  users,
  workspaceMembers,
  workspaces,
} from "@/drizzle/schema";
import { REPOSITORY_SYNC_PROGRESS } from "~/lib/repository-sync-progress";
import { reviewRouter } from "~/server/api/routers/review";
import { createCallerFactory } from "~/server/api/trpc";
import { db } from "~/server/db";
import { UNIT_FLAGS } from "~/server/sync/persist-snapshot-analysis";
import {
  deleteReviewSnapshot,
  type SnapshotDeletionStep,
} from "~/server/sync/snapshot-deletion";
import { persistSnapshotDependencyGraph } from "./unit-dependencies";

/**
 * Times the reader's index, one file of the reader and the review workspace
 * on a repository-sized pull request. It only runs when asked for:
 *
 *   VERSIONED_READS_BENCH_UNITS=46239 \
 *   VERSIONED_READS_BENCH_REPORT=/tmp/versioned-reads.txt \
 *     pnpm test:integration src/server/review/versioned-reads.bench.integration.test.ts
 *
 * The pull request has two revisions with ten units a file. The second
 * changes one unit in twenty, and lists the first revision's version of every
 * other unit. The reviewer signed off a third of the first revision's units.
 * The second revision groups each file's units into one concept, and a
 * reviewer who has not signed off yet signs off one concept, which locks the
 * grouping for them, before the workspace is read again.
 *
 * It also times the publication of a monitored branch of the same size: a
 * first revision, and a second that changes one unit in twenty after the
 * reviewer signed off a third of the first one's units. Publication is the
 * transaction that writes the analyzed revision, which starts once the sync
 * reports it is saving; the write-ahead log it writes is what it costs the
 * database.
 */
const UNITS = Number(process.env.VERSIONED_READS_BENCH_UNITS ?? 0);
const RUNS = Number(process.env.VERSIONED_READS_BENCH_RUNS ?? 7);
const REPORT = process.env.VERSIONED_READS_BENCH_REPORT;
const UNITS_PER_FILE = 10;
const BATCH = 2_000;

/** Prints one measurement, and appends it to the report file when one is named. */
function report(line: string) {
  console.log(line);
  if (REPORT) appendFileSync(REPORT, `${line}\n`);
}

/** Times an operation in milliseconds. */
async function timed<T>(operation: () => Promise<T>) {
  const startedAt = performance.now();
  const value = await operation();
  return { value, ms: performance.now() - startedAt };
}

/** Picks the middle of some measurements. */
function median(values: number[]) {
  const sorted = [...values].sort((left, right) => left - right);
  return sorted[Math.floor(sorted.length / 2)] ?? 0;
}

const branch = vi.hoisted(() => ({
  sha: "",
  files: new Map<string, string>(),
}));

vi.mock("~/server/providers/credentials", () => ({
  providerForConnection: async () => ({
    getBranch: async () => ({
      sha: branch.sha,
      webUrl: "https://github.com/bench/monorepo/tree/main",
    }),
    listRepositoryFiles: async () => [...branch.files.keys()],
    getFileContent: async (_repository: string, path: string) =>
      branch.files.get(path),
  }),
}));
vi.mock("~/server/deployment", () => ({ isLocalDeployment: () => true }));

const { syncRepositoryBranch } = await import("~/server/repo-reviews/sync");

const fixture = {
  ownerId: `versioned-reads-bench-${randomUUID()}`,
  workspaceId: randomUUID(),
  connectionId: randomUUID(),
  repositoryId: randomUUID(),
  pullRequestId: randomUUID(),
};

/** Version ids by the code they hold, so revisions share unchanged code. */
const versionIdsByCode = new Map<string, string>();

/**
 * Writes one revision of the pull request as publication does: the versions
 * of the code it does not share with an earlier revision, its files listing
 * every unit, one concept a file, and its dependency graph.
 */
async function writeRevision(
  version: number,
  changed: (unit: number) => boolean,
) {
  const snapshotId = randomUUID();
  const fileCount = Math.ceil(UNITS / UNITS_PER_FILE);
  const unitNumbers = Array.from({ length: UNITS }, (_, unit) => unit);
  const [snapshot] = await db
    .insert(reviewSnapshots)
    .values({
      id: snapshotId,
      pullRequestId: fixture.pullRequestId,
      headSha: `${version}`.repeat(40),
      baseSha: "0".repeat(40),
      version,
      reviewableUnitCount: UNITS,
      changedUnitCount:
        version > 1 ? unitNumbers.filter((unit) => changed(unit)).length : 0,
      reviewableFileCount: fileCount,
      createdAt: new Date(Date.UTC(2026, 0, version)),
    })
    .returning({ analysisVersion: reviewSnapshots.analysisVersion });
  if (!snapshot) throw new Error("The bench snapshot was not written");
  const units: { id: string; reviewOrder: number; stableKey: string }[] = [];
  for (let offset = 0; offset < UNITS; offset += BATCH) {
    const added: (typeof reviewUnitVersions.$inferInsert)[] = [];
    for (const unit of unitNumbers.slice(offset, offset + BATCH)) {
      const file = Math.floor(unit / UNITS_PER_FILE);
      const hash = (changed(unit) ? "2" : "1").repeat(64);
      const stableKey = `src/file-${file}.ts:function:unit${unit}`;
      const code = `${stableKey}\u0000${hash}`;
      let id = versionIdsByCode.get(code);
      if (!id) {
        id = randomUUID();
        versionIdsByCode.set(code, id);
        const line = (unit % UNITS_PER_FILE) * 10 + 1;
        added.push({
          id,
          pullRequestId: fixture.pullRequestId,
          payloadDigest: randomBytes(32),
          analysisVersion: snapshot.analysisVersion,
          stableKey,
          path: `src/file-${file}.ts`,
          language: "typescript",
          kind: "function",
          name: `unit${unit}`,
          startLine: line,
          endLine: line + 8,
          startByte: 0,
          endByte: 0,
          contentHash: hash,
          semanticHash: hash,
          changeType: "modified",
          complexity: 1,
          changedLineCount: 4,
        });
      }
      units.push({ id, reviewOrder: unit, stableKey });
    }
    if (added.length > 0) await db.insert(reviewUnitVersions).values(added);
  }
  const ids = units.map(({ id }) => id);
  /** Lists the unit numbers one file holds, in review order. */
  const unitsOf = (file: number) =>
    unitNumbers.slice(file * UNITS_PER_FILE, (file + 1) * UNITS_PER_FILE);
  for (let offset = 0; offset < fileCount; offset += BATCH) {
    await db.insert(snapshotFiles).values(
      Array.from(
        { length: Math.min(BATCH, fileCount - offset) },
        (_, index) => {
          const file = offset + index;
          const members = unitsOf(file);
          return {
            snapshotId,
            path: `src/file-${file}.ts`,
            language: "typescript",
            changeType: "modified" as const,
            unitIds: members.map((unit) => ids[unit] ?? ""),
            unitReviewOrders: members,
            unitDepths: members.map(() => 0),
            unitFlags: members.map((unit) =>
              version > 1
                ? UNIT_FLAGS.existedBefore |
                  (changed(unit) ? UNIT_FLAGS.requiresReReview : 0)
                : 0,
            ),
          };
        },
      ),
    );
  }
  const [layout] = await db
    .insert(reviewConceptLayouts)
    .values({ snapshotId, source: "deterministic" })
    .returning({ id: reviewConceptLayouts.id });
  if (!layout) throw new Error("The bench layout was not written");
  for (let offset = 0; offset < fileCount; offset += BATCH) {
    await db.insert(reviewConcepts).values(
      Array.from(
        { length: Math.min(BATCH, fileCount - offset) },
        (_, index) => {
          const file = offset + index;
          return {
            layoutId: layout.id,
            stableKey: `concept:file-${file}`,
            title: `src/file-${file}.ts`,
            reviewOrder: file,
            changedLineCount: 4 * UNITS_PER_FILE,
            fileCount: 1,
            memberUnitIds: unitsOf(file).map((unit) => ids[unit] ?? ""),
          };
        },
      ),
    );
  }
  await db.transaction((tx) =>
    persistSnapshotDependencyGraph(tx, snapshotId, units, (unit) =>
      [1, 2, 7].flatMap((step) => {
        const target = ids[unit.reviewOrder - step];
        return target ? [target] : [];
      }),
    ),
  );
  return { snapshotId, ids };
}

/** A reviewer who has not signed off yet. */
const lockingReviewer = `${fixture.ownerId}-locking`;

/** The monitored branch whose publication is timed. */
const publication = {
  pullRequestId: randomUUID(),
  monitorId: randomUUID(),
};

beforeAll(async () => {
  if (UNITS === 0) return;
  await db.insert(users).values({ id: fixture.ownerId });
  await db.insert(workspaces).values({
    id: fixture.workspaceId,
    ownerId: fixture.ownerId,
    name: "Versioned reads bench",
    slug: `bench-${fixture.workspaceId}`,
  });
  await db.insert(workspaceMembers).values({
    workspaceId: fixture.workspaceId,
    userId: fixture.ownerId,
    role: "owner",
  });
  await db.insert(users).values({ id: lockingReviewer });
  await db.insert(workspaceMembers).values({
    workspaceId: fixture.workspaceId,
    userId: lockingReviewer,
    role: "member",
  });
  await db.insert(providerConnections).values({
    id: fixture.connectionId,
    workspaceId: fixture.workspaceId,
    provider: "github",
    externalAccountId: `bench-${fixture.workspaceId}`,
    displayName: "Bench",
  });
  await db.insert(repositories).values({
    id: fixture.repositoryId,
    workspaceId: fixture.workspaceId,
    connectionId: fixture.connectionId,
    externalId: `bench-${fixture.workspaceId}`,
    owner: "bench",
    name: "monorepo",
    defaultBranch: "main",
    webUrl: "https://github.com/bench/monorepo",
  });
});

afterAll(async () => {
  if (UNITS === 0) return;
  // One cascade over every row of two revisions outlasts the query timeout,
  // so each snapshot is deleted a step at a time first.
  for (const pullRequestId of [
    fixture.pullRequestId,
    publication.pullRequestId,
  ]) {
    const snapshots = await db
      .select({ id: reviewSnapshots.id })
      .from(reviewSnapshots)
      .where(eq(reviewSnapshots.pullRequestId, pullRequestId));
    /** Runs each deletion step in its own transaction. */
    const step: SnapshotDeletionStep = (work) => db.transaction(work);
    for (const { id } of snapshots) await deleteReviewSnapshot(step, id);
    await db.delete(pullRequests).where(eq(pullRequests.id, pullRequestId));
  }
  for (const userId of [fixture.ownerId, lockingReviewer]) {
    await db.delete(users).where(eq(users.id, userId));
  }
}, 600_000);

describe.skipIf(UNITS === 0)("reading a large pull request", () => {
  it("reads the reader index, a file and the workspace", async () => {
    await db.insert(pullRequests).values({
      id: fixture.pullRequestId,
      repositoryId: fixture.repositoryId,
      externalId: `bench-${fixture.workspaceId}`,
      number: 1,
      title: "Bench",
      authorLogin: "bench",
      sourceBranch: "feature",
      targetBranch: "main",
      headSha: "2".repeat(40),
      baseSha: "0".repeat(40),
      webUrl: "https://github.com/bench/monorepo/pull/1",
    });

    /** Tells whether the second revision changes this unit. */
    const changed = (unit: number) => unit % 20 === 7;
    const first = await writeRevision(1, () => false);
    const second = await writeRevision(2, changed);
    /** Tells whether the reviewer signed this unit off. */
    const signed = (unit: number) => unit % 3 === 0;
    const signOffRows = first.ids.flatMap((unitVersionId, unit) =>
      signed(unit)
        ? [
            {
              unitVersionId,
              semanticHash: "1".repeat(64),
              pullRequestId: fixture.pullRequestId,
              stableKey: `src/file-${Math.floor(unit / UNITS_PER_FILE)}.ts:function:unit${unit}`,
              userId: fixture.ownerId,
              durationSeconds: 10,
              signedOffAt: new Date(Date.UTC(2026, 0, 1, 12)),
            },
          ]
        : [],
    );
    for (let offset = 0; offset < signOffRows.length; offset += BATCH) {
      await db
        .insert(signOffs)
        .values(signOffRows.slice(offset, offset + BATCH));
    }
    for (const table of [
      "review_unit_version",
      "snapshot_file",
      "sign_off",
      "review_snapshot",
      "review_concept_layout",
      "review_concept",
    ]) {
      await db.execute(sql.raw(`vacuum analyze open_review_duck_${table}`));
    }
    report(
      `pull request: ${UNITS} units a revision in ${Math.ceil(UNITS / UNITS_PER_FILE)} files, two revisions sharing ${second.ids.filter((id, unit) => id === first.ids[unit]).length} versions, ${signOffRows.length} sign-offs`,
    );

    const caller = createCallerFactory(reviewRouter)({
      db,
      auth: { userId: fixture.ownerId, has: () => true },
      headers: new Headers(),
    });
    const input = { pullRequestId: fixture.pullRequestId };
    const path = `src/file-${Math.floor(UNITS / UNITS_PER_FILE / 2)}.ts`;
    const operations: Record<string, () => Promise<unknown>> = {
      readerIndex: () => caller.readerIndex(input),
      readerFile: () =>
        caller.readerFile({ ...input, snapshotId: second.snapshotId, path }),
      workspace: () => caller.workspace(input),
    };
    const results = new Map<string, unknown>();
    for (const [name, operation] of Object.entries(operations)) {
      await operation();
      const times: number[] = [];
      let value: unknown;
      for (let run = 0; run < RUNS; run++) {
        const measured = await timed(operation);
        times.push(measured.ms);
        value = measured.value;
      }
      results.set(name, value);
      report(
        `${name}: median ${Math.round(median(times))} ms, fastest ${Math.round(Math.min(...times))} ms over ${RUNS} runs`,
      );
    }

    {
      const reviewer = createCallerFactory(reviewRouter)({
        db,
        auth: { userId: lockingReviewer, has: () => true },
        headers: new Headers(),
      });
      const before = await reviewer.workspace(input);
      const layout = before.conceptLayout;
      const concept = before.concepts[0];
      if (!layout || !concept) throw new Error("expected a concept layout");
      const locked = await timed(() =>
        reviewer.signOffConcept({
          layoutId: layout.id,
          layoutVersion: layout.version,
          conceptId: concept.id,
          durationSeconds: concept.memberIds.length,
        }),
      );
      const [personal] = await db
        .select({ id: reviewConceptLayouts.id })
        .from(reviewConceptLayouts)
        .where(
          and(
            eq(reviewConceptLayouts.snapshotId, second.snapshotId),
            eq(reviewConceptLayouts.userId, lockingReviewer),
          ),
        );
      if (!personal) throw new Error("expected a personal layout");
      const [copied] = await db
        .select({ concepts: sql<number>`count(*)::int` })
        .from(reviewConcepts)
        .where(eq(reviewConcepts.layoutId, personal.id));
      report(
        `first concept sign-off: ${Math.round(locked.ms)} ms, personal layout holds ${copied?.concepts ?? 0} concepts of its own`,
      );
      await reviewer.workspace(input);
      const times: number[] = [];
      let after: Awaited<ReturnType<typeof reviewer.workspace>> | undefined;
      for (let run = 0; run < RUNS; run++) {
        const measured = await timed(() => reviewer.workspace(input));
        times.push(measured.ms);
        after = measured.value;
      }
      expect(after?.conceptLayout?.locked).toBe(true);
      expect(after?.concepts.length).toBe(before.concepts.length);
      report(
        `workspace with a locked personal layout: median ${Math.round(median(times))} ms, fastest ${Math.round(Math.min(...times))} ms over ${RUNS} runs`,
      );
    }

    // The workspace reads every unit the reviewer signed off and the
    // revision did not change as signed off, and every changed one as changed.
    const workspace = results.get("workspace") as Awaited<
      ReturnType<typeof caller.workspace>
    >;
    const tally = new Map<string, number>();
    for (const { status } of workspace.units) {
      tally.set(status, (tally.get(status) ?? 0) + 1);
    }
    const units = Array.from({ length: UNITS }, (_, unit) => unit);
    expect(tally.get("signed_off") ?? 0).toBe(
      units.filter((unit) => signed(unit) && !changed(unit)).length,
    );
    expect(tally.get("changed") ?? 0).toBe(
      units.filter((unit) => signed(unit) && changed(unit)).length,
    );
    report(
      `workspace states: ${JSON.stringify(Object.fromEntries([...tally].sort()))}`,
    );
  }, 3_600_000);
});

/** Writes one file of the monitored branch, with ten functions. */
function branchModule(file: number, changed: (unit: number) => boolean) {
  const lines: string[] = [];
  for (let index = 0; index < UNITS_PER_FILE; index += 1) {
    const unit = file * UNITS_PER_FILE + index;
    lines.push(
      `export function unit${unit}(value: number) {`,
      `  const scaled = value * ${index + 2};`,
      `  return scaled + ${changed(unit) ? 2 : 1};`,
      "}",
      "",
    );
  }
  return lines.join("\n");
}

/** Points the provider at one revision of the monitored branch. */
function writeBranch(revision: number, changed: (unit: number) => boolean) {
  branch.sha = `b${revision}`.padEnd(40, "0");
  branch.files = new Map(
    Array.from({ length: Math.ceil(UNITS / UNITS_PER_FILE) }, (_, file) => [
      `src/file-${file}.ts`,
      branchModule(file, changed),
    ]),
  );
}

/** Reads where the write-ahead log is being written. */
async function walPosition() {
  const { rows } = await db.execute<{ position: string }>(
    sql`select pg_current_wal_insert_lsn()::text as position`,
  );
  return rows[0]?.position ?? "0/0";
}

/** Reads how many bytes of write-ahead log were written since a position. */
async function walSince(position: string) {
  const { rows } = await db.execute<{ bytes: string }>(
    sql`select pg_wal_lsn_diff(pg_current_wal_insert_lsn(), ${position}::pg_lsn)::text as bytes`,
  );
  return Number(rows[0]?.bytes ?? 0);
}

/**
 * Synchronizes the monitored branch and times its publication, from the
 * moment it reports that it is saving until it returns.
 */
async function timedPublication(label: string) {
  const startedAt = performance.now();
  let savingAt = startedAt;
  let walAtSaving = await walPosition();
  const result = await syncRepositoryBranch(db, publication.monitorId, {
    onProgress: async (progress) => {
      if (progress !== REPOSITORY_SYNC_PROGRESS.saving) return;
      walAtSaving = await walPosition();
      savingAt = performance.now();
    },
  });
  const endedAt = performance.now();
  const wal = await walSince(walAtSaving);
  const [stored] = await db
    .select({
      unitStorage: reviewSnapshots.unitStorage,
      versions: sql<number>`(select coalesce(sum(cardinality(${snapshotFiles.unitIds})), 0)::int from ${snapshotFiles} where ${eq(snapshotFiles.snapshotId, reviewSnapshots.id)})`,
    })
    .from(reviewSnapshots)
    .where(eq(reviewSnapshots.id, result.snapshotId));
  report(
    `publish ${label}: ${Math.round(endedAt - savingAt)} ms publication, ${Math.round(endedAt - startedAt)} ms whole sync, ${(wal / 1024 / 1024).toFixed(1)} MB write-ahead log; unitStorage ${stored?.unitStorage}, ${stored?.versions} members`,
  );
  return result;
}

describe.skipIf(UNITS === 0)("publishing a large branch", () => {
  it("times a first revision and one over a reviewer's sign-offs", {
    timeout: 3_600_000,
  }, async () => {
    await db.insert(pullRequests).values({
      id: publication.pullRequestId,
      repositoryId: fixture.repositoryId,
      externalId: `repository-branch:${publication.monitorId}`,
      number: 0,
      title: "Bench branch",
      authorLogin: "bench",
      sourceBranch: "main",
      targetBranch: "main",
      headSha: "0".repeat(40),
      baseSha: "0".repeat(40),
      webUrl: "https://github.com/bench/monorepo/tree/main",
    });
    await db.insert(repositoryBranchMonitors).values({
      id: publication.monitorId,
      workspaceId: fixture.workspaceId,
      repositoryId: fixture.repositoryId,
      pullRequestId: publication.pullRequestId,
      branch: "main",
      createdBy: fixture.ownerId,
    });

    writeBranch(1, () => false);
    const first = await timedPublication("first revision");
    expect(first.snapshotCreated).toBe(true);
    // A third of the units are signed off.
    await db.execute(sql`
      insert into ${signOffs} ("userId", "semanticHash", "pullRequestId", "stableKey", "unitVersionId", "durationSeconds")
      select ${fixture.ownerId}, version."semanticHash", version."pullRequestId",
        version."stableKey", version.id, 10
      from ${snapshotFiles} file
      cross join lateral unnest(file."unitIds") as listed(id)
      join ${reviewUnitVersions} version on version.id = listed.id
      where file."snapshotId" = ${first.snapshotId} and version.kind <> 'file'
        and abs(hashtext(version."stableKey")) % 3 = 0`);
    await db.execute(sql.raw("vacuum analyze open_review_duck_sign_off"));

    writeBranch(2, (unit) => unit % 20 === 7);
    const second = await timedPublication("second revision");
    expect(second.snapshotCreated).toBe(true);
  });
});
