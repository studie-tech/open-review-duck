import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  snapshots: vi.fn(),
  task: vi.fn(),
}));
vi.mock("~/env", () => ({ env: { CRON_SECRET: "maintenance-secret" } }));
vi.mock("~/server/db", () => ({ db: {} }));
vi.mock("~/server/ai/stream-leases", () => ({
  pruneExpiredAiStreamLeases: mocks.task,
}));
vi.mock("~/server/repo-reviews/reconcile", () => ({
  REPOSITORY_RECONCILE_INTERVAL_MS: 1,
  reconcileRepositoryBranchMonitors: mocks.task,
}));
vi.mock("~/server/review/experience", () => ({
  reconcileReviewStats: mocks.task,
}));
vi.mock("~/server/security/rate-limit", () => ({
  pruneExpiredRateLimits: mocks.task,
}));
vi.mock("~/server/sync/retention", () => ({
  pruneUnlistedUnitVersions: mocks.task,
}));
vi.mock("~/server/workflows/recovery", () => ({
  closeOrphanedWorkflowMirrors: mocks.task,
  recoverAbandonedAiJobs: mocks.task,
  recoverAbandonedPullRequestSyncs: mocks.task,
}));
vi.mock("~/server/workflows/orphan-drain-start", () => ({
  pruneOrphanSourceBlobsAndDrain: mocks.task,
}));
vi.mock("~/server/workflows/retention-drain-start", () => ({
  pruneReviewSnapshotsAndDrain: mocks.snapshots,
}));
vi.mock("~/server/workflows/service", () => ({
  reopenPendingFollowUps: mocks.task,
}));
vi.mock("~/server/workflows/sync-settlement", () => ({
  maintainDueRepositories: mocks.task,
}));

import { POST } from "./route.local";

/** Calls the maintenance route with the cron secret and a query. */
function call(query: string) {
  return POST(
    new Request(`http://localhost/api/internal/maintenance?${query}`, {
      method: "POST",
      headers: { authorization: "Bearer maintenance-secret" },
    }),
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.task.mockResolvedValue(0);
  mocks.snapshots.mockResolvedValue({ deleted: 1 });
});

describe("maintenance route", () => {
  it("runs only the named tasks", async () => {
    const response = await call("only=snapshots");
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ snapshots: { deleted: 1 } });
    expect(mocks.snapshots).toHaveBeenCalledOnce();
    expect(mocks.task).not.toHaveBeenCalled();
  });

  it("refuses a task list it cannot read before running anything", async () => {
    for (const query of ["only=%20,%20", "only=snapshots,nothing"]) {
      const response = await call(query);
      expect([query, response.status]).toEqual([query, 400]);
    }
    expect(mocks.snapshots).not.toHaveBeenCalled();
    expect(mocks.task).not.toHaveBeenCalled();
  });
});
