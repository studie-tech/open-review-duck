import { describe, expect, it } from "vitest";
import { ConceptGroupDependencies } from "./concept-group-dependencies";

/** A small deterministic pseudo-random sequence. */
function random(seed: number) {
  let state = seed;
  return () => {
    state = (state * 1_103_515_245 + 12_345) % 2_147_483_648;
    return state / 2_147_483_648;
  };
}

/**
 * Answers the same question by walking the groups the units currently form:
 * from each dependency of `from` other than `to`, looking for `to` without
 * passing through `from`.
 */
function walksThroughAnother(
  dependencies: Map<string, string[]>,
  groupOf: Map<string, string>,
  from: string,
  to: string,
) {
  const groupDependencies = new Map<string, Set<string>>();
  for (const [unit, targets] of dependencies) {
    const source = groupOf.get(unit) as string;
    for (const target of targets) {
      const targetGroup = groupOf.get(target);
      if (!targetGroup || targetGroup === source) continue;
      const known = groupDependencies.get(source) ?? new Set<string>();
      known.add(targetGroup);
      groupDependencies.set(source, known);
    }
  }
  const seen = new Set([from, to]);
  const pending = [...(groupDependencies.get(from) ?? [])].filter(
    (group) => group !== to,
  );
  for (const group of pending) seen.add(group);
  while (pending.length > 0) {
    const group = pending.pop() as string;
    for (const next of groupDependencies.get(group) ?? []) {
      if (next === to) return true;
      if (seen.has(next)) continue;
      seen.add(next);
      pending.push(next);
    }
  }
  return false;
}

describe("ConceptGroupDependencies", () => {
  it("answers like a full walk while random groups merge", () => {
    for (let seed = 1; seed <= 300; seed += 1) {
      const next = random(seed);
      const count = 4 + Math.floor(next() * 36);
      const density = next() * 3;
      const keys = Array.from({ length: count }, (_, index) => `u${index}`);
      const dependencies = new Map(
        keys.map((key) => [key, keys.filter(() => next() < density / count)]),
      );
      const groups = new ConceptGroupDependencies(
        keys.map((stableKey) => ({
          stableKey,
          dependencies: dependencies.get(stableKey) ?? [],
        })),
      );
      const groupOf = new Map(keys.map((key) => [key, key]));
      for (let attempt = 0; attempt < count * 3; attempt += 1) {
        const roots = [...new Set(groupOf.values())].sort();
        if (roots.length < 2) break;
        const left = roots[Math.floor(next() * roots.length)] as string;
        const right = roots[Math.floor(next() * roots.length)] as string;
        if (left === right) continue;
        const expected =
          walksThroughAnother(dependencies, groupOf, left, right) ||
          walksThroughAnother(dependencies, groupOf, right, left);
        expect(groups.connectedThroughAnother(left, right)).toBe(expected);
        if (expected) continue;
        groups.merge(left, right);
        for (const [unit, group] of groupOf) {
          if (group === right) groupOf.set(unit, left);
        }
      }
    }
  });

  it("answers a ring of 50,000 units without walking round it", () => {
    const count = 50_000;
    /** Names the unit at one position. */
    const key = (index: number) => `u${index}`;
    const groups = new ConceptGroupDependencies(
      Array.from({ length: count }, (_, index) => ({
        stableKey: key(index),
        dependencies: [key((index + 1) % count)],
      })),
    );
    for (let index = 0; index < count; index += 1) {
      expect(
        groups.connectedThroughAnother(key(index), key((index + 1) % count)),
      ).toBe(true);
    }
  }, 20_000);

  it("merges a 50,000-unit chain link by link without walking down it", () => {
    const count = 50_000;
    /** Names the unit at one position. */
    const key = (index: number) => `u${index}`;
    const groups = new ConceptGroupDependencies(
      Array.from({ length: count }, (_, index) => ({
        stableKey: key(index),
        dependencies: index + 1 < count ? [key(index + 1)] : [],
      })),
    );
    for (let index = 0; index + 1 < count; index += 1) {
      if (index % 10 === 9) continue;
      const root = key(index - (index % 10));
      expect(groups.connectedThroughAnother(root, key(index + 1))).toBe(false);
      groups.merge(root, key(index + 1));
    }
    // A group cannot absorb the group after the next one: the group between
    // them would come both before and after the merged concept.
    expect(groups.connectedThroughAnother(key(0), key(20))).toBe(true);
    expect(groups.connectedThroughAnother(key(0), key(10))).toBe(false);
  }, 20_000);
});
