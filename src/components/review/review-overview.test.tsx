// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ComponentProps } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  overviewAiReviewState,
  overviewFindings,
  ReviewOverview,
} from "./review-overview";

// Keep the real Markdown renderer while avoiding Next's async chunk loader.
vi.mock(
  "./review-workspace-markdown",
  async () => import("./provider-comment-body"),
);

afterEach(cleanup);

type OverviewProps = ComponentProps<typeof ReviewOverview>;

const pullRequest: OverviewProps["pullRequest"] = {
  id: "pr-12",
  number: 12,
  title: "Show the final combat log",
  description: "",
  state: "open",
  authorLogin: "Maya",
  sourceBranch: "fix/combat-log",
  targetBranch: "main",
  headSha: "abc1234",
  baseSha: "def5678",
  webUrl: "https://github.com/acme/review/pull/12",
  archived: false,
  repositoryId: "repo-1",
  repositoryOwner: "acme",
  repositoryName: "review",
  repositoryWebUrl: "https://github.com/acme/review",
  provider: "github",
};

const concept: OverviewProps["concepts"][number]["concept"] = {
  id: "concept-1",
  stableKey: "concept:1",
  title: "Refund calculation and tests",
  rationale: null,
  reviewOrder: 0,
  changedLineCount: 42,
  fileCount: 2,
  oversized: false,
  dependencies: [],
  memberIds: ["unit-1"],
  status: "pending",
  signedMemberCount: 0,
};

const finding: OverviewProps["findings"][number] = {
  id: "finding-1",
  orderIndex: 0,
  severity: "high",
  category: "bug",
  state: "anchored",
  verdict: "not_refuted",
  verdictReason: null,
  path: "src/refund.ts",
  startLine: 12,
  endLine: null,
  anchorTier: null,
  anchorSide: "current",
  anchorAmbiguous: false,
  unitId: "unit-1",
  publishable: true,
  reportedBefore: false,
  earlierRevision: null,
  contentAvailable: true,
  title: "Refund ignores the currency",
  body: "",
  existingCode: "",
  suggestionCode: null,
  guidelinePath: null,
  locations: [],
};

const thread: OverviewProps["threads"][number] = {
  externalId: "thread-1",
  path: "src/refund.ts",
  line: 30,
  side: "right",
  status: "open",
  webUrl: "https://github.com/acme/review/pull/12#discussion_r1",
  unitId: "unit-1",
  comments: [
    {
      externalId: "comment-1",
      author: "Noor",
      body: "<!-- bot --> **Should** this [retry](https://example.com)?",
      createdAt: "2026-01-01T00:00:00Z",
    },
  ],
} as unknown as OverviewProps["threads"][number];

const lifecycle = {
  checks: [],
  summary: "passing",
  pullRequestState: "open",
  headSha: "abc1234",
  mergeable: true,
  canMerge: true,
  mergeActionLabel: "Merge",
  hasMergePermission: true,
} as unknown as NonNullable<OverviewProps["lifecycle"]>;

/** Renders the overview of a quiet pull request with a test's overrides. */
function renderOverview(overrides: Partial<OverviewProps> = {}) {
  const props: OverviewProps = {
    aiReview: "finished",
    changedSinceSignOff: 0,
    conversationsLoaded: true,
    concepts: [{ concept, status: "pending" }],
    dialogOpen: false,
    files: [],
    findings: [],
    lifecycle,
    lifecycleLoading: false,
    onClose: vi.fn(),
    onContinue: vi.fn(),
    onOpenAiReview: vi.fn(),
    onOpenConcept: vi.fn(),
    onOpenFinding: vi.fn(),
    onOpenThread: vi.fn(),
    onReviewChanged: vi.fn(),
    pullRequest,
    risk: { level: "low", reasons: [] },
    started: false,
    threads: [],
    ...overrides,
  };
  render(<ReviewOverview {...props} />);
  return props;
}

/** Finds the card that lists what needs the reviewer. */
function attention() {
  return within(screen.getByRole("region", { name: "Needs your attention" }));
}

describe("ReviewOverview", () => {
  it("names the risk with the reasons behind it", () => {
    renderOverview({
      risk: {
        level: "high",
        reasons: [
          {
            level: "high",
            title: "1 critical finding",
            detail: "Reported by the AI review of this revision",
          },
        ],
      },
    });
    expect(
      screen.getByRole("heading", { name: "High merge risk" }),
    ).toBeVisible();
    expect(screen.getByText("1 critical finding")).toBeVisible();
  });

  it("does not credit an AI review that never ran with a clean result", () => {
    renderOverview({ aiReview: "not_run" });
    expect(screen.queryByText(/found nothing serious/)).toBeNull();
    expect(
      attention().getByText("AI has not reviewed this revision"),
    ).toBeVisible();
  });

  it("does not credit an AI review that read no file with a clean result", () => {
    renderOverview({ aiReview: "skipped" });
    expect(screen.queryByText(/found nothing serious/)).toBeNull();
    expect(
      attention().getByText("The AI review had no file to read"),
    ).toBeVisible();
  });

  it("says when nothing is in the way", () => {
    renderOverview();
    expect(
      attention().getByText(
        "No failing checks, conflicts or open conversations",
      ),
    ).toBeVisible();
  });

  it("opens each thing that needs attention where it lives", async () => {
    const user = userEvent.setup();
    const props = renderOverview({
      changedSinceSignOff: 2,
      findings: [finding],
      threads: [thread],
      lifecycle: {
        ...lifecycle,
        mergeBlockedFix: "resolve_conflicts",
        mergeBlockedReason: "This branch has conflicts",
        checks: [
          {
            id: "check-1",
            name: "verify",
            state: "failure",
            webUrl: "https://github.com/acme/review/actions/1",
          },
          { id: "check-2", name: "lint", state: "success" },
        ],
      },
    });
    const card = attention();
    expect(card.getByText("This branch has conflicts")).toBeVisible();
    expect(card.getByRole("link", { name: /verify failed/ })).toHaveAttribute(
      "href",
      "https://github.com/acme/review/actions/1",
    );
    expect(card.queryByText(/lint/)).toBeNull();

    await user.click(
      card.getByRole("button", { name: /2 units changed since you signed/ }),
    );
    expect(props.onReviewChanged).toHaveBeenCalledOnce();
    await user.click(
      card.getByRole("button", { name: /Refund ignores the currency/ }),
    );
    expect(props.onOpenFinding).toHaveBeenCalledWith(finding);
    await user.click(
      card.getByRole("button", { name: /Should this retry\?.*Noor/ }),
    );
    expect(props.onOpenThread).toHaveBeenCalledWith(thread);
  });

  it("ranks what review bots report among its own findings", () => {
    /** Builds a conversation a review bot started. */
    const botThread = (externalId: string, body: string) =>
      ({
        ...thread,
        externalId,
        comments: [{ author: "coderabbitai[bot]", authorIsBot: true, body }],
      }) as unknown as typeof thread;
    renderOverview({
      findings: [finding],
      threads: [
        thread,
        botThread("minor", "_🟡 Minor_\n\n**Close the handle.**"),
        botThread("critical", "_🔴 Critical_\n\n**Check the owner.**"),
      ],
    });
    expect(
      attention()
        .getAllByRole("button")
        .map((row) => row.textContent),
    ).toEqual([
      expect.stringMatching(/^criticalCheck the owner.*CodeRabbit/),
      expect.stringMatching(/^highRefund ignores the currency/),
      expect.stringMatching(/^mediumClose the handle.*CodeRabbit/),
      expect.stringMatching(/Should this retry\?.*Noor/),
    ]);
  });

  it("sends a conversation outside this revision to the provider", () => {
    renderOverview({
      threads: [{ ...thread, unitId: null } as unknown as typeof thread],
    });
    expect(
      attention().getByRole("link", { name: /Should this retry/ }),
    ).toHaveAttribute("href", thread.webUrl);
  });

  it("leaves a missing approval out, since the review is still under way", () => {
    renderOverview({
      lifecycle: { ...lifecycle, mergeBlockedReason: "Review required" },
    });
    expect(attention().queryByText("The merge is blocked")).toBeNull();
  });

  it.each(["fix_checks", "resolve_discussions"] as const)(
    "does not repeat a merge block that %s already explains",
    (mergeBlockedFix) => {
      renderOverview({
        lifecycle: {
          ...lifecycle,
          mergeBlockedFix,
          mergeBlockedReason: "Blocked",
        },
      });
      expect(attention().queryByText("The merge is blocked")).toBeNull();
    },
  );

  it.each([
    {
      reads: "checks it never read",
      overrides: { lifecycle: undefined, lifecycleError: "No answer" },
    },
    {
      reads: "checks it failed to refresh",
      overrides: { lifecycleError: "No answer" },
    },
    {
      reads: "conversations it could not read",
      overrides: {
        conversationsLoaded: false,
        conversationsError: "No answer",
      },
    },
  ])("reports $reads instead of an all-clear", ({ overrides }) => {
    renderOverview(overrides);
    expect(attention().getByText("No answer")).toBeVisible();
    expect(attention().queryByText(/No failing checks/)).toBeNull();
  });

  it("points at the provider when it withholds some of the checks", () => {
    renderOverview({ lifecycle: { ...lifecycle, checksUnavailable: true } });
    expect(
      attention().getByRole("link", { name: /Some checks could not be read/ }),
    ).toHaveAttribute("href", pullRequest.webUrl);
    expect(attention().queryByText(/No failing checks/)).toBeNull();
  });

  it("waits for the conversations before it gives the all-clear", () => {
    renderOverview({ conversationsLoaded: false });
    expect(attention().queryByText(/No failing checks/)).toBeNull();
  });

  it("opens the concept that was chosen", async () => {
    const user = userEvent.setup();
    const props = renderOverview();
    await user.click(
      screen.getByRole("button", { name: /Refund calculation and tests/ }),
    );
    expect(props.onOpenConcept).toHaveBeenCalledWith("concept-1");
    expect(screen.getByText("42 changed lines in 2 files")).toBeVisible();
  });

  it("returns to the code on Escape unless a dialog is above it", () => {
    const open = renderOverview({ dialogOpen: true });
    fireEvent.keyDown(document, { key: "Escape" });
    expect(open.onClose).not.toHaveBeenCalled();
    cleanup();

    const props = renderOverview({ started: true });
    expect(
      screen.getByRole("button", { name: /Continue reviewing/ }),
    ).toHaveFocus();
    fireEvent.keyDown(document, { key: "Escape" });
    expect(props.onClose).toHaveBeenCalledOnce();
  });

  it("goes on to the code instead of the page it was opened from", async () => {
    const user = userEvent.setup();
    const props = renderOverview();
    await user.click(screen.getByRole("button", { name: /Start reviewing/ }));
    expect(props.onContinue).toHaveBeenCalledOnce();
    expect(props.onClose).not.toHaveBeenCalled();
  });

  it("names the provider when the author left no description", () => {
    renderOverview({
      pullRequest: { ...pullRequest, description: "  ", provider: "gitlab" },
    });
    expect(
      screen.getByText("This pull request has no description on GitLab."),
    ).toBeVisible();
    expect(
      screen.getByRole("img", { name: "fix/combat-log into main" }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("link", { name: "Open on GitLab" }),
    ).toHaveAttribute("href", pullRequest.webUrl);
  });

  it("previews screenshots of the description without closing on Escape", async () => {
    const user = userEvent.setup();
    const props = renderOverview({
      pullRequest: {
        ...pullRequest,
        description: [
          "![Finished fight](https://github.com/user-attachments/assets/fight)",
          '<table><tr><td><img alt="History after reload" src="https://github.com/user-attachments/assets/history"></td></tr></table>',
        ].join("\n\n"),
      },
    });
    expect(screen.getByRole("img", { name: "Finished fight" })).toHaveAttribute(
      "src",
      "https://github.com/user-attachments/assets/fight",
    );
    expect(
      within(screen.getByRole("table")).getByRole("img", {
        name: "History after reload",
      }),
    ).toHaveAttribute("referrerPolicy", "no-referrer");

    const preview = screen.getByRole("button", {
      name: "Enlarge image: History after reload",
    });
    await user.click(preview);
    const viewer = screen.getByRole("dialog", {
      name: "Image preview: History after reload",
    });
    expect(
      within(viewer).getByRole("link", {
        name: "Open original image in a new tab",
      }),
    ).toHaveAttribute(
      "href",
      "https://github.com/user-attachments/assets/history",
    );

    fireEvent.keyDown(
      within(viewer).getByRole("button", { name: "Close image preview" }),
      { key: "Escape" },
    );
    fireEvent(
      viewer,
      new Event("cancel", { bubbles: false, cancelable: true }),
    );
    expect(props.onClose).not.toHaveBeenCalled();
    expect(screen.queryByRole("dialog", { name: /Image preview:/ })).toBeNull();
    expect(preview).toHaveFocus();

    await user.keyboard("{Escape}");
    expect(props.onClose).toHaveBeenCalledOnce();
  });

  it("requires consent for external images and keeps the failed-preview fallback", async () => {
    const user = userEvent.setup();
    renderOverview({
      pullRequest: {
        ...pullRequest,
        description: "![Screenshot](https://images.example/screenshot.png)",
      },
    });
    expect(screen.queryByRole("img", { name: "Screenshot" })).toBeNull();
    await user.click(screen.getByRole("button", { name: "Load image" }));
    fireEvent.error(screen.getByRole("img", { name: "Screenshot" }));
    expect(screen.getByText("Screenshot · Preview unavailable")).toBeVisible();
    expect(screen.getByRole("link", { name: "Open image" })).toHaveAttribute(
      "href",
      "https://images.example/screenshot.png",
    );
  });

  it("resolves provider-relative GitLab screenshots against the merge request", () => {
    renderOverview({
      pullRequest: {
        ...pullRequest,
        provider: "gitlab",
        webUrl: "https://gitlab.example/team/review/-/merge_requests/12",
        description: "![Screenshot](/uploads/abc/screenshot.png)",
      },
    });
    expect(screen.getByRole("img", { name: "Screenshot" })).toHaveAttribute(
      "src",
      "https://gitlab.example/team/review/uploads/abc/screenshot.png",
    );
  });
});

describe("overviewAiReviewState", () => {
  it.each([
    [{ available: false, running: false }, "unavailable"],
    [{ available: true, running: false }, "not_run"],
    [
      { available: true, running: true, terminalState: "complete" as const },
      "running",
    ],
    [
      { available: true, running: false, terminalState: "complete" as const },
      "finished",
    ],
    [
      { available: false, running: false, terminalState: "partial" as const },
      "incomplete",
    ],
    [
      { available: true, running: false, terminalState: "failed" as const },
      "incomplete",
    ],
    [
      { available: true, running: false, terminalState: "skipped" as const },
      "skipped",
    ],
  ])("reads %o as %s", (input, state) => {
    expect(overviewAiReviewState(input)).toBe(state);
  });
});

describe("overviewFindings", () => {
  it("leaves out what the review itself did not stand by", () => {
    const refuted = { ...finding, id: "refuted", publishable: false };
    const earlier = {
      ...refuted,
      id: "earlier",
      earlierRevision: "changed" as const,
    };
    expect(overviewFindings([refuted, finding, earlier])).toEqual([
      finding,
      earlier,
    ]);
    expect(overviewFindings(undefined)).toEqual([]);
  });
});
