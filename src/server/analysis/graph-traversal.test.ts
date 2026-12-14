import { describe, expect, it } from "vitest";
import { stronglyConnectedComponents } from "./graph-traversal";

/** Lists every node one node reaches, itself included. */
function reachable(successors: number[][], start: number) {
  const seen = new Set([start]);
  const pending = [start];
  while (pending.length > 0) {
    const node = pending.pop() as number;
    for (const next of successors[node] ?? []) {
      if (seen.has(next)) continue;
      seen.add(next);
      pending.push(next);
    }
  }
  return seen;
}

describe("stronglyConnectedComponents", () => {
  it("groups mutually reachable nodes and lists dependencies first", () => {
    let state = 7;
    /** Draws the next number of a small deterministic sequence. */
    const next = () => {
      state = (state * 1_103_515_245 + 12_345) % 2_147_483_648;
      return state / 2_147_483_648;
    };
    for (let round = 0; round < 200; round += 1) {
      const count = 1 + Math.floor(next() * 30);
      const density = next() * 3;
      const successors = Array.from({ length: count }, () =>
        Array.from({ length: count }, (_, target) => target).filter(
          () => next() < density / count,
        ),
      );
      const reaches = successors.map((_, node) => reachable(successors, node));
      const components = stronglyConnectedComponents(
        count,
        (node) => successors[node] as number[],
      );
      const componentOf = new Map<number, number>();
      components.forEach((members, index) => {
        for (const member of members) componentOf.set(member, index);
      });
      expect(componentOf.size).toBe(count);
      for (let left = 0; left < count; left += 1) {
        for (let right = 0; right < count; right += 1) {
          const mutual = reaches[left]?.has(right) && reaches[right]?.has(left);
          expect(componentOf.get(left) === componentOf.get(right)).toBe(
            Boolean(mutual),
          );
        }
        for (const target of successors[left] ?? []) {
          expect(componentOf.get(target) as number).toBeLessThanOrEqual(
            componentOf.get(left) as number,
          );
        }
      }
    }
  });

  it("walks a 200,000-node ring without exhausting the stack", () => {
    const count = 200_000;
    const components = stronglyConnectedComponents(count, (node) => [
      (node + 1) % count,
    ]);
    expect(components).toHaveLength(1);
    expect(components[0]).toHaveLength(count);
  });
});
