import { describe, expect, it } from "vitest";
import {
  applyCheckRequiredFlags,
  azureMergeGate,
  type BitbucketMergeabilityCheck,
  bitbucketMergeGate,
  githubMergeGate,
  gitlabMergeGate,
} from "./provider-merge-gate";

describe("githubMergeGate", () => {
  it("allows merge when required checks passed and optional checks are still queued", () => {
    expect(
      githubMergeGate({
        mergeable: true,
        mergeableState: "blocked",
        reviewDecision: "APPROVED",
        checks: [
          { state: "success", required: true },
          { state: "queued", required: false },
          { state: "skipped", required: false },
        ],
      }),
    ).toEqual({ mergeable: true, canMerge: true });
  });

  it("allows merge when GitHub reports unstable optional failures", () => {
    expect(
      githubMergeGate({
        mergeable: true,
        mergeableState: "unstable",
        checks: [
          { state: "success", required: true },
          { state: "failure", required: false },
        ],
      }),
    ).toEqual({ mergeable: true, canMerge: true });
  });

  it("blocks merge when a required check is still pending", () => {
    expect(
      githubMergeGate({
        mergeable: true,
        mergeableState: "blocked",
        reviewDecision: "APPROVED",
        checks: [
          { state: "in_progress", required: true },
          { state: "success", required: false },
        ],
      }),
    ).toEqual({
      mergeable: true,
      canMerge: false,
      mergeBlockedReason: "Required checks or reviews are not satisfied",
    });
  });

  it("blocks merge when a required check failed", () => {
    expect(
      githubMergeGate({
        mergeable: true,
        mergeableState: "blocked",
        reviewDecision: "APPROVED",
        checks: [{ state: "failure", required: true }],
      }),
    ).toEqual({
      mergeable: true,
      canMerge: false,
      mergeBlockedReason: "Required checks or reviews are not satisfied",
      mergeBlockedFix: "fix_checks",
    });
  });

  it("blocks merge when required approvals are missing", () => {
    expect(
      githubMergeGate({
        mergeable: true,
        mergeableState: "blocked",
        reviewDecision: "REVIEW_REQUIRED",
        checks: [{ state: "success", required: true }],
      }),
    ).toEqual({
      mergeable: true,
      canMerge: false,
      mergeBlockedReason: "Required approvals are missing",
    });
  });

  it("blocks merge when the branch has conflicts", () => {
    expect(
      githubMergeGate({
        mergeable: false,
        mergeableState: "dirty",
        reviewDecision: "APPROVED",
        checks: [{ state: "success", required: true }],
      }),
    ).toEqual({
      mergeable: false,
      canMerge: false,
      mergeBlockedReason: "Has merge conflicts",
      mergeBlockedFix: "resolve_conflicts",
    });
  });

  it("blocks the configured rebase method when GitHub cannot replay the commits", () => {
    expect(
      githubMergeGate({
        mergeable: true,
        mergeableState: "clean",
        mergeMethod: "rebase",
        rebaseable: false,
      }),
    ).toEqual({
      mergeable: false,
      canMerge: false,
      mergeBlockedReason:
        "The repository requires rebase merges, but this pull request cannot be rebased because its commits conflict with the target branch. Resolve the conflicts on GitHub, then refresh.",
      mergeBlockedFix: "rebase",
    });
  });

  it("keeps merge blocked when GitHub reports blocked without required-check data", () => {
    expect(
      githubMergeGate({
        mergeable: true,
        mergeableState: "blocked",
        checks: [{ state: "queued" }],
      }),
    ).toEqual({
      mergeable: true,
      canMerge: false,
      mergeBlockedReason: "Required checks or reviews are not satisfied",
    });
  });

  it("blocks merge when a required check is absent and an optional check is pending", () => {
    expect(
      githubMergeGate({
        mergeable: true,
        mergeableState: "blocked",
        reviewDecision: "APPROVED",
        checks: applyCheckRequiredFlags(
          [{ id: "status-10", name: "coverage", state: "in_progress" }],
          new Map([
            ["ci / test", true],
            ["coverage", false],
          ]),
        ),
      }),
    ).toEqual({
      mergeable: true,
      canMerge: false,
      mergeBlockedReason: "Required checks or reviews are not satisfied",
    });
  });
});

describe("merge block fix kinds", () => {
  it("names the branch change behind each GitHub block a commit can lift", () => {
    expect(
      githubMergeGate({
        mergeable: true,
        mergeableState: "behind",
      }).mergeBlockedFix,
    ).toBe("update_branch");
    expect(
      githubMergeGate({
        mergeable: true,
        mergeableState: "blocked",
        reviewDecision: "CHANGES_REQUESTED",
      }).mergeBlockedFix,
    ).toBe("address_review");
  });

  it("leaves GitHub blocks that need time or a person without a fix", () => {
    expect(
      githubMergeGate({
        mergeable: true,
        mergeableState: "blocked",
        reviewDecision: "REVIEW_REQUIRED",
      }).mergeBlockedFix,
    ).toBeUndefined();
    expect(
      githubMergeGate({
        mergeable: true,
        mergeableState: "blocked",
        reviewDecision: "APPROVED",
        checks: [{ state: "in_progress", required: true }],
      }).mergeBlockedFix,
    ).toBeUndefined();
    expect(githubMergeGate({ draft: true }).mergeBlockedFix).toBeUndefined();
    expect(
      githubMergeGate({ mergeable: null, mergeableState: "unknown" })
        .mergeBlockedFix,
    ).toBeUndefined();
    expect(
      githubMergeGate({
        mergeable: true,
        mergeableState: "clean",
        mergeMethod: "rebase",
        rebaseable: null,
      }).mergeBlockedFix,
    ).toBeUndefined();
  });

  it("maps GitLab statuses a commit can clear and nothing else", () => {
    /** Reads the fix kind GitLab's detailed status maps onto. */
    const fixFor = (detailedMergeStatus: string) =>
      gitlabMergeGate({ state: "opened", detailedMergeStatus }).mergeBlockedFix;
    expect(fixFor("discussions_not_resolved")).toBe("resolve_discussions");
    expect(fixFor("requested_changes")).toBe("address_review");
    expect(fixFor("need_rebase")).toBe("rebase");
    expect(fixFor("ci_still_running")).toBeUndefined();
    expect(fixFor("not_approved")).toBeUndefined();
    expect(fixFor("draft_status")).toBeUndefined();
    expect(fixFor("locked_paths")).toBeUndefined();
    expect(fixFor("something_new")).toBeUndefined();
  });

  it("treats an unknown GitLab status with conflicts as a conflict fix", () => {
    expect(
      gitlabMergeGate({
        state: "opened",
        detailedMergeStatus: "something_new",
        hasConflicts: true,
      }),
    ).toEqual({
      mergeable: false,
      canMerge: false,
      mergeBlockedReason: "This merge request cannot be merged yet",
      mergeBlockedFix: "resolve_conflicts",
    });
  });

  it("offers a fix for a rejected Azure build policy but not a running one", () => {
    /** Builds one blocking build policy in the given evaluation state. */
    const policy = (status: string) => ({
      enabled: true,
      blocking: true,
      status,
      name: "Build validation",
    });
    expect(
      azureMergeGate({
        status: "active",
        mergeStatus: "succeeded",
        policies: [policy("rejected")],
      }),
    ).toEqual({
      mergeable: true,
      canMerge: false,
      mergeBlockedReason: "Required checks or reviews are not satisfied",
      mergeBlockedFix: "fix_checks",
    });
    expect(
      azureMergeGate({
        status: "active",
        mergeStatus: "succeeded",
        policies: [policy("running")],
      }).mergeBlockedFix,
    ).toBeUndefined();
    expect(
      azureMergeGate({
        status: "active",
        mergeStatus: "succeeded",
        policies: [{ ...policy("rejected"), name: "Minimum reviewers" }],
      }).mergeBlockedFix,
    ).toBeUndefined();
  });
});

describe("gitlabMergeGate", () => {
  it("allows merge when GitLab reports mergeable while optional jobs still run", () => {
    expect(
      gitlabMergeGate({
        state: "opened",
        detailedMergeStatus: "mergeable",
      }),
    ).toEqual({ mergeable: true, canMerge: true });
  });

  it("blocks merge while a required pipeline is still running", () => {
    expect(
      gitlabMergeGate({
        state: "opened",
        detailedMergeStatus: "ci_still_running",
      }),
    ).toEqual({
      mergeable: null,
      canMerge: false,
      mergeBlockedReason: "Pipeline is still running",
    });
  });

  it("blocks merge when the pipeline must succeed and has not", () => {
    expect(
      gitlabMergeGate({
        state: "opened",
        detailedMergeStatus: "ci_must_pass",
      }),
    ).toEqual({
      mergeable: null,
      canMerge: false,
      mergeBlockedReason: "Pipeline must succeed before this can be merged",
      mergeBlockedFix: "fix_checks",
    });
  });

  it("blocks merge when required approvals are missing", () => {
    expect(
      gitlabMergeGate({
        state: "opened",
        detailedMergeStatus: "not_approved",
      }),
    ).toEqual({
      mergeable: null,
      canMerge: false,
      mergeBlockedReason: "Required approvals are missing",
    });
  });

  it("blocks merge when the branch has conflicts", () => {
    expect(
      gitlabMergeGate({
        state: "opened",
        detailedMergeStatus: "conflict",
        hasConflicts: true,
      }),
    ).toEqual({
      mergeable: false,
      canMerge: false,
      mergeBlockedReason: "Has merge conflicts",
      mergeBlockedFix: "resolve_conflicts",
    });
  });

  it("treats cannot_be_merged as a known conflict", () => {
    expect(
      gitlabMergeGate({
        state: "opened",
        mergeStatus: "cannot_be_merged",
      }),
    ).toEqual({
      mergeable: false,
      canMerge: false,
      mergeBlockedReason: "Has merge conflicts",
      mergeBlockedFix: "resolve_conflicts",
    });
  });
});

describe("azureMergeGate", () => {
  it("allows complete when blocking policies passed and optional statuses are still pending", () => {
    expect(
      azureMergeGate({
        status: "active",
        mergeStatus: "succeeded",
        policies: [
          {
            enabled: true,
            blocking: true,
            status: "approved",
            name: "Build",
          },
          {
            enabled: true,
            blocking: false,
            status: "running",
            name: "Optional status",
          },
        ],
      }),
    ).toEqual({ mergeable: true, canMerge: true });
  });

  it("blocks complete when a required build policy is still running", () => {
    expect(
      azureMergeGate({
        status: "active",
        mergeStatus: "succeeded",
        policies: [
          {
            enabled: true,
            blocking: true,
            status: "running",
            name: "Build",
          },
        ],
      }),
    ).toEqual({
      mergeable: true,
      canMerge: false,
      mergeBlockedReason: "Required checks or reviews are not satisfied",
    });
  });

  it("blocks complete when required reviewers have not approved", () => {
    expect(
      azureMergeGate({
        status: "active",
        mergeStatus: "succeeded",
        policies: [
          {
            enabled: true,
            blocking: true,
            status: "rejected",
            name: "Minimum number of reviewers",
          },
        ],
      }),
    ).toEqual({
      mergeable: true,
      canMerge: false,
      mergeBlockedReason: "Required approvals are missing",
    });
  });

  it("blocks complete when work-item linking is required and missing", () => {
    expect(
      azureMergeGate({
        status: "active",
        mergeStatus: "succeeded",
        policies: [
          {
            enabled: true,
            blocking: true,
            status: "rejected",
            name: "Work item linking",
          },
        ],
      }),
    ).toEqual({
      mergeable: true,
      canMerge: false,
      mergeBlockedReason: "A linked work item is required",
    });
  });

  it("blocks complete when the branch has conflicts", () => {
    expect(
      azureMergeGate({
        status: "active",
        mergeStatus: "conflicts",
      }),
    ).toEqual({
      mergeable: false,
      canMerge: false,
      mergeBlockedReason: "Has merge conflicts",
      mergeBlockedFix: "resolve_conflicts",
    });
  });
});

describe("applyCheckRequiredFlags", () => {
  it("marks checks from GraphQL required flags by id and name", () => {
    expect(
      applyCheckRequiredFlags(
        [
          { id: "check-1", name: "ci / test", state: "success" },
          { id: "status-10", name: "coverage", state: "in_progress" },
        ],
        new Map([["coverage", false]]),
        new Map([["check-1", true]]),
      ),
    ).toEqual([
      { id: "check-1", name: "ci / test", state: "success", required: true },
      {
        id: "status-10",
        name: "coverage",
        state: "in_progress",
        required: false,
      },
    ]);
  });

  it("queues a placeholder for a GraphQL-required check that has not reported", () => {
    expect(
      applyCheckRequiredFlags(
        [{ id: "status-10", name: "coverage", state: "in_progress" }],
        new Map([
          ["ci / test", true],
          ["coverage", false],
        ]),
      ),
    ).toEqual([
      {
        id: "status-10",
        name: "coverage",
        state: "in_progress",
        required: false,
      },
      {
        id: "required-ci / test",
        name: "ci / test",
        state: "queued",
        required: true,
      },
    ]);
  });
});

describe("bitbucketMergeGate", () => {
  const clean = {
    type: "git_mergeability_check",
    status: "PASSED",
    blocking: false,
    reason: "clean",
  };

  /** Builds a check a team set up that stands in the way. */
  const restriction = (kind: string): BitbucketMergeabilityCheck => ({
    type: "standard_merge_check",
    status: "FAILED",
    blocking: true,
    check: { kind },
  });

  it("allows a merge nothing blocks, whatever merely warns", () => {
    expect(
      bitbucketMergeGate({
        state: "OPEN",
        checks: [
          clean,
          { ...restriction("minimum_approvals"), blocking: false },
        ],
      }),
    ).toEqual({ mergeable: true, canMerge: true, hasMergePermission: true });
  });

  it.each([
    ["minimum_approvals", "Required approvals are missing", undefined],
    [
      "no_changes_requested",
      "Requested changes must be addressed",
      "address_review",
    ],
    [
      "minimum_successful_builds",
      "Required builds have not passed",
      "fix_checks",
    ],
    ["resolved_tasks", "Open tasks must be completed", undefined],
    [
      "maximum_commits_behind",
      "Branch is too far behind the target and must be updated",
      "rebase",
    ],
    [
      "resolved_comments",
      "Unresolved comments must be resolved",
      "resolve_discussions",
    ],
    ["something_new", "A merge check of this repository is not met", undefined],
  ])("explains %s", (kind, mergeBlockedReason, mergeBlockedFix) => {
    expect(
      bitbucketMergeGate({ state: "OPEN", checks: [clean, restriction(kind)] }),
    ).toMatchObject({ canMerge: false, mergeBlockedReason, mergeBlockedFix });
  });

  it("puts conflicts and missing permission before restrictions", () => {
    const conflicts = {
      ...clean,
      status: "FAILED",
      blocking: true,
      reason: "conflicts",
    };
    const permission = {
      type: "current_user_permission_check",
      status: "FAILED",
      blocking: true,
    };
    const approvals = restriction("require_approvals_to_merge");
    expect(
      bitbucketMergeGate({ state: "OPEN", checks: [approvals, conflicts] }),
    ).toMatchObject({
      mergeable: false,
      mergeBlockedFix: "resolve_conflicts",
    });
    expect(
      bitbucketMergeGate({
        state: "OPEN",
        checks: [clean, approvals, permission],
      }),
    ).toMatchObject({
      hasMergePermission: false,
      mergeBlockedReason: "This account may not merge into the target branch",
    });
  });

  it.each([
    [{ state: "MERGED" }, "Already merged"],
    [{ state: "DECLINED" }, "This pull request is closed"],
    [{ state: "OPEN", draft: true }, "Draft pull requests cannot be merged"],
    [{ state: "OPEN", queued: true }, "Waiting in the merge queue"],
    [{ state: "OPEN" }, "Bitbucket could not evaluate the merge checks"],
  ])("does not offer to merge %o", (input, mergeBlockedReason) => {
    expect(bitbucketMergeGate(input)).toMatchObject({
      canMerge: false,
      mergeBlockedReason,
    });
  });
});
