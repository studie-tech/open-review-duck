/**
 * Stores a dependency graph for every snapshot that only has per-edge
 * `review_unit_dependency` rows, one snapshot at a time.
 *
 *   MIGRATION_DATABASE_URL=… node scripts/backfill-unit-dependency-graphs.ts \
 *     [--dry-run] [--limit <snapshots>] [--pause-ms <milliseconds>]
 *
 * Newest snapshots go first, since those are the ones still read. Each
 * snapshot is one read of its units, one read of its edges and one insert.
 * After each the run pauses at least as long as that snapshot took, and never
 * less than `--pause-ms` (250 by default), so it keeps the database busy at
 * most half the time and leaves the rest to the application. The per-edge rows
 * stay where they are. Rerunning resumes where a run stopped, and
 * a snapshot whose edges cannot all be numbered is reported and left to the
 * per-edge rows.
 */
import { parseArgs } from "node:util";
import pg from "pg";

type GraphModule = typeof import("../src/server/review/unit-dependency-graph");

// Node runs this file and the graph module by stripping their types; the
// module is loaded by URL because a literal `.ts` specifier is not one the
// application's TypeScript settings accept.
const graphModule: GraphModule = await import(
  new URL("../src/server/review/unit-dependency-graph.ts", import.meta.url).href
);

const { values: options } = parseArgs({
  options: {
    "dry-run": { type: "boolean", default: false },
    limit: { type: "string" },
    "pause-ms": { type: "string", default: "250" },
  },
});
const dryRun = options["dry-run"];
const limit =
  options.limit === undefined
    ? Number.POSITIVE_INFINITY
    : Number(options.limit);
const pauseMilliseconds = Number(options["pause-ms"]);
if (!(limit > 0) || !(pauseMilliseconds >= 0)) {
  throw new Error("--limit must be positive and --pause-ms not negative");
}

const connectionString =
  process.env.MIGRATION_DATABASE_URL ?? process.env.DATABASE_URL;
if (!connectionString) {
  throw new Error("MIGRATION_DATABASE_URL or DATABASE_URL is required");
}
const url = new URL(connectionString);
if (url.searchParams.get("sslrootcert") === "system") {
  url.searchParams.delete("sslrootcert");
}

const client = new pg.Client({
  connectionString: url.toString(),
  connectionTimeoutMillis: 15_000,
});

/** One snapshot still to convert, in the order the run visits them. */
interface PendingSnapshot {
  id: string;
  createdAt: Date;
}

/**
 * Lists the next snapshots that have units but no graph, newest first, after
 * the last one visited. A snapshot left to its rows is passed, not retried.
 */
async function nextSnapshots(after: PendingSnapshot | undefined) {
  const result = await client.query<PendingSnapshot>(
    `select s.id, s."createdAt"
       from open_review_duck_review_snapshot s
      where not exists (
              select 1 from open_review_duck_review_snapshot_dependency_graph g
               where g."snapshotId" = s.id)
        and exists (
              select 1 from open_review_duck_review_unit u
               where u."snapshotId" = s.id)
        and ($1::timestamptz is null or (s."createdAt", s.id) < ($1, $2::uuid))
      order by s."createdAt" desc, s.id desc
      limit 20`,
    [after?.createdAt ?? null, after?.id ?? null],
  );
  return result.rows;
}

/** Converts one snapshot's per-edge rows into a stored graph. */
async function backfillSnapshot(snapshotId: string) {
  const startedAt = performance.now();
  const units = await client.query<{
    id: string;
    reviewOrder: number;
    stableKey: string;
  }>(
    `select id, "reviewOrder", "stableKey"
       from open_review_duck_review_unit
      where "snapshotId" = $1`,
    [snapshotId],
  );
  const edges = await client.query<{ unitId: string; dependencyId: string }>(
    `select d."unitId", d."dependencyId"
       from open_review_duck_review_unit_dependency d
       join open_review_duck_review_unit u on u.id = d."unitId"
      where u."snapshotId" = $1`,
    [snapshotId],
  );
  const dependencyIds = new Map<string, string[]>();
  for (const { unitId, dependencyId } of edges.rows) {
    const list = dependencyIds.get(unitId);
    if (list) list.push(dependencyId);
    else dependencyIds.set(unitId, [dependencyId]);
  }
  const { graph, skipped } = graphModule.buildSnapshotDependencyGraph(
    units.rows,
    (unit) => dependencyIds.get(unit.id),
  );
  const summary = `${snapshotId}: ${units.rows.length} units, ${edges.rows.length} edges`;
  if (skipped > 0 || graph.edgeCount !== edges.rows.length) {
    console.log(
      `${summary}; left to its rows: ${skipped} edges leave the snapshot`,
    );
    return "skipped";
  }
  const encoded = graphModule.encodeUnitDependencyGraph(graph);
  if (!dryRun) {
    try {
      await client.query(
        `insert into open_review_duck_review_snapshot_dependency_graph
           ("snapshotId", "unitCount", "edgeCount", graph)
         values ($1, $2, $3, $4)
         on conflict ("snapshotId") do nothing`,
        [snapshotId, graph.nodeCount, graph.edgeCount, Buffer.from(encoded)],
      );
    } catch (error) {
      // Retention may delete the snapshot between the reads and the insert.
      if ((error as { code?: string }).code !== "23503") throw error;
      console.log(`${summary}; deleted while converting`);
      return "skipped";
    }
  }
  console.log(
    `${summary}, ${encoded.length} bytes, ${Math.round(performance.now() - startedAt)} ms${dryRun ? " (dry run)" : ""}`,
  );
  return "converted";
}

await client.connect();
try {
  await client.query("set statement_timeout = '300s'");
  let converted = 0;
  let skipped = 0;
  let after: PendingSnapshot | undefined;
  visiting: while (converted + skipped < limit) {
    const batch = await nextSnapshots(after);
    if (batch.length === 0) break;
    for (const snapshot of batch) {
      if (converted + skipped >= limit) break visiting;
      after = snapshot;
      const startedAt = performance.now();
      if ((await backfillSnapshot(snapshot.id)) === "converted") converted += 1;
      else skipped += 1;
      const pause = Math.max(pauseMilliseconds, performance.now() - startedAt);
      await new Promise((resolve) => setTimeout(resolve, pause));
    }
  }
  console.log(
    `${dryRun ? "Would convert" : "Converted"} ${converted} snapshots; ${skipped} left to their rows.`,
  );
} finally {
  await client.end();
}
