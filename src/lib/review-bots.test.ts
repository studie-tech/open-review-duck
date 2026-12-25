import { describe, expect, it } from "vitest";
import {
  botFindingLabel,
  parseBotFinding,
  reviewBotName,
  severityRank,
  threadBotFinding,
} from "./review-bots";

describe("reviewBotName", () => {
  it.each([
    ["coderabbitai[bot]", true, "CodeRabbit"],
    ["Copilot", true, "GitHub Copilot"],
    ["house-rules[bot]", true, "house-rules"],
    ["house-rules[bot]", undefined, "house-rules"],
    ["Mirror", true, "Mirror"],
  ])("names the app account %s", (author, authorIsBot, name) => {
    expect(reviewBotName({ author, authorIsBot })).toBe(name);
  });

  it("recognises a review bot that writes from an ordinary account", () => {
    expect(reviewBotName({ author: "CodeRabbitAI" })).toBe("CodeRabbit");
  });

  it.each(["ada", "Claude", "constructor"])(
    "takes %s for a person unless the provider says otherwise",
    (author) => {
      expect(reviewBotName({ author })).toBeUndefined();
    },
  );
});

describe("parseBotFinding", () => {
  it.each([
    [
      "CodeRabbit with a badge image",
      '<!-- coderabbit-ai-generated:v1 -->\n\n**<picture><img src="https://example.test/major-16.svg" width="16" alt=""></picture> Major** · **Data Integrity & Integration** · **Quick win**\n\n**Do not resolve a legacy row ID to different code.**\n\nThe lookup is critical here.',
      {
        severity: "high",
        title: "Do not resolve a legacy row ID to different code",
      },
    ],
    [
      "CodeRabbit with emoji labels and a folded analysis",
      "_🎯 Functional Correctness_ | _🟡 Minor_ | _⚡ Quick win_\n\n<details>\n<summary>🧩 Analysis chain</summary>\n\n```shell\nrg critical\n```\n\n</details>\n\n**Trim `account` before submission.**\n\nMore.",
      { severity: "medium", title: "Trim account before submission" },
    ],
    [
      "Codex",
      "**<sub><sub>![P1 Badge](https://example.test/P1-orange)</sub></sub>  Keep the lock until the write lands**\n\nWhen two writers race.",
      { severity: "high", title: "Keep the lock until the write lands" },
    ],
    [
      "Greptile",
      '<a href="#"><img alt="P2" src="https://example.test/p2.svg" align="top"></a> **Unused argument**\n\nIt is never read.',
      { severity: "medium", title: "Unused argument" },
    ],
    [
      "Gemini Code Assist",
      "![security-critical](https://example.test/c.svg) ![critical](https://example.test/d.svg)\n\nThe query is built from user input.",
      {
        severity: "critical",
        title: "The query is built from user input",
      },
    ],
    [
      "Cursor Bugbot",
      "### Stale cache after rename\n\n**High Severity**\n\n<!-- DESCRIPTION START -->\nThe key keeps the old name.",
      { severity: "high", title: "Stale cache after rename" },
    ],
    [
      "GitHub Copilot, which states none",
      "The variable `total_cents` is critical and never reset.\n\n```suggestion\nconst total_cents = 0;\n```",
      { title: "The variable total_cents is critical and never reset" },
    ],
  ])("reads %s", (_, body, expected) => {
    expect(parseBotFinding(body)).toEqual(expected);
  });

  it("does not take a severity from the explanation", () => {
    expect(
      parseBotFinding("One\n\nTwo\n\nThree\n\nFour\n\nCritical").severity,
    ).toBeUndefined();
  });

  it("reads a union type in a title as prose", () => {
    expect(parseBotFinding("**Return `string | low` here.**\n\nMore")).toEqual({
      title: "Return string | low here",
    });
  });

  it("shortens a long opening line", () => {
    const { title } = parseBotFinding("word ".repeat(80));
    expect(title).toHaveLength(160);
    expect(title?.endsWith("…")).toBe(true);
  });

  it("reads past a comment, a fold and a code block, whatever they enclose", () => {
    expect(
      parseBotFinding(
        [
          "<!-- <details> `hidden` -->",
          "<details><summary>Analysis</summary>",
          "<details><summary>Example</summary>Folded</details>",
          "Critical",
          "</details>",
          "```ts",
          "for (let i = 0; i < critical; i++) {}",
          "```",
          "_🟡 Minor_",
          "**Bound the loop**",
          "<!-- never closed",
          "**Hidden**",
        ].join("\n"),
      ),
    ).toEqual({ severity: "medium", title: "Bound the loop" });
  });

  it("reads a badge whichever way its label is quoted", () => {
    expect(
      parseBotFinding("<img alt='P1' src='p1.svg'> Hold the lock"),
    ).toEqual({ severity: "high", title: "Hold the lock" });
  });

  it("reads no label from a code block, however its fence is closed", () => {
    for (const close of ["```", "````", ""]) {
      expect(
        parseBotFinding(`**Keep the lock**\n\n\`\`\`text\nCritical\n${close}`),
      ).toEqual({ title: "Keep the lock" });
    }
  });

  it("does not read quoted markup as a fold or a badge", () => {
    expect(
      parseBotFinding("**Escape the `<details>` tag**\n\n**High Severity**"),
    ).toEqual({ severity: "high", title: "Escape the <details> tag" });
    expect(
      parseBotFinding('Show ``<img alt="P0">`` or `![P0](/p0.svg)` as text'),
    ).toEqual({ title: 'Show <img alt="P0"> or ![P0](/p0.svg) as text' });
  });

  it("reports nothing for an empty comment", () => {
    expect(parseBotFinding("<!-- marker -->")).toEqual({});
  });
});

describe("threadBotFinding", () => {
  const comments = [
    { author: "coderabbitai[bot]", authorIsBot: true, body: "**Minor**\n\nA" },
    { author: "ada", body: "Fixed" },
  ];

  it("reads the finding of the bot that started the conversation", () => {
    expect(threadBotFinding({ comments })).toEqual({
      bot: "CodeRabbit",
      severity: "medium",
      title: "A",
    });
  });

  it("ignores a bot that only replied", () => {
    expect(
      threadBotFinding({ comments: [...comments].reverse() }),
    ).toBeUndefined();
  });

  it("ignores what a reviewer published through an app account", () => {
    expect(
      threadBotFinding({ comments, publishedThroughReviewDuck: true }),
    ).toBeUndefined();
  });
});

describe("botFindingLabel", () => {
  it("names the severity when the bot stated one", () => {
    expect(botFindingLabel({ bot: "CodeRabbit", severity: "high" })).toBe(
      "high severity finding from CodeRabbit",
    );
    expect(botFindingLabel({ bot: "Codex" })).toBe("comment from Codex");
  });
});

describe("severityRank", () => {
  it("puts an unstated severity last", () => {
    expect(
      ["low", undefined, "critical", "medium", "high"].sort(
        (left, right) => severityRank(left) - severityRank(right),
      ),
    ).toEqual(["critical", "high", "medium", "low", undefined]);
  });
});
