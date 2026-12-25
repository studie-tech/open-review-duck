import { htmlAttribute } from "./html-attribute";

/** Severities a review finding can carry, the weightiest first. */
export const FINDING_SEVERITIES = [
  "critical",
  "high",
  "medium",
  "low",
] as const;

export type FindingSeverity = (typeof FINDING_SEVERITIES)[number];

/** What a review bot says about its finding ahead of explaining it. */
export interface BotFinding {
  severity?: FindingSeverity;
  /** The bot's own one-line statement of the problem. */
  title?: string;
}

/** A conversation as far as its first author is concerned. */
interface AuthoredThread {
  comments: readonly {
    author: string;
    authorIsBot?: boolean;
    body: string;
  }[];
  /** A reviewer published it from here, whichever account the provider names. */
  publishedThroughReviewDuck?: boolean;
}

/**
 * Review bots by the account they write from.
 *
 * GitHub marks every app account as a bot. Other providers show an ordinary
 * user, so these names are also how a bot is recognised there.
 */
const REVIEW_BOTS: Readonly<Record<string, string>> = {
  "chatgpt-codex-connector": "Codex",
  claude: "Claude",
  coderabbit: "CodeRabbit",
  coderabbitai: "CodeRabbit",
  copilot: "GitHub Copilot",
  "copilot-pull-request-reviewer": "GitHub Copilot",
  cursor: "Cursor Bugbot",
  "ellipsis-dev": "Ellipsis",
  "gemini-code-assist": "Gemini Code Assist",
  "github-actions": "GitHub Actions",
  "github-advanced-security": "GitHub Advanced Security",
  "graphite-app": "Graphite",
  "greptile-apps": "Greptile",
  "qodo-merge-pro": "Qodo",
  sonarqubecloud: "SonarQube Cloud",
  "sourcery-ai": "Sourcery",
};

/** Names shared with people, which only the provider can tell apart. */
const AMBIGUOUS_NAMES = new Set(["claude", "cursor"]);

/** Reads the words a bot labels its findings with on the shared scale. */
const SEVERITY_WORDS: Readonly<Record<string, FindingSeverity>> = {
  blocker: "critical",
  critical: "critical",
  p0: "critical",
  "security-critical": "critical",
  high: "high",
  major: "high",
  p1: "high",
  "security-high": "high",
  medium: "medium",
  minor: "medium",
  moderate: "medium",
  p2: "medium",
  "security-medium": "medium",
  info: "low",
  low: "low",
  nit: "low",
  nitpick: "low",
  p3: "low",
  trivial: "low",
};

/** A severity is announced at the top, never deep in the explanation. */
const LABEL_LINES = 4;
const MAX_TITLE_LENGTH = 160;

/** Encloses the words of a badge image, so they are not read as prose. */
const BADGE = "\u0000";

/** Mark where a folded section starts and ends. */
const FOLD_START = "\uE000";
const FOLD_END = "\uE001";

/** Encloses the number of a code span, whose text is not markup. */
const CODE = "\uE002";

/**
 * Comments, code and tags, whichever opens first.
 *
 * One pattern reads them in a single pass, so what one of them encloses is
 * never mistaken for another, and nothing new can form where one was removed.
 */
const MARKUP =
  /<!--[\s\S]*?(?:-->|(?![\s\S]))|^[ \t]*(`{3,}|~{3,})[\s\S]*?(?:^[ \t]*\1[`~]*[ \t]*$|(?![\s\S]))|(?<!`)(`+)(?!`)(?:(?!\n[ \t]*\n)[\s\S])+?(?<!`)\2(?!`)|<[^>]+>/gim;

/** Removes the suffix GitHub gives to app accounts. */
function accountName(author: string) {
  return author.replace(/\[bot\]$/i, "");
}

/** Names the bot behind a comment, or nothing when a person wrote it. */
export function reviewBotName(comment: {
  author: string;
  authorIsBot?: boolean;
}) {
  const name = accountName(comment.author);
  const key = name.trim().toLowerCase();
  const known = Object.hasOwn(REVIEW_BOTS, key) ? REVIEW_BOTS[key] : undefined;
  if (comment.authorIsBot || /\[bot\]$/i.test(comment.author)) {
    return known ?? name;
  }
  return AMBIGUOUS_NAMES.has(key) ? undefined : known;
}

/** Names the bot that started a conversation, or nothing when a person did. */
export function threadBotName(thread: AuthoredThread) {
  const [first] = thread.comments;
  return first && !thread.publishedThroughReviewDuck
    ? reviewBotName(first)
    : undefined;
}

/** Stands in for a piece of markup: a badge for an image, marks for a fold. */
function markupText(markup: string) {
  if (/^<details\b/i.test(markup)) return FOLD_START;
  if (/^<\/details\b/i.test(markup)) return FOLD_END;
  const label = /^<img\b/i.test(markup) && htmlAttribute(markup, "alt");
  return label ? `${BADGE}${label}${BADGE}` : "";
}

/** Leaves out folded sections, along with the ones inside them. */
function unfolded(text: string) {
  let depth = 0;
  let visible = "";
  for (const part of text.split(/([\uE000\uE001])/)) {
    if (part === FOLD_START) depth += 1;
    else if (part === FOLD_END) depth = Math.max(0, depth - 1);
    else if (depth === 0) visible += `${part}\n`;
  }
  return visible;
}

/** Keeps what a reader sees at a glance: badges as words, no folded parts. */
function visibleLines(body: string) {
  const spans: string[] = [];
  const text = body.replace(MARKUP, (markup, _fence, ticks?: string) =>
    ticks ? `${CODE}${spans.push(markup) - 1}${CODE}` : markupText(markup),
  );
  return unfolded(text)
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, `${BADGE}$1${BADGE}`)
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .split("\n")
    .map((line) =>
      line
        .replace(/\uE002(\d+)\uE002/g, (_, index) => spans[Number(index)] ?? "")
        .trim(),
    )
    .filter(Boolean);
}

/** Removes emphasis, headings and emoji around a label or a title. */
function plainText(text: string) {
  return text
    .replace(/^#{1,6}\s+/, "")
    .replace(/\*\*|__|~~/g, "")
    .replace(/(^|\s)[*_](?=\S)|(?<=\S)[*_](?=\s|$)/g, "$1")
    .replace(/`/g, "")
    .replace(/\p{Extended_Pictographic}|\uFE0F|\u200D/gu, "")
    .replace(/\s+/g, " ")
    .trim();
}

/** Reads one label, such as `Major`, `High Severity` or `P1 Badge`. */
function severityLabel(text: string) {
  const word = plainText(text)
    .replace(/\s*(?:severity|priority|badge)$/i, "")
    .replace(/^(?:severity|priority):\s*/i, "")
    .toLowerCase();
  return Object.hasOwn(SEVERITY_WORDS, word) ? SEVERITY_WORDS[word] : undefined;
}

/** Separates the badges on a line from the text beside them. */
function readBadges(line: string) {
  const parts = line.split(BADGE);
  return {
    badges: parts.filter((_, index) => index % 2 === 1),
    text: parts.filter((_, index) => index % 2 === 0).join(" "),
  };
}

/** Lists the labels on a line such as `_Bug_ | _Major_`; prose has none. */
function readLabels(text: string) {
  const parts = text.split(/\s*[|·]\s*/);
  return parts.length === 1 ||
    parts.every((part) => /^([*_]{1,2}).+\1$/.test(part.trim()))
    ? parts
    : [];
}

/** Shortens a title to what fits on a line or two. */
function shorten(title: string) {
  return title.length > MAX_TITLE_LENGTH
    ? `${title.slice(0, MAX_TITLE_LENGTH - 1).trimEnd()}…`
    : title;
}

/**
 * Reads what a review bot reports from the way it opens its comment.
 *
 * Bots state a severity in words, as a badge or as a priority, and mostly put
 * a title before the explanation. What a comment leaves out stays absent: a
 * severity is never guessed from the prose.
 */
export function parseBotFinding(body: string): BotFinding {
  let severity: FindingSeverity | undefined;
  let title: string | undefined;
  for (const [index, line] of visibleLines(body).entries()) {
    if (index >= LABEL_LINES && title) break;
    const { badges, text } = readBadges(line);
    const listed = readLabels(text);
    if (index < LABEL_LINES && !severity) {
      const badge = badges.map(severityLabel).find(Boolean);
      severity = badge ?? listed.map(severityLabel).find(Boolean);
      if (severity && !badge) continue;
    }
    // A line that lists several labels introduces the title below it.
    if (title || listed.length > 1) continue;
    title = plainText(/^\*\*(?=\S)(.+?)\*\*/.exec(text)?.[1] ?? text).replace(
      /[:.]$/,
      "",
    );
  }
  return {
    ...(severity && { severity }),
    ...(title && { title: shorten(title) }),
  };
}

/** Orders severities from the weightiest, with an unstated one last. */
export function severityRank(severity: string | undefined) {
  const rank = (FINDING_SEVERITIES as readonly string[]).indexOf(
    severity ?? "",
  );
  return rank < 0 ? FINDING_SEVERITIES.length : rank;
}

/** Reads the finding a conversation was started for, when a bot started it. */
export function threadBotFinding(thread: AuthoredThread) {
  const bot = threadBotName(thread);
  const [first] = thread.comments;
  return bot && first ? { bot, ...parseBotFinding(first.body) } : undefined;
}

/** Says what a bot reported, for whoever cannot see its badge. */
export function botFindingLabel(finding: BotFinding & { bot: string }) {
  return finding.severity
    ? `${finding.severity} severity finding from ${finding.bot}`
    : `comment from ${finding.bot}`;
}
