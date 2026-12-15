import { describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  refreshRepositoryPullRequestStates: vi.fn(),
}));

vi.mock("./pull-request-state", () => ({
  refreshRepositoryPullRequestStates: mocks.refreshRepositoryPullRequestStates,
}));
vi.mock("../workflows/service", () => ({
  reopenPendingFollowUps: vi.fn(async () => 0),
  startPullRequestSync: vi.fn(),
}));

import type { db as database } from "~/server/db";
import { SYNC_QUIET_PERIOD_MS } from "~/server/sync/coalescing";
import { continuesAutomaticChain, reconcileWorkspaceIntake } from "./intake";
import {
  automaticSyncSlots,
  shouldRetryFailedAutomaticSync,
  supportsAssignedIntake,
} from "./intake-policy";

type Database = typeof database;

describe("repository pull-request intake", () => {
  it("rejects assigned mode for GitHub App installations", () => {
    expect(
      supportsAssignedIntake({
        provider: "github",
        credentialKind: "github_app",
      }),
    ).toBe(false);
  });

  it("allows assigned mode for user-bound provider credentials", () => {
    expect(
      supportsAssignedIntake({
        provider: "github",
        credentialKind: "local_pat",
      }),
    ).toBe(true);
    expect(
      supportsAssignedIntake({
        provider: "gitlab",
        credentialKind: "oauth",
      }),
    ).toBe(true);
    expect(
      supportsAssignedIntake({
        provider: "azure_devops",
        credentialKind: "oauth",
      }),
    ).toBe(true);
  });

  it("starts at most one automatic synchronization per repository", () => {
    expect(automaticSyncSlots(0)).toBe(1);
    expect(automaticSyncSlots(1)).toBe(0);
    expect(automaticSyncSlots(4)).toBe(0);
  });

  it("defers failed heads during background handoff but retries on Check now", () => {
    expect(shouldRetryFailedAutomaticSync({})).toBe(false);
    expect(shouldRetryFailedAutomaticSync({ force: true })).toBe(true);
    expect(
      shouldRetryFailedAutomaticSync({ force: true, retryFailed: false }),
    ).toBe(false);
  });
});

describe("workspace intake reconciliation", () => {
  it("refreshes three repositories at a time and sums their work", async () => {
    const db = {
      query: {
        repositories: {
          findMany: async () =>
            Array.from({ length: 6 }, (_value, index) => ({
              id: `repository-${index}`,
              connectionId: `connection-${index}`,
              reviewIntakeMode: "manual" as const,
            })),
        },
      },
    } as unknown as Database;
    let active = 0;
    let peak = 0;
    mocks.refreshRepositoryPullRequestStates.mockImplementation(async () => {
      active += 1;
      peak = Math.max(peak, active);
      await Promise.resolve();
      active -= 1;
      return { checked: true, changed: 1, queued: 2 };
    });

    const result = await reconcileWorkspaceIntake(db, "workspace-1");

    expect(peak).toBe(3);
    expect(result).toEqual({ checked: 0, queued: 12, stateChanges: 6 });
  });

  it("reconciles from the repository rows the pass already loaded", async () => {
    const repositories = [
      {
        id: "repository-1",
        connectionId: "connection-1",
        reviewIntakeMode: "all" as const,
      },
    ];
    const findMany = vi.fn(async () => repositories);
    const update = {
      set: () => update,
      where: () => update,
      returning: async () => [],
    };
    const db = {
      query: {
        repositories: {
          findMany,
        },
      },
      update: () => update,
    } as unknown as Database;
    mocks.refreshRepositoryPullRequestStates.mockReset();
    mocks.refreshRepositoryPullRequestStates.mockResolvedValue({
      checked: false,
      changed: 0,
      queued: 0,
    });

    const result = await reconcileWorkspaceIntake(db, "workspace-1");

    expect(findMany).toHaveBeenCalledOnce();
    expect(mocks.refreshRepositoryPullRequestStates).toHaveBeenCalledOnce();
    expect(mocks.refreshRepositoryPullRequestStates).toHaveBeenCalledWith(
      db,
      repositories[0],
      expect.anything(),
    );
    expect(result).toEqual({ checked: 0, queued: 0, stateChanges: 0 });
  });
});

describe("continuing an automatic chain", () => {
  const now = new Date("2026-12-01T12:00:00Z");
  /** Returns the instant a number of milliseconds before now. */
  function ago(milliseconds: number) {
    return new Date(now.getTime() - milliseconds);
  }

  it("continues after an automatic run that ended within the quiet period", () => {
    expect(
      continuesAutomaticChain(
        {
          completedAt: ago(1_000),
          reviewerRequestedAt: null,
          followUpCount: 4,
        },
        now,
      ),
    ).toEqual({ followUpCount: 5 });
  });

  it("starts fresh after a quiet period, a reviewer's run, or no ended run", () => {
    expect(
      continuesAutomaticChain(
        {
          completedAt: ago(SYNC_QUIET_PERIOD_MS),
          reviewerRequestedAt: null,
          followUpCount: 4,
        },
        now,
      ),
    ).toBeUndefined();
    expect(
      continuesAutomaticChain(
        {
          completedAt: ago(1_000),
          reviewerRequestedAt: ago(2_000),
          followUpCount: null,
        },
        now,
      ),
    ).toBeUndefined();
    expect(
      continuesAutomaticChain(
        { completedAt: null, reviewerRequestedAt: null, followUpCount: null },
        now,
      ),
    ).toBeUndefined();
    expect(continuesAutomaticChain(undefined, now)).toBeUndefined();
  });
});
