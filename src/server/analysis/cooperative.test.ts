import { describe, expect, it } from "vitest";
import { sortSteps } from "./cooperative";

/** A small deterministic pseudo-random sequence. */
function random(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (state * 1_664_525 + 1_013_904_223) >>> 0;
    return state / 2 ** 32;
  };
}

describe("sortSteps", () => {
  it("orders items exactly as the native stable sort does", () => {
    const next = random(11);
    const items = Array.from({ length: 50_000 }, (_, index) => ({
      score: Math.floor(next() * 40),
      index,
    }));
    /** Compares scores only, so ties are left to stability. */
    const compare = (left: { score: number }, right: { score: number }) =>
      right.score - left.score;

    const steps = sortSteps(items, compare);
    let step = steps.next();
    while (!step.done) step = steps.next();

    expect(step.value).toEqual([...items].sort(compare));
  });

  it("pauses between bounded stretches of comparisons", () => {
    const next = random(5);
    const items = Array.from({ length: 200_000 }, () => next());
    let comparisons = 0;
    let longestStretch = 0;

    const steps = sortSteps(items, (left, right) => {
      comparisons += 1;
      return left - right;
    });
    let step = steps.next();
    while (!step.done) {
      longestStretch = Math.max(longestStretch, comparisons);
      comparisons = 0;
      step = steps.next();
    }
    longestStretch = Math.max(longestStretch, comparisons);

    expect(longestStretch).toBeLessThan(60_000);
    expect(step.value).toEqual([...items].sort((left, right) => left - right));
  });
});
