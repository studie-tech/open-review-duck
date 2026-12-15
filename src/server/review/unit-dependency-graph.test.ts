import { gzipSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import {
  buildSnapshotDependencyGraph,
  decodeUnitDependencyGraph,
  encodeUnitDependencyGraph,
  reverseUnitDependencyGraph,
  snapshotUnitDependencies,
  snapshotUnitOrder,
  type UnitDependencyGraph,
  unitDependencyGraphCache,
  unitDependencyGraphFromAdjacency,
  unitDependencyTargets,
} from "./unit-dependency-graph";

/** A small deterministic generator, so a failing case can be replayed by seed. */
function random(seed: number) {
  // Spreading the seed's bits keeps small seeds from opening on small draws.
  let state = Math.imul(seed, 0x9e37_79b1) >>> 0 || 1;
  return () => {
    state ^= state << 13;
    state >>>= 0;
    state ^= state >>> 17;
    state ^= state << 5;
    state >>>= 0;
    return state / 4_294_967_296;
  };
}

/**
 * Draws a graph with repeated targets, self-edges, empty lists and, now and
 * then, nodes far enough apart that gaps need several varint bytes.
 */
function randomAdjacency(seed: number) {
  const next = random(seed);
  const nodeCount =
    next() < 0.1 ? 0 : next() < 0.2 ? 20_000 : Math.floor(next() * 300);
  const adjacency: number[][] = [];
  for (let node = 0; node < nodeCount; node += 1) {
    const degree =
      nodeCount > 1_000
        ? next() < 0.01
          ? Math.floor(next() * 40)
          : 0
        : Math.floor(next() * next() * 30);
    const targets: number[] = [];
    for (let index = 0; index < degree; index += 1) {
      const roll = next();
      targets.push(
        roll < 0.1
          ? node
          : roll < 0.2 && targets.length > 0
            ? (targets[targets.length - 1] as number)
            : Math.floor(next() * nodeCount),
      );
    }
    adjacency.push(targets);
  }
  return adjacency;
}

/** Each node's targets as the set of edges they mean: sorted and distinct. */
function expectedTargets(adjacency: readonly number[][]) {
  return adjacency.map((targets) =>
    [...new Set(targets)].sort((left, right) => left - right),
  );
}

/** Reads a graph back as plain arrays. */
function lists(graph: UnitDependencyGraph) {
  return Array.from({ length: graph.nodeCount }, (_, node) => [
    ...unitDependencyTargets(graph, node),
  ]);
}

describe("unit dependency graph encoding", () => {
  it("round-trips random graphs as edge sets", () => {
    for (let seed = 1; seed <= 200; seed += 1) {
      const adjacency = randomAdjacency(seed);
      const graph = unitDependencyGraphFromAdjacency(adjacency);
      const expected = expectedTargets(adjacency);
      expect(lists(graph), `seed ${seed}`).toEqual(expected);
      expect(graph.edgeCount).toBe(
        expected.reduce((total, targets) => total + targets.length, 0),
      );
      const decoded = decodeUnitDependencyGraph(
        encodeUnitDependencyGraph(graph),
      );
      expect(decoded.nodeCount, `seed ${seed}`).toBe(graph.nodeCount);
      expect(decoded.edgeCount, `seed ${seed}`).toBe(graph.edgeCount);
      expect([...decoded.offsets], `seed ${seed}`).toEqual([...graph.offsets]);
      expect([...decoded.targets], `seed ${seed}`).toEqual([...graph.targets]);
    }
  });

  it("round-trips the empty graph and nodes without edges", () => {
    for (const adjacency of [[], [[]], [[], [], []]]) {
      const decoded = decodeUnitDependencyGraph(
        encodeUnitDependencyGraph(unitDependencyGraphFromAdjacency(adjacency)),
      );
      expect(decoded.nodeCount).toBe(adjacency.length);
      expect(decoded.edgeCount).toBe(0);
      expect(lists(decoded)).toEqual(adjacency);
    }
  });

  it("keeps the largest gaps and indexes exact", () => {
    const nodeCount = 2_000_000;
    const adjacency: number[][] = Array.from({ length: nodeCount }, () => []);
    adjacency[0] = [nodeCount - 1, 0, 1_048_576, 127, 128, 16_383, 16_384];
    adjacency[nodeCount - 1] = [0, nodeCount - 1];
    const decoded = decodeUnitDependencyGraph(
      encodeUnitDependencyGraph(unitDependencyGraphFromAdjacency(adjacency)),
    );
    expect([...unitDependencyTargets(decoded, 0)]).toEqual([
      0,
      127,
      128,
      16_383,
      16_384,
      1_048_576,
      nodeCount - 1,
    ]);
    expect([...unitDependencyTargets(decoded, nodeCount - 1)]).toEqual([
      0,
      nodeCount - 1,
    ]);
  });

  it("refuses a dependency outside the graph", () => {
    expect(() => unitDependencyGraphFromAdjacency([[1]])).toThrow(
      "outside the graph",
    );
    expect(() => unitDependencyGraphFromAdjacency([[-1], []])).toThrow(
      "outside the graph",
    );
    expect(() => unitDependencyGraphFromAdjacency([[0.5], []])).toThrow(
      "outside the graph",
    );
  });

  it("refuses malformed stored graphs", () => {
    const stored = encodeUnitDependencyGraph(
      unitDependencyGraphFromAdjacency([[1], [0, 1]]),
    );
    /** Stores a payload of varints in the current format. */
    const storedPayload = (...bytes: number[]) =>
      Uint8Array.of(1, ...gzipSync(Uint8Array.from(bytes)));
    expect(() => decodeUnitDependencyGraph(Uint8Array.of())).toThrow(
      "Unknown dependency graph format",
    );
    expect(() =>
      decodeUnitDependencyGraph(Uint8Array.of(2, ...stored.subarray(1))),
    ).toThrow("Unknown dependency graph format");
    expect(() =>
      decodeUnitDependencyGraph(stored.subarray(0, stored.length - 4)),
    ).toThrow();
    // Two nodes and three edges declared, but the lists end early.
    expect(() => decodeUnitDependencyGraph(storedPayload(2, 3, 1, 1))).toThrow(
      "ends early",
    );
    // A target past the last node.
    expect(() => decodeUnitDependencyGraph(storedPayload(2, 1, 1, 2))).toThrow(
      "outside the graph",
    );
    // More edges in the lists than declared.
    expect(() =>
      decodeUnitDependencyGraph(storedPayload(2, 1, 2, 0, 0, 0)),
    ).toThrow("more edges");
    // Fewer edges than declared, and bytes after the last list.
    expect(() =>
      decodeUnitDependencyGraph(storedPayload(2, 2, 1, 0, 0)),
    ).toThrow("declared size");
    expect(() => decodeUnitDependencyGraph(storedPayload(1, 0, 0, 0))).toThrow(
      "declared size",
    );
    // A varint longer than 32 bits.
    expect(() =>
      decodeUnitDependencyGraph(storedPayload(0xff, 0xff, 0xff, 0xff, 0x7f)),
    ).toThrow("oversized");
  });
});

describe("reversed unit dependency graphs", () => {
  it("lists each node's dependents in ascending order", () => {
    for (let seed = 1; seed <= 100; seed += 1) {
      const graph = unitDependencyGraphFromAdjacency(randomAdjacency(seed));
      const reversed = reverseUnitDependencyGraph(graph);
      const expected: number[][] = Array.from(
        { length: graph.nodeCount },
        () => [],
      );
      lists(graph).forEach((targets, source) => {
        for (const target of targets) expected[target]?.push(source);
      });
      expect(lists(reversed), `seed ${seed}`).toEqual(expected);
      expect(lists(reverseUnitDependencyGraph(reversed))).toEqual(lists(graph));
    }
  });
});

describe("snapshot unit dependencies", () => {
  // Ids run against the stable keys, so ordering by id would differ.
  const units = [
    { id: "c", reviewOrder: 1, stableKey: "c:key-1" },
    { id: "a", reviewOrder: 2, stableKey: "a:key-3" },
    { id: "b", reviewOrder: 1, stableKey: "b:key-2" },
    { id: "d", reviewOrder: 0, stableKey: "d:key-0" },
  ];

  it("numbers units by review order and then stable key, not id", () => {
    expect(snapshotUnitOrder(units)).toEqual(["d", "b", "c", "a"]);
    expect(
      snapshotUnitOrder([
        { id: "a", reviewOrder: 0, stableKey: "z" },
        { id: "b", reviewOrder: 0, stableKey: "y" },
      ]),
    ).toEqual(["b", "a"]);
  });

  it("reads one stored graph through whichever ids the units carry", () => {
    const { graph } = buildSnapshotDependencyGraph(units, (unit) =>
      unit.id === "a" ? ["d"] : [],
    );
    const renamed = units.map((unit) => ({ ...unit, id: `shared-${unit.id}` }));
    const dependencies = snapshotUnitDependencies(
      snapshotUnitOrder(renamed),
      decodeUnitDependencyGraph(encodeUnitDependencyGraph(graph)),
    );
    expect(dependencies.dependenciesOf("shared-a")).toEqual(["shared-d"]);
  });

  it("reads dependencies, dependents and edges by unit id", () => {
    const dependencyIds = new Map([
      ["a", ["d", "b", "b", "a", "missing"]],
      ["c", ["a"]],
    ]);
    const { order, graph, skipped } = buildSnapshotDependencyGraph(
      units,
      (unit) => dependencyIds.get(unit.id),
    );
    expect(skipped).toBe(1);
    const dependencies = snapshotUnitDependencies(order, graph);
    expect(dependencies.dependenciesOf("a")).toEqual(["d", "b", "a"]);
    expect(dependencies.dependenciesOf("d")).toEqual([]);
    expect(dependencies.dependenciesOf("missing")).toEqual([]);
    expect(dependencies.dependentsOf("a")).toEqual(["c", "a"]);
    expect(dependencies.dependentsOf("missing")).toEqual([]);
    expect([...dependencies.edges()]).toEqual([
      { unitId: "c", dependencyId: "a" },
      { unitId: "a", dependencyId: "d" },
      { unitId: "a", dependencyId: "b" },
      { unitId: "a", dependencyId: "a" },
    ]);
  });

  it("refuses a graph numbered for a different set of units", () => {
    const { graph } = buildSnapshotDependencyGraph(units, () => []);
    expect(() => snapshotUnitDependencies(["a", "b"], graph)).toThrow(
      "has 4 units but the snapshot has 2",
    );
  });
});

describe("the decoded graph cache", () => {
  /** A graph of the given number of edges, all from node 0. */
  const graphOf = (edges: number) =>
    unitDependencyGraphFromAdjacency([
      Array.from({ length: edges }, (_, index) => index),
      ...Array.from({ length: Math.max(0, edges - 1) }, () => []),
    ]);

  it("counts a graph stored twice for one snapshot once", () => {
    const cache = unitDependencyGraphCache(10);
    // Two requests that miss together both decode and both store.
    cache.set("a", graphOf(4));
    cache.set("a", graphOf(4));
    cache.set("a", graphOf(4));
    expect(cache.edgeCount).toBe(4);
    expect(cache.size).toBe(1);
    cache.set("b", graphOf(6));
    expect(cache.edgeCount).toBe(10);
    expect(cache.get("a")?.edgeCount).toBe(4);
    expect(cache.get("b")?.edgeCount).toBe(6);
  });

  it("drops the least recently read graph beyond the budget", () => {
    const cache = unitDependencyGraphCache(10);
    cache.set("a", graphOf(4));
    cache.set("b", graphOf(4));
    cache.get("a");
    cache.set("c", graphOf(4));
    expect(cache.get("b")).toBeUndefined();
    expect(cache.get("a")).toBeDefined();
    expect(cache.get("c")).toBeDefined();
    expect(cache.edgeCount).toBe(8);
  });

  it("does not keep a graph larger than the budget", () => {
    const cache = unitDependencyGraphCache(10);
    cache.set("a", graphOf(4));
    cache.set("a", graphOf(11));
    expect(cache.get("a")).toBeUndefined();
    expect(cache.edgeCount).toBe(0);
  });
});
