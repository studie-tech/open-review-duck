import { randomUUID } from "node:crypto";
import { appendFileSync, readFileSync } from "node:fs";
import { eq, sql } from "drizzle-orm";
import { afterAll, describe, expect, it } from "vitest";
import {
  providerConnections,
  pullRequests,
  repositories,
  reviewSnapshotDependencyGraphs,
  reviewSnapshots,
  reviewUnitDependencies,
  reviewUnits,
  users,
  workspaces,
} from "@/drizzle/schema";
import { db } from "~/server/db";
import { selectByIdsInChunks } from "~/server/db/select-in-chunks";
import {
  backfillUnitStorage,
  UNIT_STORAGE_GRAPH_SWEEP_MILLISECONDS,
  type UnitStorageBackfillSlice,
} from "~/server/sync/unit-storage-backfill";
import {
  persistSnapshotDependencyGraph,
  readSnapshotDependencyGraph,
  snapshotDependencies,
} from "./unit-dependencies";
import {
  buildSnapshotDependencyGraph,
  decodeUnitDependencyGraph,
  encodeUnitDependencyGraph,
  reverseUnitDependencyGraph,
} from "./unit-dependency-graph";

/**
 * Compares storing and reading one repository snapshot's unit dependencies an
 * edge a row against one encoded graph. It only runs when asked for:
 *
 *   UNIT_DEPENDENCY_BENCH_UNITS=46239 UNIT_DEPENDENCY_BENCH_DEGREE=21 \
 *   UNIT_DEPENDENCY_BENCH_REPORT=/tmp/unit-dependencies.txt \
 *     pnpm test:integration src/server/review/unit-dependencies.bench.integration.test.ts
 *
 * The drawn graph gives most edges to units in the same file or in files
 * reviewed shortly before, and the rest to a few widely used units, the shape
 * analysis produces. `UNIT_DEPENDENCY_BENCH_GRAPH` instead names a JSON file
 * `{ "adjacency": number[][] }` of a real graph in review order.
 */
const UNITS = Number(process.env.UNIT_DEPENDENCY_BENCH_UNITS ?? 0);
const DEGREE = Number(process.env.UNIT_DEPENDENCY_BENCH_DEGREE ?? 21);
const GRAPH_FILE = process.env.UNIT_DEPENDENCY_BENCH_GRAPH;
const REPORT = process.env.UNIT_DEPENDENCY_BENCH_REPORT;

/** Prints one measurement, and appends it to the report file when one is named. */
function report(line: string) {
  console.log(line);
  if (REPORT) appendFileSync(REPORT, `${line}\n`);
}

/** Times an operation in milliseconds. */
async function timed<T>(operation: () => Promise<T> | T) {
  const startedAt = performance.now();
  const value = await operation();
  return { value, ms: Math.round(performance.now() - startedAt) };
}

/** Draws a dependency graph in review order with the locality analysis gives. */
function drawAdjacency(unitCount: number, degree: number) {
  let state = 42;
  /** Returns the next draw in [0, 1). */
  const next = () => {
    state = (Math.imul(state, 1_103_515_245) + 12_345) >>> 0;
    return state / 4_294_967_296;
  };
  const unitsPerFile = 10;
  return Array.from({ length: unitCount }, (_, unit) => {
    const file = Math.floor(unit / unitsPerFile);
    const targets = new Set<number>();
    const wanted = Math.round(degree * (0.3 + 1.4 * next()));
    while (targets.size < wanted) {
      const roll = next();
      const target =
        roll < 0.3
          ? file * unitsPerFile + Math.floor(next() * unitsPerFile)
          : roll < 0.8
            ? Math.max(0, file - 1 - Math.floor(next() * next() * file)) *
                unitsPerFile +
              Math.floor(next() * unitsPerFile)
            : Math.floor(unitCount * next() ** 3);
      if (target < unitCount) targets.add(target);
    }
    return [...targets];
  });
}

const ownerId = `unit-dependency-bench-${randomUUID()}`;
const snapshotId = randomUUID();

afterAll(async () => {
  if (UNITS === 0 && !GRAPH_FILE) return;
  await db.delete(reviewSnapshots).where(eq(reviewSnapshots.id, snapshotId));
  await db.delete(users).where(eq(users.id, ownerId));
});

describe.skipIf(UNITS === 0 && !GRAPH_FILE)("unit dependency storage", () => {
  it("stores and reads a repository snapshot's dependencies", async () => {
    const adjacency: number[][] = GRAPH_FILE
      ? JSON.parse(readFileSync(GRAPH_FILE, "utf8")).adjacency
      : drawAdjacency(UNITS, DEGREE);
    const workspaceId = randomUUID();
    const connectionId = randomUUID();
    const repositoryId = randomUUID();
    const pullRequestId = randomUUID();
    await db.insert(users).values({ id: ownerId });
    await db.insert(workspaces).values({
      id: workspaceId,
      ownerId,
      name: "Unit dependency bench",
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
    await db.insert(reviewSnapshots).values({
      id: snapshotId,
      pullRequestId,
      headSha: "a".repeat(40),
      baseSha: "a".repeat(40),
      version: 1,
    });
    const units: { id: string; reviewOrder: number; stableKey: string }[] = [];
    for (let offset = 0; offset < adjacency.length; offset += 2_000) {
      units.push(
        ...(await db
          .insert(reviewUnits)
          .values(
            adjacency.slice(offset, offset + 2_000).map((_, index) => ({
              snapshotId,
              stableKey: `unit-${offset + index}`,
              path: `src/file-${Math.floor((offset + index) / 10)}.ts`,
              language: "typescript",
              kind: "function" as const,
              name: `unit${offset + index}`,
              startLine: 1,
              endLine: 2,
              contentHash: "0".repeat(64),
              semanticHash: "0".repeat(64),
              reviewOrder: offset + index,
            })),
          )
          .returning({
            id: reviewUnits.id,
            reviewOrder: reviewUnits.reviewOrder,
            stableKey: reviewUnits.stableKey,
          })),
      );
    }
    const idOf = new Map(units.map(({ id, reviewOrder }) => [reviewOrder, id]));
    const dependencyIds = new Map(
      adjacency.map((targets, node) => [
        idOf.get(node) ?? "",
        targets.map((target) => idOf.get(target) ?? ""),
      ]),
    );
    const edgeCount = adjacency.reduce(
      (total, targets) => total + new Set(targets).size,
      0,
    );
    report(`units ${units.length}, edges ${edgeCount}`);

    const built = await timed(() =>
      buildSnapshotDependencyGraph(units, (unit) => dependencyIds.get(unit.id)),
    );
    const encoded = await timed(() =>
      encodeUnitDependencyGraph(built.value.graph),
    );
    const decoded = await timed(() => decodeUnitDependencyGraph(encoded.value));
    const reversed = await timed(() =>
      reverseUnitDependencyGraph(decoded.value),
    );
    report(
      `graph: build ${built.ms} ms, encode ${encoded.ms} ms, ${encoded.value.length} bytes (${(encoded.value.length / edgeCount).toFixed(2)} bytes an edge), decode ${decoded.ms} ms, reverse ${reversed.ms} ms`,
    );

    const rowInsert = await timed(() =>
      db.transaction(async (tx) => {
        const rows = [...dependencyIds].flatMap(([unitId, targets]) =>
          [...new Set(targets)].map((dependencyId) => ({
            unitId,
            dependencyId,
          })),
        );
        for (let offset = 0; offset < rows.length; offset += 1_000) {
          await tx
            .insert(reviewUnitDependencies)
            .values(rows.slice(offset, offset + 1_000));
        }
      }),
    );
    const graphInsert = await timed(() =>
      db.transaction((tx) =>
        persistSnapshotDependencyGraph(tx, snapshotId, units, (unit) =>
          dependencyIds.get(unit.id),
        ),
      ),
    );
    report(
      `write: per-edge rows ${rowInsert.ms} ms in ${Math.ceil(edgeCount / 1_000)} inserts; graph ${graphInsert.ms} ms in one insert (build and encode included)`,
    );

    await db.execute(
      sql`vacuum analyze open_review_duck_review_unit_dependency`,
    );
    await db.execute(
      sql`vacuum analyze open_review_duck_review_snapshot_dependency_graph`,
    );
    const [sizes] = (
      await db.execute<{ rows: string; graph: string; stored: string }>(sql`
        select pg_total_relation_size('open_review_duck_review_unit_dependency') as rows,
               pg_total_relation_size('open_review_duck_review_snapshot_dependency_graph') as graph,
               (select pg_column_size(graph) from open_review_duck_review_snapshot_dependency_graph
                 where "snapshotId" = ${snapshotId}) as stored`)
    ).rows;
    report(
      `size: per-edge table with indexes ${sizes?.rows} bytes; graph table ${sizes?.graph} bytes, this graph ${sizes?.stored} bytes`,
    );

    const rowReadByIds = await timed(() =>
      selectByIdsInChunks(
        units.map(({ id }) => id),
        (chunk) =>
          db
            .select({
              unitId: reviewUnitDependencies.unitId,
              dependencyId: reviewUnitDependencies.dependencyId,
            })
            .from(reviewUnitDependencies)
            .where(sql`${reviewUnitDependencies.unitId} in ${chunk}`),
      ),
    );
    const rowRead = await timed(() =>
      snapshotDependencies(db, snapshotId, units, null),
    );
    const graphRead = await timed(() =>
      readSnapshotDependencyGraph(db, snapshotId),
    );
    const cachedRead = await timed(() =>
      readSnapshotDependencyGraph(db, snapshotId),
    );
    const viewed = await timed(() =>
      snapshotDependencies(db, snapshotId, units, graphRead.value),
    );
    const allLists = await timed(() => {
      let total = 0;
      for (const { id } of units) {
        total += viewed.value.dependenciesOf(id).length;
      }
      return total;
    });
    expect(allLists.value).toBe(edgeCount);
    expect(rowReadByIds.value).toHaveLength(edgeCount);
    expect([...rowRead.value.edges()]).toEqual([...viewed.value.edges()]);
    report(
      `read: per-edge rows by unit id ${rowReadByIds.ms} ms, by snapshot join ${rowRead.ms} ms; graph ${graphRead.ms} ms (fetch and decode), cached ${cachedRead.ms} ms, numbering ${viewed.ms} ms, every unit's list ${allLists.ms} ms`,
    );

    const graphDelete = await timed(() =>
      db
        .delete(reviewSnapshotDependencyGraphs)
        .where(eq(reviewSnapshotDependencyGraphs.snapshotId, snapshotId)),
    );
    /**
     * Stores the graph again through the backfill's graph phase, and reports
     * the transactions it took by step.
     */
    const backfillGraph = async (label: string, options: object) => {
      await db
        .delete(reviewSnapshotDependencyGraphs)
        .where(eq(reviewSnapshotDependencyGraphs.snapshotId, snapshotId));
      const slices: UnitStorageBackfillSlice[] = [];
      const run = await timed(() =>
        backfillUnitStorage(
          db,
          Date.now() + UNIT_STORAGE_GRAPH_SWEEP_MILLISECONDS,
          {
            phases: ["graphs"],
            pullRequestIds: [pullRequestId],
            observe: (slice) => {
              slices.push(slice);
            },
            ...options,
          },
        ),
      );
      expect(run.value).toMatchObject({ graphs: 1, more: false });
      const busy = slices.reduce(
        (sum, { milliseconds }) => sum + milliseconds,
        0,
      );
      const longest = Math.max(
        ...slices.map(({ milliseconds }) => milliseconds),
      );
      const steps = [...new Set(slices.map(({ step }) => step))].map((step) => {
        const of = slices.filter((slice) => slice.step === step);
        return `${step} ${of.length} in ${Math.round(of.reduce((sum, { milliseconds }) => sum + milliseconds, 0))} ms`;
      });
      report(
        `backfill ${label}: ${run.ms} ms in all, ${Math.round(busy)} ms in ${slices.length} transactions (${steps.join(", ")}), the longest ${Math.round(longest)} ms`,
      );
    };
    await backfillGraph("without pauses", { idleRatio: 0 });
    await backfillGraph("as a graph sweep runs it", {});
    const [backfilled] = await db
      .select()
      .from(reviewSnapshotDependencyGraphs)
      .where(eq(reviewSnapshotDependencyGraphs.snapshotId, snapshotId));
    expect(backfilled?.edgeCount).toBe(edgeCount);
    expect(Buffer.from(backfilled?.graph ?? [])).toEqual(
      Buffer.from(encoded.value),
    );

    const rowDelete = await timed(() =>
      db.execute(sql`
        delete from open_review_duck_review_unit_dependency
         where "unitId" in (
           select id from open_review_duck_review_unit
            where "snapshotId" = ${snapshotId})`),
    );
    report(
      `delete: per-edge rows ${rowDelete.ms} ms; graph ${graphDelete.ms} ms`,
    );
  });
});
