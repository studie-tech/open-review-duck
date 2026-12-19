import { PgDialect } from "drizzle-orm/pg-core";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  isLocalDeployment: vi.fn(() => false),
  recoverAbandonedAiJobs: vi.fn(async () => 0),
  unitLookup: vi.fn(),
}));

const freeDeepReview = vi.hoisted(() => ({ enabled: false }));

vi.mock("~/env", async (importOriginal) => {
  const actual = await importOriginal<typeof import("~/env")>();
  return {
    env: new Proxy(actual.env, {
      get: (target, key, receiver) =>
        key === "MANAGED_AI_FREE_DEEP_REVIEW"
          ? freeDeepReview.enabled
          : Reflect.get(target, key, receiver),
    }),
  };
});

vi.mock("~/server/ai/plan", async (importOriginal) => ({
  ...(await importOriginal<typeof import("~/server/ai/plan")>()),
  managedSaasModel: () => "test-model",
}));

vi.mock("~/server/deployment", () => ({
  isLocalDeployment: mocks.isLocalDeployment,
}));

vi.mock("~/server/workflows/recovery", () => ({
  recoverAbandonedAiJobs: mocks.recoverAbandonedAiJobs,
}));

// The snapshot lists one unit, and every unit a job names is listed.
vi.mock("~/server/review/snapshot-units", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  loadSnapshotUnits: async () => {
    mocks.unitLookup();
    return [{ id: "unit-1" }];
  },
  snapshotListsUnit: async () => {
    mocks.unitLookup();
    return true;
  },
}));

import {
  AI_ASSISTANCE_OFF_MESSAGE,
  createAiJob,
  DEEP_REVIEW_UNENTITLED_MESSAGE,
  deepReviewAvailable,
} from "./service";

const REACHED_DATABASE = "the entitlement gate let the call through";

/**
 * Builds a database that fails loudly the instant anything touches it.
 *
 * A refusal must cost nothing, and the gate is only in front of `jobScope` if
 * a rejected call never reads a row; distinguishing this error from the
 * refusal is also how the passing cases prove the gate stayed open.
 */
function unreachableDatabase() {
  return new Proxy(
    {},
    {
      get() {
        throw new Error(REACHED_DATABASE);
      },
    },
  ) as unknown as Parameters<typeof createAiJob>[0];
}

/** Names one caller of `createAiJob` without repeating its required scope. */
function jobInput(
  kind: "explain" | "review",
  subscribed: boolean,
): Parameters<typeof createAiJob>[1] {
  return {
    pullRequestId: "3f1d1f9c-6b0b-4a2f-8a1c-9d5e2b7c4a10",
    kind,
    userId: "reviewer-1",
    subscribed,
    ...(kind === "explain"
      ? { unitId: "8c2b6f41-2a55-4f0e-9f7d-1b3c5a6e7d80" }
      : {}),
  };
}

beforeEach(() => {
  mocks.isLocalDeployment.mockReturnValue(false);
  freeDeepReview.enabled = false;
});

describe("deep review entitlement", () => {
  it("admits a subscribed hosted account", () => {
    expect(deepReviewAvailable(true)).toBe(true);
  });

  it("refuses an unsubscribed hosted account", () => {
    expect(deepReviewAvailable(false)).toBe(false);
  });

  it("admits an unsubscribed hosted account when free review is on", () => {
    freeDeepReview.enabled = true;
    expect(deepReviewAvailable(false)).toBe(true);
  });

  it("admits the local appliance, which can never report a subscription", () => {
    mocks.isLocalDeployment.mockReturnValue(true);
    // Local deployments always report `subscribed` as false and therefore
    // require an explicit deployment-mode entitlement.
    expect(deepReviewAvailable(false)).toBe(true);
  });
});

describe("createAiJob deep review gate", () => {
  it("refuses an unentitled review without reading the database", async () => {
    await expect(
      createAiJob(unreachableDatabase(), jobInput("review", false)),
    ).rejects.toThrow(DEEP_REVIEW_UNENTITLED_MESSAGE);
  });

  it("states the refusal in the exact wording the router forwards", () => {
    expect(DEEP_REVIEW_UNENTITLED_MESSAGE).toBe(
      "Deep review requires a paid plan",
    );
  });

  it("admits a subscribed review", async () => {
    await expect(
      createAiJob(unreachableDatabase(), jobInput("review", true)),
    ).rejects.toThrow(REACHED_DATABASE);
  });

  it("admits a review on the local appliance", async () => {
    mocks.isLocalDeployment.mockReturnValue(true);
    await expect(
      createAiJob(unreachableDatabase(), jobInput("review", false)),
    ).rejects.toThrow(REACHED_DATABASE);
  });

  it("leaves explanations ungated, which stay on the free tier", async () => {
    await expect(
      createAiJob(unreachableDatabase(), jobInput("explain", false)),
    ).rejects.toThrow(REACHED_DATABASE);
  });
});

/** Supplies current context while returning a still-active older review. */
function databaseWithActiveReview(status: string) {
  const active = {
    id: "existing-run",
    snapshotId: "old-snapshot",
    agentVersion: "old-agent",
    status,
  };
  const lookup = vi.fn(
    async (_config: { where: import("drizzle-orm").SQL | undefined }) => active,
  );
  const execute = vi.fn(async () => undefined);
  const insert = vi.fn(() => {
    throw new Error("Duplicate review reserved quota or inserted a job");
  });
  const tx = { query: { aiJobs: { findFirst: lookup } }, execute, insert };
  const chain = {
    from: () => chain,
    innerJoin: () => chain,
    where: () => chain,
    limit: async () => [{ workspace: { id: "workspace-1" } }],
  };
  const db = {
    select: () => chain,
    query: {
      reviewSnapshots: {
        findFirst: async () => ({ id: "new-snapshot" }),
      },
      aiPreferences: { findFirst: async () => undefined },
      managedAiModels: { findFirst: async () => ({ supportsTools: true }) },
    },
    transaction: async (run: (transaction: typeof tx) => Promise<unknown>) =>
      run(tx),
  };
  return {
    db: db as unknown as Parameters<typeof createAiJob>[0],
    active,
    lookup,
    execute,
    insert,
  };
}

describe("active PR review reuse", () => {
  it.each(["queued", "running", "waiting_for_provider", "streaming"])(
    "reuses a %s run from before snapshot refresh without reserving more quota",
    async (status) => {
      const fixture = databaseWithActiveReview(status);
      expect(await createAiJob(fixture.db, jobInput("review", true))).toBe(
        fixture.active,
      );
      expect(fixture.insert).not.toHaveBeenCalled();
      // A run whose workflow died is closed before it can be reused.
      expect(mocks.recoverAbandonedAiJobs).toHaveBeenCalledWith(fixture.db, {
        pullRequestId: jobInput("review", true).pullRequestId,
      });
      const where = fixture.lookup.mock.calls[0]?.[0].where;
      if (!where) throw new Error("Missing active review lookup");
      const predicate = new PgDialect().sqlToQuery(where);
      expect(predicate.sql).not.toContain('"snapshotId"');
      expect(predicate.sql).not.toContain('"agentVersion"');
      expect(predicate.params).toContain(
        jobInput("review", true).pullRequestId,
      );
      expect(predicate.params).toContain("reviewer-1");
      expect(fixture.execute.mock.invocationCallOrder[0]).toBeLessThan(
        fixture.lookup.mock.invocationCallOrder[0] ?? 0,
      );
    },
  );
});

/** Supplies a member workspace whose AI assistance mode the test chooses. */
function databaseWithAssistanceMode(
  workspaceMode: "off" | "on_demand" | "automatic",
  preferenceMode?: "off" | "on_demand" | "automatic",
) {
  const chain = {
    from: () => chain,
    innerJoin: () => chain,
    where: () => chain,
    limit: async () => [
      { workspace: { id: "workspace-1", aiMode: workspaceMode } },
    ],
  };
  mocks.unitLookup.mockClear();
  const db = {
    select: () => chain,
    execute: vi.fn(async () => ({ rows: [] })),
    query: {
      reviewSnapshots: {
        findFirst: async () => ({ id: "snapshot-1" }),
      },
      aiPreferences: {
        findFirst: async () =>
          preferenceMode ? { mode: preferenceMode } : undefined,
      },
    },
  };
  return {
    db: db as unknown as Parameters<typeof createAiJob>[0],
    unitLookup: mocks.unitLookup,
  };
}

describe("AI assistance mode", () => {
  it.each(["explain", "review"] as const)(
    "refuses a %s job while the workspace preference is off",
    async (kind) => {
      const fixture = databaseWithAssistanceMode("on_demand", "off");
      await expect(
        createAiJob(fixture.db, jobInput(kind, true)),
      ).rejects.toThrow(AI_ASSISTANCE_OFF_MESSAGE);
      expect(fixture.unitLookup).not.toHaveBeenCalled();
    },
  );

  it("falls back to the workspace default when no preference is stored", async () => {
    const fixture = databaseWithAssistanceMode("off");
    await expect(
      createAiJob(fixture.db, jobInput("explain", true)),
    ).rejects.toThrow(AI_ASSISTANCE_OFF_MESSAGE);
  });

  it("lets a stored preference turn AI back on over an off default", async () => {
    const fixture = databaseWithAssistanceMode("off", "on_demand");
    await expect(
      createAiJob(fixture.db, jobInput("explain", true)),
    ).rejects.not.toThrow(AI_ASSISTANCE_OFF_MESSAGE);
    expect(fixture.unitLookup).toHaveBeenCalled();
  });
});
