import { describe, expect, it } from "vitest";
import { assessMergeRisk } from "./merge-risk";

/** Builds a changed file of a given size. */
function file(path: string, additions = 10, deletions = 0) {
  return { path, additions, deletions };
}

/** Lists the titles of the reasons found for a set of paths. */
function reasonsFor(...paths: string[]) {
  return assessMergeRisk({
    files: paths.map((path) => file(path)),
    changedLines: 10,
    findings: [],
  }).reasons.map(({ title }) => title);
}

describe("assessMergeRisk", () => {
  it("is low when nothing stands out", () => {
    expect(
      assessMergeRisk({
        files: [file("src/button.tsx")],
        changedLines: 10,
        findings: [{ severity: "low" }],
      }),
    ).toEqual({ level: "low", reasons: [] });
  });

  it.each([
    ["critical", "high"],
    ["high", "high"],
    ["medium", "medium"],
    ["low", "low"],
  ])("weighs one %s finding as %s", (severity, level) => {
    expect(
      assessMergeRisk({ files: [], changedLines: 10, findings: [{ severity }] })
        .level,
    ).toBe(level);
  });

  it("says when the findings are those of an earlier revision", () => {
    const [reason] = assessMergeRisk({
      files: [],
      changedLines: 10,
      findings: [{ severity: "high" }],
      findingsOutdated: true,
    }).reasons;
    expect(reason?.detail).toBe(
      "Reported by the AI review of an earlier revision",
    );
  });

  it("names every serious finding in one leading reason", () => {
    const risk = assessMergeRisk({
      files: [file("package.json")],
      changedLines: 500,
      findings: [{ severity: "medium" }, { severity: "critical" }],
    });
    expect(risk.level).toBe("high");
    expect(risk.reasons.map(({ title }) => title)).toEqual([
      "1 critical, 1 medium findings",
      "500 changed lines to review",
      "Changes dependencies",
    ]);
  });

  it("names the bot whose findings are still open", () => {
    const { level, reasons } = assessMergeRisk({
      files: [],
      changedLines: 10,
      findings: [],
      botFindings: [
        { bot: "CodeRabbit", severity: "high" },
        { bot: "CodeRabbit", severity: "low" },
        { bot: "CodeRabbit", severity: "high" },
        { bot: "GitHub Copilot" },
      ],
    });
    expect(level).toBe("high");
    expect(reasons.map(({ title }) => title)).toEqual([
      "2 high findings from CodeRabbit",
    ]);
  });

  it("is high when several moderate reasons meet", () => {
    const two = [file("drizzle/0001_a.sql"), file("src/a.test.ts")];
    expect(
      assessMergeRisk({ files: two, changedLines: 500, findings: [] }).level,
    ).toBe("medium");
    expect(
      assessMergeRisk({
        files: [...two, file("Dockerfile")],
        changedLines: 500,
        findings: [],
      }).level,
    ).toBe("high");
  });

  it("weighs size by the lines there are to read", () => {
    const levels = [399, 400, 1_500].map(
      (changedLines) =>
        assessMergeRisk({ files: [], changedLines, findings: [] }).level,
    );
    expect(levels).toEqual(["low", "medium", "high"]);
  });

  it.each([
    ["db/schema.rb", "Changes the database"],
    ["db/migrate/20260101_add_refunds.rb", "Changes the database"],
    ["app/migrations/0002_add.py", "Changes the database"],
    ["src/server/auth.ts", "Changes who can sign in or what they may do"],
    ["src/auth/token.ts", "Changes who can sign in or what they may do"],
    ["src/billing/plan.ts", "Changes payments"],
    [".github/workflows/ci.yml", "Changes the build or deployment"],
    ["web.Dockerfile", "Changes the build or deployment"],
    ["services/api/go.mod", "Changes dependencies"],
    ["requirements.txt", "Changes dependencies"],
    ["services/api/requirements-dev.txt", "Changes dependencies"],
  ])("recognises %s", (path, title) => {
    expect(reasonsFor(path)).toEqual([title]);
  });

  it.each([
    "src/author.ts",
    "src/server/auth.test.ts",
    "docs/billing.md",
    "src/components/checkbox.tsx",
  ])("does not mistake %s for a sensitive file", (path) => {
    expect(reasonsFor(path)).toEqual([]);
  });

  it("asks for a test only when enough code changed without one", () => {
    const code = file("src/refund.ts", 60);
    const title = "No test changed";
    /** Lists the titles of the reasons a 60-line change gets. */
    const titles = (files: ReturnType<typeof file>[]) =>
      assessMergeRisk({ files, changedLines: 60, findings: [] }).reasons.map(
        (reason) => reason.title,
      );
    expect(titles([code])).toEqual([title]);
    expect(titles([file("src/refund.ts", 0, 60)])).toEqual([title]);
    expect(titles([code, file("tests/test_refund.py")])).toEqual([]);
    expect(titles([file("src/refund.ts", 20)])).toEqual([]);
    expect(titles([file("docs/guide.json", 600)])).toEqual([]);
  });

  it("names the first file of an area and counts the rest", () => {
    const [reason] = assessMergeRisk({
      files: [file("a.sql"), file("b.sql"), file("c.sql")],
      changedLines: 30,
      findings: [],
    }).reasons;
    expect(reason?.detail).toBe("a.sql and 2 other files");
  });
});
