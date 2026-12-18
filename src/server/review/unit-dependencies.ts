import { eq } from "drizzle-orm";
import { reviewSnapshotDependencyGraphs } from "@/drizzle/schema";
import type { db as database } from "~/server/db";
import { loadSnapshotMembers } from "./snapshot-units";
import {
  buildSnapshotDependencyGraph,
  decodeUnitDependencyGraph,
  encodeUnitDependencyGraph,
  type SnapshotUnitDependencies,
  type SnapshotUnitPosition,
  snapshotUnitDependencies,
  snapshotUnitOrder,
  type UnitDependencyGraph,
  unitDependencyGraphCache,
} from "./unit-dependency-graph";

type Database = typeof database;
type Transaction = Parameters<Parameters<Database["transaction"]>[0]>[0];
type Reader = Database | Transaction;

/**
 * Decoded graphs this process keeps, four million edges or about sixteen
 * megabytes. A stored graph never changes, so the review workspace of a repository
 * snapshot reads and decodes its million edges once rather than on every load.
 */
const graphCache = unitDependencyGraphCache(4_000_000);

/**
 * Reads and decodes a snapshot's stored graph, or returns null for a snapshot
 * that has none.
 */
export async function readSnapshotDependencyGraph(
  db: Reader,
  snapshotId: string,
): Promise<UnitDependencyGraph | null> {
  const cached = graphCache.get(snapshotId);
  if (cached) return cached;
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
  graphCache.set(snapshotId, graph);
  return graph;
}

/**
 * Reads a snapshot's unit dependencies.
 *
 * `units` must be every unit of the snapshot, files included, since the graph
 * numbers all of them. Pass `graph` when it was read alongside the units; a
 * snapshot without a stored graph has no dependencies.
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
  const built = buildSnapshotDependencyGraph(units, () => undefined);
  return snapshotUnitDependencies(built.order, built.graph);
}

/** Reads a snapshot's unit dependencies when the caller has not loaded its units. */
export async function loadSnapshotDependencies(
  db: Reader,
  snapshotId: string,
): Promise<SnapshotUnitDependencies> {
  const [units, graph] = await Promise.all([
    loadSnapshotMembers(db, snapshotId, { order: "none" }),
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
