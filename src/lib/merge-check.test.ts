import { expect, it } from "vitest";
import { type MergeCheckConditions, mergeCheckVerdict } from "./merge-check";

const units = { signed: 1, total: 3 };
const checks = { failed: 0, undecided: 0, missing: 0 };
const clean = { finished: true, critical: 0, high: 0, checks };

/** Names the conditions of one case. */
function requiring(
  severity: MergeCheckConditions["severity"],
  signOffs = false,
  checks = false,
) {
  return { severity, checks, signOffs };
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
    "says that the review it waits for is running",
    requiring("critical"),
    { reviewing: true, paused: true, units },
    "pending",
    "An AI review of this revision is running",
  ],
  [
    "asks for a review when no automatic one will come",
    requiring("critical"),
    { paused: true, units },
    "pending",
    "Automatic reviews are paused; start one in ReviewDuck",
  ],
  [
    "says until when the allowance for reviews is used up",
    requiring("critical"),
    { allowanceResetsAt: new Date("2027-01-01"), paused: true, units },
    "pending",
    "Not reviewed: the monthly AI allowance is used up until January 1",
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
    { review: { ...clean, finished: false, critical: 1 }, units },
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
  [
    "names every reason to fail",
    requiring("high", true, true),
    {
      review: { ...clean, high: 1, checks: { ...checks, failed: 2 } },
      units,
    },
    "failure",
    "1 open finding: 1 high. 2 checks failed",
  ],
  [
    "does not pass a check that did not run",
    requiring(null, false, true),
    { review: { ...clean, checks: { ...checks, missing: 1 } }, units },
    "pending",
    "The AI review did not run every check; run it again",
  ],
  [
    "leaves an undecided check to a reviewer",
    requiring(null, false, true),
    { review: { ...clean, checks: { ...checks, undecided: 1 } }, units },
    "pending",
    "1 check could not be decided and needs a reviewer",
  ],
  [
    "judges checks alone on an unfinished review",
    requiring(null, false, true),
    { review: { ...clean, finished: false }, units },
    "success",
    "Every check passes",
  ],
] as const)("%s", (_name, conditions, facts, state, description) => {
  expect(mergeCheckVerdict(conditions, facts)).toEqual({ state, description });
  // GitHub refuses a longer one.
  expect(description.length).toBeLessThanOrEqual(140);
});
