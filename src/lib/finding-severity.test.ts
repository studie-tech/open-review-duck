import { expect, it } from "vitest";
import { FINDING_SEVERITIES, meetsSeverity } from "./finding-severity";

it.each([
  ["low", ["critical", "high", "medium", "low"]],
  ["medium", ["critical", "high", "medium"]],
  ["high", ["critical", "high"]],
] as const)("keeps findings of %s severity and above", (threshold, kept) => {
  expect(
    FINDING_SEVERITIES.filter((severity) => meetsSeverity(severity, threshold)),
  ).toEqual(kept);
});
