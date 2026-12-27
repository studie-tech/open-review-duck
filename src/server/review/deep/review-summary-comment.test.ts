import { describe, expect, it } from "vitest";
import {
  isReviewSummaryComment,
  reviewSummaryComment,
} from "./review-summary-comment";

const headSha = "abcdef1234567890";
const files = { reviewed: 3, unchanged: 0, skipped: 0, failed: 0 };

/** Builds a finding with only what a test cares about spelled out. */
function finding(overrides: Record<string, unknown> = {}) {
  return {
    severity: "high",
    title: "Refund ignores the currency",
    path: "src/refund.ts",
    startLine: 12,
    endLine: null,
    ...overrides,
  };
}

describe("reviewSummaryComment", () => {
  it("lists what the review found, most severe count first", () => {
    const comment = reviewSummaryComment({
      headSha,
      files,
      checks: [],
      addressed: 0,
      findings: [
        finding(),
        finding({
          severity: "low",
          title: "Unused import",
          startLine: 1,
          endLine: 2,
        }),
        finding({ title: "Refund is not retried", startLine: 30 }),
      ],
      reviewUrl: "https://reviewduck.example/review/import?url=pr",
    });
    expect(comment).toBe(
      [
        "### ReviewDuck found 3 issues: 2 high, 1 low",
        "",
        "- **high** Refund ignores the currency (`src/refund.ts:12`)",
        "- **low** Unused import (`src/refund.ts:1-2`)",
        "- **high** Refund is not retried (`src/refund.ts:30`)",
        "",
        "Reviewed 3 files at `abcdef123`.",
        "",
        "[Review in ReviewDuck](https://reviewduck.example/review/import?url=pr)",
        "",
        "<!-- reviewduck:review-summary -->",
      ].join("\n"),
    );
    expect(isReviewSummaryComment(comment)).toBe(true);
  });

  it("says so when nothing was found, and what was not covered", () => {
    const comment = reviewSummaryComment({
      headSha,
      files: { reviewed: 5, unchanged: 2, skipped: 4, failed: 1 },
      checks: [],
      addressed: 2,
      findings: [],
    });
    expect(comment).toContain("### ReviewDuck found no issues so far\n");
    expect(comment).toContain(
      "Reviewed 5 files at `abcdef123`, 2 of them unchanged since an earlier review. 1 file not reviewed yet; the next review continues with it. Skipped 4 files. 2 earlier findings addressed.",
    );
    expect(comment).not.toContain("Review in ReviewDuck");
  });

  it("counts the findings it does not list", () => {
    const comment = reviewSummaryComment({
      headSha,
      files,
      checks: [],
      addressed: 0,
      findings: Array.from({ length: 23 }, () => finding()),
    });
    expect(comment.match(/\*\*high\*\*/g)).toHaveLength(20);
    expect(comment).toContain("- and 3 more");
  });

  it("keeps a title from notifying people, linking or adding markup", () => {
    const comment = reviewSummaryComment({
      headSha,
      files,
      checks: [],
      addressed: 0,
      findings: [
        finding({
          title:
            "@octocat see #42\n<img src=x> [go](https://evil.example) **now**",
        }),
      ],
    });
    const line = comment.split("\n").find((text) => text.startsWith("- "));
    expect(line).not.toMatch(/@octocat|#42|https:\/\//);
    expect(line).toContain("\\<img src=x\\>");
    expect(line).toContain("\\[go\\]");
    expect(line).toContain("\\*\\*now\\*\\*");
  });

  it("quotes a path that contains backticks", () => {
    expect(
      reviewSummaryComment({
        headSha,
        files,
        checks: [],
        addressed: 0,
        findings: [finding({ path: "src/a`b.ts" })],
      }),
    ).toContain("(`` src/a`b.ts:12 ``)");
  });

  it("does not take a reply that quotes the summary for the summary", () => {
    const comment = reviewSummaryComment({
      headSha,
      files,
      checks: [],
      addressed: 0,
      findings: [],
    });
    expect(isReviewSummaryComment(`${comment}\n\nThanks!`)).toBe(false);
    expect(isReviewSummaryComment("Looks good")).toBe(false);
  });

  it("names the checks that are not met", () => {
    const check = { explanation: "", accepted: false };
    const comment = reviewSummaryComment({
      headSha,
      files,
      checks: [
        { ...check, name: "Tests", outcome: "passed" },
        { ...check, name: "Docs", outcome: "failed", accepted: true },
        {
          ...check,
          name: "Changelog",
          outcome: "failed",
          explanation: "Ask @octocat for an entry.",
        },
        { ...check, name: "Rollback", outcome: "inconclusive" },
      ],
      addressed: 0,
      findings: [],
    });
    expect(comment).toContain(
      [
        "**Checks:** 2 of 4 checks met",
        "- **failed** Changelog: Ask @\u200boctocat for an entry.",
        "- **undecided** Rollback",
      ].join("\n"),
    );
  });
});
