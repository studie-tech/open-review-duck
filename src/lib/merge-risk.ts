import { countLabel } from "~/lib/plural";

export type MergeRiskLevel = "low" | "medium" | "high";

/** One fact about the pull request that makes merging it riskier. */
export interface MergeRiskReason {
  level: Exclude<MergeRiskLevel, "low">;
  title: string;
  detail: string;
}

export interface MergeRisk {
  level: MergeRiskLevel;
  /** The facts behind the level, the weightiest first. */
  reasons: MergeRiskReason[];
}

interface RiskFile {
  path: string;
  additions: number;
  deletions: number;
}

/** Beyond this many lines a reader starts to miss defects. */
const MANY_CHANGED_LINES = 400;
/** Beyond this many lines the change deserves more than one sitting. */
const VERY_MANY_CHANGED_LINES = 1_500;
/** A smaller code change is not expected to bring its own test. */
const LINES_THAT_NEED_TESTS = 50;
/** This many moderate reasons together weigh as much as one serious one. */
const REASONS_THAT_ADD_UP = 3;

/** Where tests live by the conventions of the supported languages. */
const TEST_FILE =
  /(?:^|\/)(?:tests?|__tests__|specs?|e2e)\/|[._-](?:test|spec)\.[^/]+$|(?:^|\/)test_[^/]+$|(?:Test|Tests|Spec)\.[a-z]+$/;

/** Whether a path names a test by its directory or file name. */
export function isTestFile(path: string) {
  return TEST_FILE.test(path);
}

const CODE_FILE =
  /\.(?:[cm]?[jt]sx?|vue|svelte|py|rb|go|rs|java|kts?|scala|cs|fs|php|swift|mm?|c|cc|cpp|cxx|h|hpp|ex|exs|erl|dart|lua|pl|sh|sql)$/i;

/** Files to read rather than run. A `requirements.txt` is a manifest. */
const PROSE_FILE =
  /(?:^|\/)(?!requirements[^/]*\.txt$)[^/]+\.(?:md|mdx|rst|txt|adoc)$/i;

/** Parts of a repository where a mistake costs more than elsewhere. */
const SENSITIVE_AREAS: readonly { title: string; pattern: RegExp }[] = [
  {
    title: "Changes the database",
    pattern:
      /(?:^|\/)(?:migrations?|migrate)\/|\.(?:sql|prisma)$|(?:^|\/)schema\.(?:rb|ts|py)$/i,
  },
  {
    title: "Changes who can sign in or what they may do",
    pattern:
      /(?:^|[/._-])(?:auth|oauth|authn|authz|authentication|authorization|permissions?|rbac|login|crypto|secrets?)(?=[/._-])/i,
  },
  {
    title: "Changes payments",
    pattern: /(?:^|[/._-])(?:billing|payments?|invoices?)(?=[/._-])/i,
  },
  {
    title: "Changes the build or deployment",
    pattern:
      /^\.github\/(?:workflows|actions)\/|(?:^|\/)(?:\.gitlab-ci\.ya?ml|azure-pipelines\.ya?ml|Jenkinsfile|(?:docker-)?compose[^/]*\.ya?ml|vercel\.json)$|(?:^|\/)(?:[^/]*\.)?Dockerfile(?:\.[^/]*)?$|\.tf$/i,
  },
  {
    title: "Changes dependencies",
    pattern:
      /(?:^|\/)(?:package\.json|requirements[^/]*\.txt|pyproject\.toml|go\.mod|Cargo\.toml|Gemfile|pom\.xml|build\.gradle(?:\.kts)?|composer\.json)$|\.csproj$/i,
  },
];

/** Names the first path and counts the others. */
function namePaths(paths: readonly string[]) {
  const [first = "", ...others] = paths;
  return others.length > 0
    ? `${first} and ${countLabel(others.length, "other file")}`
    : first;
}

/** Counts findings by severity, leaving out the minor ones. */
function findingReasons(
  findings: readonly { severity?: string }[],
  source: { author?: string; detail: string },
): MergeRiskReason[] {
  const counts = (["critical", "high", "medium"] as const)
    .map((severity) => ({
      severity,
      count: findings.filter((finding) => finding.severity === severity).length,
    }))
    .filter(({ count }) => count > 0);
  const [worst] = counts;
  if (!worst) return [];
  const total = counts.reduce((sum, { count }) => sum + count, 0);
  const counted = counts
    .map(({ count, severity }) => `${count} ${severity}`)
    .join(", ");
  return [
    {
      level: worst.severity === "medium" ? "medium" : "high",
      title: `${counted} ${total === 1 ? "finding" : "findings"}${source.author ? ` from ${source.author}` : ""}`,
      detail: source.detail,
    },
  ];
}

/** Weighs what each review bot still has open on the pull request. */
function botFindingReasons(
  findings: readonly { bot: string; severity?: string }[],
) {
  return [...new Set(findings.map(({ bot }) => bot))].flatMap((author) =>
    findingReasons(
      findings.filter(({ bot }) => bot === author),
      { author, detail: "Still open on the pull request" },
    ),
  );
}

/** Weighs how much there is to read. */
function sizeReasons(changedLines: number): MergeRiskReason[] {
  if (changedLines < MANY_CHANGED_LINES) return [];
  return [
    {
      level: changedLines >= VERY_MANY_CHANGED_LINES ? "high" : "medium",
      title: `${changedLines.toLocaleString("en-US")} changed lines to review`,
      detail: "Defects are easier to miss in a large change",
    },
  ];
}

/** Weighs which parts of the repository the change reaches. */
function areaReasons(files: readonly RiskFile[]): MergeRiskReason[] {
  const paths = files
    .map(({ path }) => path)
    .filter((path) => !TEST_FILE.test(path) && !PROSE_FILE.test(path));
  return SENSITIVE_AREAS.flatMap(({ title, pattern }) => {
    const matches = paths.filter((path) => pattern.test(path));
    return matches.length > 0
      ? [{ level: "medium" as const, title, detail: namePaths(matches) }]
      : [];
  });
}

/** Weighs a code change that arrives without a test. */
function testReasons(files: readonly RiskFile[]): MergeRiskReason[] {
  if (files.some(({ path }) => TEST_FILE.test(path))) return [];
  const codeLines = files
    .filter(({ path }) => CODE_FILE.test(path))
    .reduce((sum, file) => sum + file.additions + file.deletions, 0);
  if (codeLines < LINES_THAT_NEED_TESTS) return [];
  return [
    {
      level: "medium",
      title: "No test changed",
      detail: `${codeLines.toLocaleString("en-US")} lines of code changed without one`,
    },
  ];
}

/**
 * Judges how risky a pull request is to merge, from facts a reader can check.
 *
 * The level is never a score: it is high when one reason is serious or several
 * moderate ones meet, and each reason names what it was read from.
 */
export function assessMergeRisk(input: {
  files: readonly RiskFile[];
  /** Lines the reviewer is asked to read, without moved or generated code. */
  changedLines: number;
  findings: readonly { severity: string }[];
  /** Whether the findings are those of an earlier revision. */
  findingsOutdated?: boolean;
  /** What other review bots reported and nobody resolved yet. */
  botFindings?: readonly { bot: string; severity?: string }[];
}): MergeRisk {
  const reasons = [
    ...findingReasons(input.findings, {
      detail: input.findingsOutdated
        ? "Reported by the AI review of an earlier revision"
        : "Reported by the AI review of this revision",
    }),
    ...botFindingReasons(input.botFindings ?? []),
    ...sizeReasons(input.changedLines),
    ...areaReasons(input.files),
    ...testReasons(input.files),
  ].sort(
    (left, right) =>
      Number(right.level === "high") - Number(left.level === "high"),
  );
  const serious = reasons.some(({ level }) => level === "high");
  return {
    level:
      serious || reasons.length >= REASONS_THAT_ADD_UP
        ? "high"
        : reasons.length > 0
          ? "medium"
          : "low",
    reasons,
  };
}
