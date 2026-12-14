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
