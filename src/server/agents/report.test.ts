import { expect, it } from "vitest";
import { findingsReport, inboxReport, reviewReport } from "./report";

type Findings = Parameters<typeof findingsReport>[0];
type Workspace = Parameters<typeof reviewReport>[0];

const headSha = "a1b2c3d4e5f60000000000000000000000000000";
const nothing = { results: [], tools: [], total: 0 };

/** Builds a review from the parts a report reads. */
function reviewed(review: object) {
  return {
    status: "completed",
    outdatedHeadSha: null,
    checks: [],
    findings: [],
    ...review,
  } as unknown as Findings["review"];
}

/** Builds a finding from the parts a report reads. */
function finding(parts: object) {
  return {
    title: "Refunds can exceed the payment",
    body: "The amount is never compared.",
    severity: "high",
    category: "bug",
    path: "src/refund.ts",
    startLine: 12,
    endLine: 14,
    earlierRevision: null,
    guidelinePath: null,
    suggestionCode: null,
    locations: [],
    ...parts,
  };
}

it("writes a finding with everything needed to fix it", () => {
  expect(
    findingsReport({
      headSha,
      review: reviewed({
        checks: [
          {
            name: "Changelog",
            outcome: "failed",
            explanation: "No entry.",
            accepted: false,
          },
          { name: "Tests", outcome: "failed", explanation: "", accepted: true },
          { name: "Docs", outcome: "passed", explanation: "", accepted: false },
        ],
        findings: [
          finding({
            guidelinePath: "AGENTS.md",
            suggestionCode: "const note = `\n```\n`;",
            locations: [
              { path: "src/refund.ts", startLine: 12, endLine: 14 },
              { path: "src/pay.ts", startLine: 3, endLine: 3 },
            ],
          }),
        ],
      }),
      scan: {
        tools: ["Linter"],
        total: 1,
        results: [
          {
            id: "0",
            unitId: "unit",
            tool: "Linter",
            rule: null,
            level: "error",
            message: "Never awaited",
            path: "src/refund.ts",
            line: 13,
            helpUrl: null,
          },
        ],
      },
    }),
  ).toBe(`Reviewed revision: a1b2c3d4

## Findings (1)

### Refunds can exceed the payment
high, bug, src/refund.ts:12-14
Enforces the guideline AGENTS.md.
Also at src/pay.ts:3.

The amount is never compared.

Suggested:
\`\`\`\`
const note = \`
\`\`\`
\`;
\`\`\`\`

## Checks not met (1)

- Changelog: No entry.

## From CI (1)

- error, src/refund.ts:13, Linter: Never awaited`);
});

it("says how many CI results it leaves out", () => {
  const report = findingsReport({
    headSha,
    review: null,
    scan: {
      results: [
        {
          level: "error",
          line: 13,
          message: "Never awaited",
          path: "src/refund.ts",
          rule: null,
          tool: "Linter",
          unitIds: [],
        },
      ] as never,
      tools: ["Linter"],
      total: 3,
    },
  });
  expect(report).toContain("## From CI (3)");
  expect(report).toMatch(/2 more results not listed here\.$/);
});

it("says which revision its findings are about", () => {
  /** Reports the first line for a review. */
  const status = (review: Findings["review"]) =>
    findingsReport({ headSha, review, scan: nothing }).split("\n")[0];
  expect(status(null)).toBe("No AI review of this pull request yet.");
  expect(status(reviewed({ status: "running" }))).toContain("is running");
  expect(status(reviewed({ status: "failed" }))).toContain("did not finish");
  expect(status(reviewed({ outdatedHeadSha: "f".repeat(40) }))).toBe(
    "The newest revision, a1b2c3d4, has no AI review yet. This is what still applies from the review of ffffffff.",
  );
  expect(
    findingsReport({ headSha: undefined, review: null, scan: nothing }),
  ).toContain("not prepared");
});

it("lists the units that are not signed off", () => {
  const unit = {
    name: "refund",
    path: "src/refund.ts",
    startLine: 1,
    endLine: 9,
    status: "pending",
    changedSinceSignOff: false,
  };
  const workspace = {
    pullRequest: {
      title: "Refund partial orders",
      webUrl: "https://github.com/acme/shop/pull/12",
      state: "open",
      sourceBranch: "refunds",
      targetBranch: "main",
    },
    snapshot: { headSha },
    units: [
      { ...unit, status: "signed_off" },
      { ...unit, name: "price", changedSinceSignOff: true },
      { ...unit, name: "tax", status: "waiting" },
      ...Array.from({ length: 200 }, () => unit),
    ],
  } as unknown as Workspace;
  const report = reviewReport(workspace);
  expect(report).toContain("Signed off: 1 of 203 units");
  expect(report).toContain(
    "- price in src/refund.ts:1-9 (changed since it was signed off)",
  );
  expect(report).toContain(
    "- tax in src/refund.ts:1-9 (waiting for an answer from the author)",
  );
  expect(report.split("\n").at(-1)).toBe("- and 2 more");
  expect(reviewReport({ ...workspace, snapshot: null } as Workspace)).toContain(
    "has not prepared it yet",
  );
});

it("says when the inbox is empty", () => {
  expect(inboxReport([], new Map())).toBe("The inbox is empty.");
});
