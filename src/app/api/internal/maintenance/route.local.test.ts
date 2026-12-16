import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  backfill: vi.fn(),
  verify: vi.fn(),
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
vi.mock("~/server/storage/source-blobs", () => ({
  pruneAllOrphanSourceBlobs: mocks.task,
}));
vi.mock("~/server/sync/retention", () => ({
  pruneUnlistedUnitVersions: mocks.task,
}));
vi.mock("~/server/sync/unit-storage-verification", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("~/server/sync/unit-storage-verification")
  >()),
  verifyUnitStorage: mocks.verify,
}));
vi.mock("~/server/workflows/recovery", () => ({
  recoverAbandonedAiJobs: mocks.task,
  recoverAbandonedPullRequestSyncs: mocks.task,
}));
vi.mock("~/server/workflows/retention-drain-start", () => ({
  pruneReviewSnapshotsAndDrain: mocks.task,
}));
vi.mock("~/server/workflows/service", () => ({
  reopenPendingFollowUps: mocks.task,
}));
vi.mock("~/server/workflows/sync-settlement", () => ({
  maintainDueRepositories: mocks.task,
}));
vi.mock("~/server/workflows/unit-storage-backfill-start", () => ({
  backfillUnitStorageAndContinue: mocks.backfill,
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
  mocks.backfill.mockResolvedValue({ snapshots: 1 });
  mocks.verify.mockResolvedValue({ snapshots: 2 });
});

describe("maintenance route", () => {
  it("runs only the named tasks with the verification asked for", async () => {
    const response = await call(
      "only=unitStorage,unitStorageVerification&verifyUnitStorage=5",
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      unitStorage: { snapshots: 1 },
      unitStorageVerification: { snapshots: 2 },
    });
    expect(mocks.verify).toHaveBeenCalledWith(
      {},
      { sample: 5, deadline: expect.any(Number) },
    );
    expect(mocks.task).not.toHaveBeenCalled();
  });

  it("refuses options it cannot read before running anything", async () => {
    for (const query of [
      "only=unitStorageVerification&verifyUnitStorage=0",
      "verifyAfter=nope",
      "only=%20,%20",
      "only=unitStorage,nothing",
    ]) {
      const response = await call(query);
      expect([query, response.status]).toEqual([query, 400]);
    }
    expect(mocks.backfill).not.toHaveBeenCalled();
    expect(mocks.verify).not.toHaveBeenCalled();
    expect(mocks.task).not.toHaveBeenCalled();
  });
});
