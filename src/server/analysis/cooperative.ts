import { performance } from "node:perf_hooks";

/**
 * A computation written as a generator that pauses wherever the event loop may
 * run. Each `yield` is a safe point; what the computation returns is its
 * result. The same steps can be run to completion in one call or spread over
 * many turns of the event loop, with identical results either way.
 */
export type Steps<Result> = Generator<void, Result, void>;

/**
 * How long a computation holds the event loop before letting timers and I/O
 * run. A workflow step renews its queue claim from a timer, so a computation
 * that never lets go loses the claim and is started again elsewhere.
 */
const SLICE_MS = 50;

/** Lets timers and I/O run between bounded stretches of synchronous work. */
export function yieldToEventLoop() {
  return new Promise<void>((resolve) => setImmediate(resolve));
}

/** Runs steps to completion without pausing, for callers that cannot wait. */
export function runToCompletion<Result>(steps: Steps<Result>) {
  let step = steps.next();
  while (!step.done) step = steps.next();
  return step.value;
}

/**
 * Runs steps while letting the event loop run whenever a stretch of them has
 * held it for a whole time slice.
 */
export async function runCooperatively<Result>(steps: Steps<Result>) {
  let sliceStarted = performance.now();
  let step = steps.next();
  while (!step.done) {
    if (performance.now() - sliceStarted >= SLICE_MS) {
      await yieldToEventLoop();
      sliceStarted = performance.now();
    }
    step = steps.next();
  }
  return step.value;
}

/** How many items one stretch of a cooperative sort orders or merges. */
const SORT_STRETCH = 4_096;

/**
 * Sorts items stably, pausing between bounded stretches of comparisons.
 *
 * A stable sort leaves a single possible order for a given comparator, so the
 * result is the order `Array.prototype.sort` gives. Runs of a few thousand
 * items are sorted natively and then merged pairwise, a stretch at a time, so
 * a graph of a million edges is ordered without holding the event loop for
 * the whole sort.
 */
export function* sortSteps<Item>(
  items: Item[],
  compare: (left: Item, right: Item) => number,
): Steps<Item[]> {
  let runs: Item[][] = [];
  for (let start = 0; start < items.length; start += SORT_STRETCH) {
    yield;
    runs.push(items.slice(start, start + SORT_STRETCH).sort(compare));
  }
  while (runs.length > 1) {
    const merged: Item[][] = [];
    for (let index = 0; index < runs.length; index += 2) {
      const left = runs[index] as Item[];
      const right = runs[index + 1];
      if (!right) {
        merged.push(left);
        continue;
      }
      const run: Item[] = [];
      let leftIndex = 0;
      let rightIndex = 0;
      while (leftIndex < left.length && rightIndex < right.length) {
        if (run.length % SORT_STRETCH === 0) yield;
        // Ties keep the earlier run's item first, which is what makes the
        // merge stable.
        if (compare(right[rightIndex] as Item, left[leftIndex] as Item) < 0) {
          run.push(right[rightIndex] as Item);
          rightIndex += 1;
        } else {
          run.push(left[leftIndex] as Item);
          leftIndex += 1;
        }
      }
      while (leftIndex < left.length) {
        run.push(left[leftIndex] as Item);
        leftIndex += 1;
      }
      while (rightIndex < right.length) {
        run.push(right[rightIndex] as Item);
        rightIndex += 1;
      }
      merged.push(run);
    }
    runs = merged;
  }
  return runs[0] ?? [];
}
