import { and, eq } from "drizzle-orm";
import {
  reviewSnapshotDependencyGraphs,
  reviewUnitDependencies,
  reviewUnits,
} from "@/drizzle/schema";
import type { db as database } from "~/server/db";
import {
  buildSnapshotDependencyGraph,
  decodeUnitDependencyGraph,
  encodeUnitDependencyGraph,
  type SnapshotUnitDependencies,
  type SnapshotUnitPosition,
  snapshotUnitDependencies,
  snapshotUnitOrder,
  type UnitDependencyGraph,
} from "./unit-dependency-graph";

type Database = typeof database;
type Transaction = Parameters<Parameters<Database["transaction"]>[0]>[0];
type Reader = Database | Transaction;

/**
 * How many edges of decoded graphs this process keeps, about sixteen megabytes.
 *
 * A stored graph never changes, so the review workspace of a repository
 * snapshot reads and decodes its million edges once rather than on every load.
 */
const GRAPH_CACHE_EDGE_BUDGET = 4_000_000;
const graphCache = new Map<string, UnitDependencyGraph>();
let cachedEdgeCount = 0;

/** Keeps a decoded graph, dropping the least recently read beyond the budget. */
function cacheGraph(snapshotId: string, graph: UnitDependencyGraph) {
  if (graph.edgeCount > GRAPH_CACHE_EDGE_BUDGET) return;
  graphCache.set(snapshotId, graph);
  cachedEdgeCount += graph.edgeCount;
  for (const [key, cached] of graphCache) {
    if (cachedEdgeCount <= GRAPH_CACHE_EDGE_BUDGET) break;
    graphCache.delete(key);
    cachedEdgeCount -= cached.edgeCount;
  }
}

/**
 * Reads and decodes a snapshot's stored graph, or returns null for a snapshot
 * whose dependencies are still kept an edge a row.
 */
export async function readSnapshotDependencyGraph(
  db: Reader,
  snapshotId: string,
): Promise<UnitDependencyGraph | null> {
  const cached = graphCache.get(snapshotId);
  if (cached) {
    graphCache.delete(snapshotId);
    graphCache.set(snapshotId, cached);
    return cached;
  }
  const [row] = await db
    .select({
      unitCount: reviewSnapshotDependencyGraphs.unitCount,
      edgeCount: reviewSnapshotDependencyGraphs.edgeCount,
      graph: reviewSnapshotDependencyGraphs.graph,
    })
    .from(reviewSnapshotDependencyGraphs)
    .where(eq(reviewSnapshotDependencyGraphs.snapshotId, snapshotId));
  if (!row) return null;
  const graph = decodeUnitDependencyGraph(row.graph);
  if (graph.nodeCount !== row.unitCount || graph.edgeCount !== row.edgeCount) {
    throw new Error(
      `The dependency graph of snapshot ${snapshotId} does not match its recorded size`,
    );
  }
  cacheGraph(snapshotId, graph);
  return graph;
}

/**
 * Reads a snapshot's unit dependencies.
 *
 * `units` must be every unit of the snapshot, files included, since the graph
 * numbers all of them. Pass `graph` when it was read alongside the units; a
 * snapshot without a stored graph is read from its per-edge rows instead, and
 * comes back in the same order.
 */
export async function snapshotDependencies(
  db: Reader,
  snapshotId: string,
  units: readonly SnapshotUnitPosition[],
  graph?: UnitDependencyGraph | null,
): Promise<SnapshotUnitDependencies> {
  const stored =
    graph === undefined
      ? await readSnapshotDependencyGraph(db, snapshotId)
      : graph;
  if (stored) return snapshotUnitDependencies(snapshotUnitOrder(units), stored);
  const rows = await db
    .select({
      unitId: reviewUnitDependencies.unitId,
      dependencyId: reviewUnitDependencies.dependencyId,
    })
    .from(reviewUnitDependencies)
    .innerJoin(
      reviewUnits,
      and(
        eq(reviewUnits.id, reviewUnitDependencies.unitId),
        eq(reviewUnits.snapshotId, snapshotId),
      ),
    );
  const dependencyIds = new Map<string, string[]>();
  for (const { unitId, dependencyId } of rows) {
    const list = dependencyIds.get(unitId);
    if (list) list.push(dependencyId);
    else dependencyIds.set(unitId, [dependencyId]);
  }
  const built = buildSnapshotDependencyGraph(units, (unit) =>
    dependencyIds.get(unit.id),
  );
  return snapshotUnitDependencies(built.order, built.graph);
}

/** Reads a snapshot's unit dependencies when the caller has not loaded its units. */
export async function loadSnapshotDependencies(
  db: Reader,
  snapshotId: string,
): Promise<SnapshotUnitDependencies> {
  const [units, graph] = await Promise.all([
    db
      .select({
        id: reviewUnits.id,
        reviewOrder: reviewUnits.reviewOrder,
        stableKey: reviewUnits.stableKey,
      })
      .from(reviewUnits)
      .where(eq(reviewUnits.snapshotId, snapshotId)),
    readSnapshotDependencyGraph(db, snapshotId),
  ]);
  return snapshotDependencies(db, snapshotId, units, graph);
}

/**
 * Stores a new snapshot's unit dependencies as one encoded graph.
 *
 * Call it in the transaction that inserts the units, with every one of them,
 * so that no reader sees the units without their dependencies.
 */
export async function persistSnapshotDependencyGraph<
  Unit extends SnapshotUnitPosition,
>(
  tx: Transaction,
  snapshotId: string,
  units: readonly Unit[],
  dependencyIdsOf: (unit: Unit) => Iterable<string> | undefined,
) {
  const { graph } = buildSnapshotDependencyGraph(units, dependencyIdsOf);
  await tx.insert(reviewSnapshotDependencyGraphs).values({
    snapshotId,
    unitCount: graph.nodeCount,
    edgeCount: graph.edgeCount,
    graph: encodeUnitDependencyGraph(graph),
  });
  return graph;
}
