import { stronglyConnectedComponents } from "./graph-traversal";
import type { AnalyzedUnit } from "./types";

/** Marks the absence of a value in the typed arrays below. */
const NONE = -1;
/** Marks a unit cycle that holds more than one member of the same group. */
const SEVERAL = -2;

/**
 * The dependencies between groups of review units while concept clustering
 * merges them, and the check that keeps a merge from wrapping a third group.
 *
 * Merging two groups that depend on each other through a third would put that
 * third group both before and after the merged concept, so no order could show
 * every concept after what it needs. Clustering asks this once or twice for
 * every affinity edge strong enough to merge, which on a repository is about
 * as many times as there are units, so the answer has to cost far less than a
 * walk over everything downstream.
 *
 * Two facts about the unit dependency graph settle most questions without a
 * search. Both are worked out once, from the graph's strongly connected
 * components, because merges never create a new cycle: a merge is refused
 * whenever one group reaches the other through a third, which is exactly the
 * case that would close one. Every cycle between groups is therefore the image
 * of a cycle between units, and each group on it holds a unit of that cycle.
 *
 * - Two groups can depend on each other through a third only when they share a
 *   unit cycle. A group that depends directly on the other and shares no
 *   cycle with it cannot also be reached back from it, so a long acyclic chain
 *   of mergeable units is answered without walking down the chain.
 * - When the two groups each hold exactly one unit of some cycle, and that unit
 *   of the first does not depend directly on that unit of the second, the cycle
 *   itself leads from one to the other through units outside both groups. A
 *   ring of thousands of units is answered without walking round the ring.
 *
 * Every other question is answered by a search from both ends at once.
 */
export class ConceptGroupDependencies {
  private readonly position = new Map<string, number>();
  private readonly dependsOn: Set<number>[] = [];
  private readonly dependedOnBy: Set<number>[] = [];
  /** The unit cycle each unit lies on, or `NONE`. */
  private readonly cycle: Int32Array;
  /**
   * For each group root, the unit cycles its members lie on and, for each,
   * the one member on it, or `SEVERAL`.
   */
  private readonly cycleMembers: (Map<number, number> | undefined)[] = [];
  /** Each unit's own direct dependencies, kept for units on a cycle. */
  private readonly unitDependencies: (Set<number> | undefined)[] = [];
  private readonly forwardSeen: Int32Array;
  private readonly backwardSeen: Int32Array;
  private search = 0;

  /** Indexes the units' dependencies and finds the cycles among them. */
  constructor(
    units: readonly Pick<AnalyzedUnit, "stableKey" | "dependencies">[],
  ) {
    for (const unit of units) {
      if (this.position.has(unit.stableKey)) continue;
      this.position.set(unit.stableKey, this.position.size);
      this.dependsOn.push(new Set());
      this.dependedOnBy.push(new Set());
    }
    for (const unit of units) {
      const source = this.position.get(unit.stableKey) as number;
      for (const dependency of unit.dependencies) {
        const target = this.position.get(dependency);
        if (target === undefined || target === source) continue;
        this.dependsOn[source]?.add(target);
        this.dependedOnBy[target]?.add(source);
      }
    }
    const count = this.position.size;
    this.cycle = new Int32Array(count).fill(NONE);
    this.forwardSeen = new Int32Array(count).fill(NONE);
    this.backwardSeen = new Int32Array(count).fill(NONE);
    const successors = this.dependsOn.map((targets) => [...targets]);
    const components = stronglyConnectedComponents(
      count,
      (node) => successors[node] as number[],
    );
    successors.length = 0;
    components.forEach((members, component) => {
      if (members.length < 2) return;
      for (const member of members) {
        this.cycle[member] = component;
        this.cycleMembers[member] = new Map([[component, member]]);
        this.unitDependencies[member] = new Set(this.dependsOn[member]);
      }
    });
  }

  /** Folds one group's dependencies into the group it merges into. */
  merge(rootKey: string, childKey: string) {
    const root = this.indexOf(rootKey);
    const child = this.indexOf(childKey);
    const rootTargets = this.dependsOn[root] as Set<number>;
    const rootSources = this.dependedOnBy[root] as Set<number>;
    for (const target of this.dependsOn[child] as Set<number>) {
      this.dependedOnBy[target]?.delete(child);
      if (target === root) continue;
      rootTargets.add(target);
      this.dependedOnBy[target]?.add(root);
    }
    for (const source of this.dependedOnBy[child] as Set<number>) {
      this.dependsOn[source]?.delete(child);
      if (source === root) continue;
      rootSources.add(source);
      this.dependsOn[source]?.add(root);
    }
    rootTargets.delete(child);
    rootSources.delete(child);
    this.dependsOn[child] = new Set();
    this.dependedOnBy[child] = new Set();
    const childCycles = this.cycleMembers[child];
    if (childCycles) {
      const rootCycles = this.cycleMembers[root] ?? new Map<number, number>();
      for (const [component, member] of childCycles) {
        rootCycles.set(component, rootCycles.has(component) ? SEVERAL : member);
      }
      this.cycleMembers[root] = rootCycles;
      this.cycleMembers[child] = undefined;
    }
  }

  /**
   * Reports whether either of two groups depends on the other by way of a
   * third. A direct dependency between the two is no obstacle: it simply moves
   * inside the merged concept.
   */
  connectedThroughAnother(leftKey: string, rightKey: string) {
    const left = this.indexOf(leftKey);
    const right = this.indexOf(rightKey);
    return (
      this.reachesThroughAnother(left, right) ||
      this.reachesThroughAnother(right, left)
    );
  }

  /** Returns the position of a unit's stable key. */
  private indexOf(key: string) {
    const index = this.position.get(key);
    if (index === undefined) throw new Error(`Unknown review unit ${key}`);
    return index;
  }

  /** Reports whether `from` depends on `to` by way of another group. */
  private reachesThroughAnother(from: number, to: number) {
    const fromTargets = this.dependsOn[from] as Set<number>;
    if (
      fromTargets.size === 0 ||
      (fromTargets.size === 1 && fromTargets.has(to))
    )
      return false;
    const toSources = this.dependedOnBy[to] as Set<number>;
    if (toSources.size === 0 || (toSources.size === 1 && toSources.has(from)))
      return false;
    const shared = this.sharedCycle(from, to);
    // A path back from `to` would close a cycle through both groups.
    if (shared === undefined && this.dependsOn[to]?.has(from)) return false;
    if (shared) return true;
    return this.searchesThroughAnother(from, to);
  }

  /**
   * Compares the unit cycles two groups lie on. Returns undefined when they
   * share none, true when one cycle proves a path from `from` to `to` through
   * other groups, and false when they share a cycle without such a proof.
   */
  private sharedCycle(from: number, to: number) {
    const fromCycles = this.cycleMembers[from];
    const toCycles = this.cycleMembers[to];
    if (!fromCycles || !toCycles) return undefined;
    const [smaller, larger] =
      fromCycles.size <= toCycles.size
        ? [fromCycles, toCycles]
        : [toCycles, fromCycles];
    let shared = false;
    for (const [component, member] of smaller) {
      const other = larger.get(component);
      if (other === undefined) continue;
      shared = true;
      if (member === SEVERAL || other === SEVERAL) continue;
      const [fromUnit, toUnit] =
        smaller === fromCycles ? [member, other] : [other, member];
      if (!this.unitDependencies[fromUnit]?.has(toUnit)) return true;
    }
    return shared ? false : undefined;
  }

  /**
   * Searches forwards from `from` and backwards from `to` at once, always
   * extending whichever side would have done less work after its next step,
   * and stops as soon as the two meet or either runs out. It costs about twice
   * the smaller of the two regions rather than everything downstream of
   * `from`, and a hub that thousands of groups depend on is only expanded when
   * the other side has done as much work.
   */
  private searchesThroughAnother(from: number, to: number) {
    this.search += 1;
    const search = this.search;
    const forward = [from];
    const backward = [to];
    let forwardWork = 0;
    let backwardWork = 0;
    while (forward.length > 0 && backward.length > 0) {
      const forwardNext = this.dependsOn[
        forward[forward.length - 1] as number
      ] as Set<number>;
      const backwardNext = this.dependedOnBy[
        backward[backward.length - 1] as number
      ] as Set<number>;
      if (forwardWork + forwardNext.size <= backwardWork + backwardNext.size) {
        const node = forward.pop() as number;
        forwardWork += forwardNext.size + 1;
        for (const target of forwardNext) {
          if (target === to) {
            if (node === from) continue;
            return true;
          }
          if (this.backwardSeen[target] === search) return true;
          if (target === from || this.forwardSeen[target] === search) continue;
          this.forwardSeen[target] = search;
          forward.push(target);
        }
      } else {
        const node = backward.pop() as number;
        backwardWork += backwardNext.size + 1;
        for (const source of backwardNext) {
          if (source === from) {
            if (node === to) continue;
            return true;
          }
          if (this.forwardSeen[source] === search) return true;
          if (source === to || this.backwardSeen[source] === search) continue;
          this.backwardSeen[source] = search;
          backward.push(source);
        }
      }
    }
    return false;
  }
}
