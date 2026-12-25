import { expect, it } from "vitest";
import { type MergeCheckConditions, mergeCheckVerdict } from "./merge-check";

const units = { signed: 1, total: 3 };
const clean = { finished: true, critical: 0, high: 0 };

/** Names the conditions of one case. */
function requiring(
  severity: MergeCheckConditions["severity"],
  signOffs = false,
) {
  return { severity, signOffs };
}

it.each([
  [
    "waits for a review",
    requiring("critical"),
    { units },
    "pending",
    "Waiting for an AI review of this revision",
  ],
  [
    "fails on a critical finding",
    requiring("critical", true),
    { review: { ...clean, critical: 1, high: 2 }, units },
    "failure",
    "1 open finding: 1 critical",
  ],
  [
    "counts high findings when they matter",
    requiring("high"),
    { review: { ...clean, critical: 1, high: 2 }, units },
    "failure",
    "3 open findings: 1 critical, 2 high",
  ],
  [
    "fails on what an unfinished review found",
    requiring("critical"),
    { review: { finished: false, critical: 1, high: 0 }, units },
    "failure",
    "1 open finding: 1 critical",
  ],
  [
    "does not pass on half a review",
    requiring("critical"),
    { review: { ...clean, finished: false }, units },
    "pending",
    "The AI review did not cover every file; run it again",
  ],
  [
    "waits for sign-offs",
    requiring("high", true),
    { review: clean, units },
    "pending",
    "Waiting for every unit to be signed off",
  ],
  [
    "needs no review when only sign-offs count",
    requiring(null, true),
    { units: { signed: 3, total: 3 } },
    "success",
    "Every unit is signed off",
  ],
  [
    "passes when both are met",
    requiring("high", true),
    { review: clean, units: { signed: 3, total: 3 } },
    "success",
    "No critical or high finding is open. Every unit is signed off",
  ],
] as const)("%s", (_name, conditions, facts, state, description) => {
  expect(mergeCheckVerdict(conditions, facts)).toEqual({ state, description });
  // GitHub refuses a longer one.
  expect(description.length).toBeLessThanOrEqual(140);
});
