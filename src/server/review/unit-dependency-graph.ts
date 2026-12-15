import { gunzipSync, gzipSync } from "node:zlib";

/**
 * A snapshot's unit dependency graph in compressed sparse row form.
 *
 * Nodes are dense indexes into the snapshot's units (see
 * `snapshotUnitOrder`), and `targets.subarray(offsets[node], offsets[node +
 * 1])` holds the nodes `node` depends on, ascending and without repeats.
 * Four bytes an edge keep a repository snapshot's million edges cheap to hold
 * and to cache, where arrays of unit-id strings would not be.
 *
 * This module imports nothing from the application, so the backfill script can
 * load it with Node's own TypeScript support.
 */
export interface UnitDependencyGraph {
  readonly nodeCount: number;
  readonly edgeCount: number;
  readonly offsets: Uint32Array;
  readonly targets: Uint32Array;
}

/**
 * The stored layout: one format byte, then a gzip stream of unsigned LEB128
 * varints — the node count, the edge count, and for each node its degree
 * followed by its targets as gaps (the first target itself, then each target
 * less the previous one less one).
 *
 * Neighbouring units in review order depend on much the same units, so the
 * gap lists repeat and gzip shrinks them about threefold on real repositories.
 */
const GZIP_VARINT_FORMAT = 1;

/** The largest node count a graph may hold; indexes stay exact in a Uint32Array. */
const MAXIMUM_NODE_COUNT = 0x7fff_ffff;

/**
 * Builds a graph from each node's dependency indexes.
 *
 * Targets are sorted and repeats dropped, so the graph is a set of edges as
 * the per-edge table was. A node may depend on itself.
 */
export function unitDependencyGraphFromAdjacency(
  adjacency: readonly (Iterable<number> | undefined)[],
): UnitDependencyGraph {
  const nodeCount = adjacency.length;
  if (nodeCount > MAXIMUM_NODE_COUNT) {
    throw new RangeError(`A dependency graph cannot hold ${nodeCount} nodes`);
  }
  const sorted: Uint32Array[] = new Array(nodeCount);
  let edgeCount = 0;
  for (let node = 0; node < nodeCount; node += 1) {
    const values = Uint32Array.from(adjacency[node] ?? [], (target) => {
      if (!Number.isInteger(target) || target < 0 || target >= nodeCount) {
        throw new RangeError(
          `Dependency ${target} of node ${node} is outside the graph`,
        );
      }
      return target;
    }).sort();
    let distinct = 0;
    for (let index = 0; index < values.length; index += 1) {
      const value = values[index] as number;
      if (distinct === 0 || values[distinct - 1] !== value) {
        values[distinct] = value;
        distinct += 1;
      }
    }
    sorted[node] = values.subarray(0, distinct);
    edgeCount += distinct;
  }
  const offsets = new Uint32Array(nodeCount + 1);
  const targets = new Uint32Array(edgeCount);
  let position = 0;
  for (let node = 0; node < nodeCount; node += 1) {
    const values = sorted[node] as Uint32Array;
    targets.set(values, position);
    position += values.length;
    offsets[node + 1] = position;
  }
  return { nodeCount, edgeCount, offsets, targets };
}

/** Returns the nodes one node depends on, ascending; a view, not a copy. */
export function unitDependencyTargets(
  graph: UnitDependencyGraph,
  node: number,
): Uint32Array {
  return graph.targets.subarray(
    graph.offsets[node] ?? 0,
    graph.offsets[node + 1] ?? 0,
  );
}

/** Returns the graph with every edge reversed: each node's dependents, ascending. */
export function reverseUnitDependencyGraph(
  graph: UnitDependencyGraph,
): UnitDependencyGraph {
  const { nodeCount, edgeCount } = graph;
  const offsets = new Uint32Array(nodeCount + 1);
  for (let index = 0; index < edgeCount; index += 1) {
    const target = graph.targets[index] as number;
    offsets[target + 1] = (offsets[target + 1] as number) + 1;
  }
  for (let node = 0; node < nodeCount; node += 1) {
    offsets[node + 1] =
      (offsets[node + 1] as number) + (offsets[node] as number);
  }
  const cursor = offsets.slice(0, nodeCount);
  const targets = new Uint32Array(edgeCount);
  // Sources are visited in ascending order, so each reversed list comes out
  // sorted without a second pass.
  for (let source = 0; source < nodeCount; source += 1) {
    const end = graph.offsets[source + 1] as number;
    for (let index = graph.offsets[source] as number; index < end; index += 1) {
      const target = graph.targets[index] as number;
      const slot = cursor[target] as number;
      targets[slot] = source;
      cursor[target] = slot + 1;
    }
  }
  return { nodeCount, edgeCount, offsets, targets };
}

/** Encodes a graph in the stored layout described at `GZIP_VARINT_FORMAT`. */
export function encodeUnitDependencyGraph(
  graph: UnitDependencyGraph,
): Uint8Array {
  // Five bytes hold any 32-bit varint, so this bounds the payload.
  const payload = new Uint8Array(5 * (2 + graph.nodeCount + graph.edgeCount));
  let length = 0;
  /** Appends one unsigned LEB128 varint. */
  const write = (value: number) => {
    let rest = value;
    while (rest >= 0x80) {
      payload[length] = (rest & 0x7f) | 0x80;
      length += 1;
      rest >>>= 7;
    }
    payload[length] = rest;
    length += 1;
  };
  write(graph.nodeCount);
  write(graph.edgeCount);
  for (let node = 0; node < graph.nodeCount; node += 1) {
    const start = graph.offsets[node] as number;
    const end = graph.offsets[node + 1] as number;
    write(end - start);
    let previous = -1;
    for (let index = start; index < end; index += 1) {
      const target = graph.targets[index] as number;
      write(target - previous - 1);
      previous = target;
    }
  }
  const compressed = gzipSync(payload.subarray(0, length));
  const stored = new Uint8Array(compressed.length + 1);
  stored[0] = GZIP_VARINT_FORMAT;
  stored.set(compressed, 1);
  return stored;
}

/**
 * Decodes a stored graph, refusing anything malformed: an unknown format, a
 * target outside the graph, a list out of order or a count that disagrees.
 */
export function decodeUnitDependencyGraph(
  stored: Uint8Array,
): UnitDependencyGraph {
  if (stored[0] !== GZIP_VARINT_FORMAT) {
    throw new Error(`Unknown dependency graph format ${stored[0]}`);
  }
  const payload = gunzipSync(stored.subarray(1));
  let position = 0;
  /** Reads one unsigned LEB128 varint of at most 32 bits. */
  const read = () => {
    let value = 0;
    for (let shift = 0; shift < 35; shift += 7) {
      const byte = payload[position];
      if (byte === undefined) {
        throw new Error("The dependency graph ends early");
      }
      position += 1;
      value += (byte & 0x7f) * 2 ** shift;
      if (byte < 0x80) {
        if (value > 0xffff_ffff) break;
        return value;
      }
    }
    throw new Error("The dependency graph holds an oversized number");
  };
  const nodeCount = read();
  const edgeCount = read();
  if (nodeCount > MAXIMUM_NODE_COUNT) {
    throw new Error(`A dependency graph cannot hold ${nodeCount} nodes`);
  }
  const offsets = new Uint32Array(nodeCount + 1);
  const targets = new Uint32Array(edgeCount);
  let edge = 0;
  for (let node = 0; node < nodeCount; node += 1) {
    const degree = read();
    if (degree > edgeCount - edge) {
      throw new Error("The dependency graph holds more edges than it declares");
    }
    let previous = -1;
    for (let index = 0; index < degree; index += 1) {
      const target = previous + 1 + read();
      if (target >= nodeCount) {
        throw new Error(`Dependency ${target} is outside the graph`);
      }
      targets[edge] = target;
      edge += 1;
      previous = target;
    }
    offsets[node + 1] = edge;
  }
  if (edge !== edgeCount || position !== payload.length) {
    throw new Error("The dependency graph does not match its declared size");
  }
  return { nodeCount, edgeCount, offsets, targets };
}

/**
 * The unit columns that fix a unit's node in its snapshot's graph, and the id
 * a reader is given for it.
 *
 * Nodes are positions, never ids: a stored graph stays valid whatever ids its
 * units carry when it is read.
 */
export interface SnapshotUnitPosition {
  readonly id: string;
  readonly reviewOrder: number;
  readonly stableKey: string;
}

/** Compares two strings by UTF-16 code units, the same in every reader. */
function compareText(left: string, right: string) {
  return left < right ? -1 : left > right ? 1 : 0;
}

/**
 * Lists a snapshot's unit ids in node order: by review order, then by stable
 * key, which is unique within a snapshot.
 *
 * Analysis numbers a snapshot's units 0, 1, 2… in review order, so a node is
 * normally its unit's `reviewOrder`; the stable key only settles ties, and
 * compares as text so that every reader orders alike whatever the database
 * collation.
 */
export function snapshotUnitOrder(
  units: readonly SnapshotUnitPosition[],
): string[] {
  return units
    .map(({ id, reviewOrder, stableKey }) => ({ id, reviewOrder, stableKey }))
    .sort(
      (left, right) =>
        left.reviewOrder - right.reviewOrder ||
        compareText(left.stableKey, right.stableKey),
    )
    .map(({ id }) => id);
}

/**
 * Builds a snapshot's graph from each unit's dependency ids.
 *
 * A dependency on a unit outside `units` has no node, so it is left out and
 * counted in `skipped`.
 */
export function buildSnapshotDependencyGraph<Unit extends SnapshotUnitPosition>(
  units: readonly Unit[],
  dependencyIdsOf: (unit: Unit) => Iterable<string> | undefined,
) {
  const order = snapshotUnitOrder(units);
  const nodeOf = new Map(order.map((id, node) => [id, node]));
  const adjacency: number[][] = new Array(order.length);
  let skipped = 0;
  for (const unit of units) {
    const node = nodeOf.get(unit.id) as number;
    const targets: number[] = [];
    for (const dependencyId of dependencyIdsOf(unit) ?? []) {
      const target = nodeOf.get(dependencyId);
      if (target === undefined) skipped += 1;
      else targets.push(target);
    }
    adjacency[node] = targets;
  }
  return {
    order,
    graph: unitDependencyGraphFromAdjacency(adjacency),
    skipped,
  };
}

/** A snapshot's unit dependencies, read by unit id. */
export interface SnapshotUnitDependencies {
  /** The units `unitId` depends on, in node order; empty for an unknown id. */
  dependenciesOf(unitId: string): string[];
  /** The units that depend on `unitId`, in node order. */
  dependentsOf(unitId: string): string[];
  /** Every edge, by dependent and then dependency, in node order. */
  edges(): Generator<{ unitId: string; dependencyId: string }>;
}

/** Reads a graph through the unit ids its nodes stand for. */
export function snapshotUnitDependencies(
  order: readonly string[],
  graph: UnitDependencyGraph,
): SnapshotUnitDependencies {
  if (graph.nodeCount !== order.length) {
    throw new Error(
      `The dependency graph has ${graph.nodeCount} units but the snapshot has ${order.length}`,
    );
  }
  let nodeOf: Map<string, number> | undefined;
  let reversed: UnitDependencyGraph | undefined;
  /** Names the units a run of target nodes stands for. */
  const idsOf = (targets: Uint32Array) =>
    Array.from(targets, (target) => order[target] as string);
  /** Finds the node of a unit id, building the index on first use. */
  const find = (unitId: string) => {
    nodeOf ??= new Map(order.map((id, node) => [id, node]));
    return nodeOf.get(unitId);
  };
  return {
    dependenciesOf(unitId) {
      const node = find(unitId);
      return node === undefined
        ? []
        : idsOf(unitDependencyTargets(graph, node));
    },
    dependentsOf(unitId) {
      const node = find(unitId);
      if (node === undefined) return [];
      reversed ??= reverseUnitDependencyGraph(graph);
      return idsOf(unitDependencyTargets(reversed, node));
    },
    *edges() {
      for (let node = 0; node < graph.nodeCount; node += 1) {
        const unitId = order[node] as string;
        for (const target of unitDependencyTargets(graph, node)) {
          yield { unitId, dependencyId: order[target] as string };
        }
      }
    },
  };
}

/**
 * Keeps decoded graphs by snapshot id within a budget of edges, dropping the
 * least recently read first. A graph larger than the whole budget is not kept.
 */
export function unitDependencyGraphCache(edgeBudget: number) {
  const graphs = new Map<string, UnitDependencyGraph>();
  let edgeCount = 0;
  return {
    /** Returns a kept graph and marks it the most recently read. */
    get(snapshotId: string) {
      const graph = graphs.get(snapshotId);
      if (graph) {
        graphs.delete(snapshotId);
        graphs.set(snapshotId, graph);
      }
      return graph;
    },
    /**
     * Keeps a graph, replacing any kept for the same snapshot: two requests
     * that miss together both decode, and the second stores over the first.
     */
    set(snapshotId: string, graph: UnitDependencyGraph) {
      const replaced = graphs.get(snapshotId);
      if (replaced) {
        graphs.delete(snapshotId);
        edgeCount -= replaced.edgeCount;
      }
      if (graph.edgeCount > edgeBudget) return;
      graphs.set(snapshotId, graph);
      edgeCount += graph.edgeCount;
      for (const [key, kept] of graphs) {
        if (edgeCount <= edgeBudget) break;
        graphs.delete(key);
        edgeCount -= kept.edgeCount;
      }
    },
    /** How many edges the kept graphs hold together. */
    get edgeCount() {
      return edgeCount;
    },
    /** How many graphs are kept. */
    get size() {
      return graphs.size;
    },
  };
}
