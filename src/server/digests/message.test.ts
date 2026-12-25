import { describe, expect, it } from "vitest";
import type { PriorityInboxItem } from "~/lib/priority-inbox";
import { digestContents, digestMessage } from "./message";

const now = new Date("2026-03-10T08:00:00Z");
const appUrl = "https://reviewduck.example";

/** Builds one pull request someone asked the reviewer to look at. */
function requested(
  overrides: Partial<PriorityInboxItem> = {},
): PriorityInboxItem {
  return {
    additions: 10,
    assignedToViewer: true,
    authorLogin: "mira",
    deletions: 2,
    id: "one",
    number: 12,
    provider: "github",
    queuedAt: new Date("2026-03-07T08:00:00Z"),
    repositoryName: "web",
    repositoryOwner: "acme",
    signedUnits: 0,
    state: "open",
    title: "Round tax to the nearest cent",
    totalUnits: 4,
    ...overrides,
  };
}

/** Writes the message for an inbox. */
function message(...pullRequests: PriorityInboxItem[]) {
  return digestMessage(digestContents(pullRequests, now), appUrl);
}

describe("the digest message", () => {
  it("lists what waits for the reviewer and counts the rest", () => {
    expect(
      message(
        requested(),
        requested({ id: "two", assignedToViewer: false }),
        requested({ id: "three", signedUnits: 3, queuedAt: now }),
      ),
    ).toBe(
      [
        "*2 pull requests wait for you*",
        "• <https://reviewduck.example/review/three|Round tax to the nearest cent>",
        "   acme/web #12 · Finish 1 more unit",
        "• <https://reviewduck.example/review/one|Round tax to the nearest cent>",
        "   acme/web #12 · Review requested · waiting 3 days",
        "1 ready to start · <https://reviewduck.example/pullrequests|Open your inbox>",
      ].join("\n"),
    );
  });

  it("stays silent when nothing waits for the reviewer", () => {
    expect(message(requested({ assignedToViewer: false }))).toBeNull();
  });

  it("keeps a title from adding links or mentions", () => {
    expect(
      message(requested({ title: "<!channel> a|b & <https://x.test|y>" })),
    ).toContain(
      "/review/one|&lt;!channel&gt; a¦b &amp; &lt;https://x.test¦y&gt;>",
    );
  });

  it("caps a long list", () => {
    const text = message(
      ...Array.from({ length: 11 }, (_, index) =>
        requested({ id: `pull-${index}`, number: index }),
      ),
    );
    expect(text?.match(/•/gu)).toHaveLength(8);
    expect(text).toContain("*11 pull requests wait for you*");
    expect(text).toContain("3 more waiting for you");
  });
});
