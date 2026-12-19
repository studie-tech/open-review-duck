import { TRPCError } from "@trpc/server";
import type { SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => {
  const workspace = {
    id: "workspace-1",
    aiMode: "on_demand" as const,
    aiReviewEnabled: true,
  };
  return {
    workspace,
    order: [] as string[],
    isLocalDeployment: vi.fn(() => false),
    enforceRateLimit: vi.fn(async () => undefined),
    assertSafeRemoteUrl: vi.fn(async () => undefined),
    safeRemoteFetch: vi.fn(),
    cancelWorkflowRun: vi.fn(async () => undefined),
    cancelDeepReviewTree: vi.fn(async () => {
      mocks.order.push("cancelDeepReviewTree");
    }),
    settleAiJobQuota: vi.fn(async () => {
      mocks.order.push("settleAiJobQuota");
    }),
    personalWorkspace: vi.fn(async () => workspace),
    readLocalAiSecret: vi.fn(
      async (): Promise<
        { baseUrl: string; headers: Record<string, string> } | undefined
      > => undefined,
    ),
    requireAdmin: vi.fn(async () => workspace),
  };
});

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

vi.mock("~/server/deployment", () => ({
  isLocalDeployment: mocks.isLocalDeployment,
}));
vi.mock("~/server/security/rate-limit", () => ({
  enforceRateLimit: mocks.enforceRateLimit,
}));
vi.mock("~/server/security/remote-url", () => ({
  assertSafeRemoteUrl: mocks.assertSafeRemoteUrl,
  safeRemoteFetch: mocks.safeRemoteFetch,
}));
vi.mock("~/server/workflows/service", () => ({
  cancelWorkflowRun: mocks.cancelWorkflowRun,
  startAiJob: vi.fn(),
}));
vi.mock("~/server/review/deep/cancel", () => ({
  cancelDeepReviewTree: mocks.cancelDeepReviewTree,
}));
vi.mock("~/server/ai/local-configuration", async (importOriginal) => ({
  ...(await importOriginal<typeof import("~/server/ai/local-configuration")>()),
  readLocalAiSecret: mocks.readLocalAiSecret,
}));
vi.mock("~/server/workspaces/service", () => ({
  ensurePersonalWorkspace: mocks.personalWorkspace,
}));
vi.mock("~/server/workspaces/access", () => ({
  requirePersonalWorkspaceAdministrator: mocks.requireAdmin,
}));
vi.mock("~/server/ai/plan", () => ({
  PAID_AI_FEATURE: "paid_ai_models",
  SCALE_AI_FEATURE: "managed_ai_scale",
  ULTRA_AI_FEATURE: "managed_ai_ultra",
  managedAiPlanTier: (hasFeature: (feature: string) => boolean) =>
    hasFeature("managed_ai_ultra")
      ? "ultra"
      : hasFeature("managed_ai_scale")
        ? "scale"
        : hasFeature("paid_ai_models")
          ? "pro"
          : "free",
  managedSaasModel: () => "managed-model",
  managedAiPlanUsage: vi.fn(),
  managedAiMonthlyTokenLimit: () => 100_000,
  managedAiUserDailyRequestLimit: () => 1_000,
  managedAiMonthWindow: () => ({ startsAt: new Date(), resetsAt: new Date() }),
}));
// Partial: `createAiJob` stays real so the refusal it throws is the one the
// router has to recognise, while the quota settle is a database write.
vi.mock("~/server/ai/service", async (importOriginal) => ({
  ...(await importOriginal<typeof import("~/server/ai/service")>()),
  settleAiJobQuota: mocks.settleAiJobQuota,
}));

import { DEEP_REVIEW_UNENTITLED_MESSAGE } from "~/server/ai/service";
import { createCallerFactory } from "~/server/api/trpc";
import type { db as database } from "~/server/db";
import { aiRouter } from "./ai";

const createCaller = createCallerFactory(aiRouter);
const dialect = new PgDialect();

type Database = typeof database;

interface FakeState {
  aiJob?: Record<string, unknown>;
  usageRow?: Record<string, unknown>;
  /** The row a re-read returns after a guarded stop matched nothing. */
  finishedJob?: Record<string, unknown>;
}

/** Renders a drizzle predicate so a test can assert on the SQL it emits. */
function renderSql(value: unknown) {
  return dialect.sqlToQuery(value as SQL).sql;
}

/** Builds the smallest database double these read paths actually exercise. */
function createFakeDb(state: FakeState = {}) {
  const captured: {
    jobWhere?: unknown;
    usageSelection?: Record<string, unknown>;
    updates: Record<string, unknown>[];
  } = { updates: [] };

  const db = {
    query: {
      aiJobs: {
        findFirst: async (config: { where?: unknown }) => {
          captured.jobWhere ??= config.where;
          return captured.updates.length > 0 && state.finishedJob
            ? state.finishedJob
            : state.aiJob;
        },
      },
      aiPreferences: { findFirst: async () => undefined },
      localAiConfigurations: { findFirst: async () => undefined },
      users: { findFirst: async () => undefined },
      workflowRuns: { findFirst: async () => undefined },
    },
    update: () => ({
      set: (values: Record<string, unknown>) => ({
        where: () => {
          mocks.order.push("markCancelled");
          captured.updates.push(values);
          return {
            returning: async () =>
              state.finishedJob ? [] : [{ id: state.aiJob?.id }],
          };
        },
      }),
    }),
    select: (selection: Record<string, unknown>) => {
      captured.usageSelection = selection;
      const chain = {
        from: () => chain,
        innerJoin: () => chain,
        where: async () => (state.usageRow ? [state.usageRow] : []),
      };
      return chain;
    },
  };
  return { db: db as unknown as Database, captured };
}

/** Builds a caller for one reviewer at one entitlement level. */
function caller(db: Database, subscribed = false) {
  return createCaller({
    db,
    auth: { userId: "reviewer-1", has: () => subscribed },
    headers: new Headers(),
  });
}

beforeEach(() => {
  mocks.order.length = 0;
  vi.clearAllMocks();
  mocks.isLocalDeployment.mockReturnValue(false);
  freeDeepReview.enabled = false;
  mocks.personalWorkspace.mockResolvedValue(mocks.workspace);
  mocks.requireAdmin.mockResolvedValue(mocks.workspace);
});

describe("ai.configuration deep review availability", () => {
  it("advertises deep review to a subscribed hosted account", async () => {
    const { db } = createFakeDb();
    await expect(caller(db, true).configuration()).resolves.toMatchObject({
      deepReviewAvailable: true,
    });
  });

  it("withholds deep review from an unsubscribed hosted account", async () => {
    const { db } = createFakeDb();
    await expect(caller(db, false).configuration()).resolves.toMatchObject({
      deepReviewAvailable: false,
    });
  });

  it("advertises deep review to a free account when free review is on", async () => {
    freeDeepReview.enabled = true;
    const { db } = createFakeDb();
    await expect(caller(db, false).configuration()).resolves.toMatchObject({
      deepReviewAvailable: true,
    });
  });

  it("advertises deep review on the local appliance", async () => {
    mocks.isLocalDeployment.mockReturnValue(true);
    const { db } = createFakeDb();
    await expect(caller(db, false).configuration()).resolves.toMatchObject({
      deepReviewAvailable: true,
    });
  });

  it("reports a hosted account as ready to use AI", async () => {
    const { db } = createFakeDb();
    await expect(caller(db).configuration()).resolves.toMatchObject({
      ready: true,
    });
  });

  it("reports the local appliance as not ready until a provider is stored", async () => {
    mocks.isLocalDeployment.mockReturnValue(true);
    const { db } = createFakeDb();
    await expect(caller(db).configuration()).resolves.toMatchObject({
      configuration: null,
      deepReviewAvailable: true,
      ready: false,
    });
  });

  it.each([
    { selectedModel: "stored-model", ready: true },
    { selectedModel: "another-model", ready: false },
  ])(
    "reports the local appliance as ready only when the stored provider serves the selected model ($selectedModel)",
    async ({ selectedModel, ready }) => {
      mocks.isLocalDeployment.mockReturnValue(true);
      mocks.readLocalAiSecret.mockResolvedValueOnce({
        baseUrl: "http://127.0.0.1:11434/v1",
        headers: {},
      });
      const { db } = createFakeDb();
      const query = (db as unknown as { query: Record<string, unknown> }).query;
      query.aiPreferences = { findFirst: async () => ({ selectedModel }) };
      query.localAiConfigurations = {
        findFirst: async () => ({
          id: "local-configuration-1",
          provider: "openai_compatible",
          model: "stored-model",
        }),
      };
      await expect(caller(db).configuration()).resolves.toMatchObject({
        ready,
      });
    },
  );

  it("issues the preference, provider and account reads together", async () => {
    mocks.isLocalDeployment.mockReturnValue(true);
    let inFlight = 0;
    let peak = 0;
    /** Counts overlapping lookups by suspending before it resolves. */
    const lookup = async () => {
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      await Promise.resolve();
      inFlight -= 1;
      return undefined;
    };
    const db = {
      query: {
        aiPreferences: { findFirst: lookup },
        localAiConfigurations: { findFirst: lookup },
        users: { findFirst: lookup },
      },
    } as unknown as Database;
    await caller(db).configuration();
    expect(peak).toBe(3);
  });
});

describe("ai.testConfiguration provider credentials", () => {
  it.each(["bedrock", "azure_foundry"])(
    "requires an API key for %s",
    async (provider) => {
      mocks.isLocalDeployment.mockReturnValue(true);
      const { db } = createFakeDb();
      await expect(
        caller(db).testConfiguration({
          provider,
          model: "deployment-or-model-id",
          baseUrl: "https://provider.example/openai/v1",
          useManagedModels: false,
          mode: "on_demand",
          reviewPullRequests: false,
          autoPublishFindings: false,
          clearApiKey: false,
          clearHeaders: false,
          headers: {},
        }),
      ).resolves.toEqual({
        ok: false,
        error: "This provider requires an API key",
      });
    },
  );

  it.each([
    {
      provider: "bedrock",
      model: "openai.gpt-oss-120b",
      listedModel: "openai.gpt-oss-120b",
      modelVerified: true,
      baseUrl: "https://bedrock-runtime.us-east-1.amazonaws.com/openai/v1",
    },
    {
      provider: "azure_foundry",
      model: "reviewduck-deployment",
      listedModel: "gpt-5.4",
      modelVerified: false,
      baseUrl: "https://reviewduck.openai.azure.com/openai/v1",
    },
  ])(
    "verifies the documented $provider model endpoint",
    async ({ provider, model, listedModel, modelVerified, baseUrl }) => {
      mocks.isLocalDeployment.mockReturnValue(true);
      mocks.safeRemoteFetch.mockResolvedValueOnce(
        new Response(JSON.stringify({ data: [{ id: listedModel }] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      );
      const { db } = createFakeDb();

      await expect(
        caller(db).testConfiguration({
          provider,
          model,
          apiKey: "provider-key",
          baseUrl,
          useManagedModels: false,
          mode: "on_demand",
          reviewPullRequests: false,
          autoPublishFindings: false,
          clearApiKey: false,
          clearHeaders: false,
          headers: {},
        }),
      ).resolves.toMatchObject({ ok: true, model, modelVerified });
      expect(mocks.assertSafeRemoteUrl).toHaveBeenCalledWith(baseUrl, false);
      expect(mocks.safeRemoteFetch).toHaveBeenCalledWith(
        `${baseUrl}/models`,
        expect.objectContaining({
          headers: { authorization: "Bearer provider-key" },
        }),
        false,
      );
      expect(mocks.requireAdmin).toHaveBeenCalledOnce();
    },
  );

  it("refuses a member who cannot administer the workspace", async () => {
    mocks.isLocalDeployment.mockReturnValue(true);
    mocks.requireAdmin.mockRejectedValueOnce(
      new TRPCError({
        code: "FORBIDDEN",
        message: "Workspace administrator access required",
      }),
    );
    const { db } = createFakeDb();

    await expect(
      caller(db).testConfiguration({
        provider: "openrouter",
        model: "example/model",
        apiKey: "provider-key",
        baseUrl: "https://openrouter.ai/api/v1",
        useManagedModels: false,
        mode: "on_demand",
        reviewPullRequests: false,
        autoPublishFindings: false,
        clearApiKey: false,
        clearHeaders: false,
        headers: {},
      }),
    ).rejects.toMatchObject({
      code: "FORBIDDEN",
      message: "Workspace administrator access required",
    });
    expect(mocks.safeRemoteFetch).not.toHaveBeenCalled();
  });

  it("refuses a member before returning a missing-URL provider error", async () => {
    mocks.isLocalDeployment.mockReturnValue(true);
    mocks.requireAdmin.mockRejectedValueOnce(
      new TRPCError({
        code: "FORBIDDEN",
        message: "Workspace administrator access required",
      }),
    );
    const { db } = createFakeDb();

    await expect(
      caller(db).testConfiguration({
        provider: "openrouter",
        model: "example/model",
        useManagedModels: false,
        mode: "on_demand",
        reviewPullRequests: false,
        autoPublishFindings: false,
        clearApiKey: false,
        clearHeaders: false,
        headers: {},
      }),
    ).rejects.toMatchObject({
      code: "FORBIDDEN",
      message: "Workspace administrator access required",
    });
  });
});

describe("AI preference persistence", () => {
  /** Captures the preference upsert a procedure issues. */
  function preferenceDb(localModel?: string) {
    const writes: {
      values?: Record<string, unknown>;
      set?: Record<string, unknown>;
    } = {};
    const db = {
      query: {
        localAiConfigurations: {
          findFirst: async () =>
            localModel === undefined
              ? undefined
              : { provider: "ollama", model: localModel },
        },
      },
      insert: () => ({
        values: (values: Record<string, unknown>) => {
          writes.values = values;
          return {
            onConflictDoUpdate: async ({
              set,
            }: {
              set: Record<string, unknown>;
            }) => {
              writes.set = set;
            },
          };
        },
      }),
    } as unknown as Database;
    return { db, writes };
  }

  const preferences = {
    mode: "off" as const,
    reviewPullRequests: false,
    autoPublishFindings: false,
    maxReviewTokens: null,
  };

  it("saves local preferences without touching the selected model", async () => {
    mocks.isLocalDeployment.mockReturnValue(true);
    const { db, writes } = preferenceDb("saved-model");

    await expect(caller(db).savePreferences(preferences)).resolves.toEqual({
      ok: true,
    });

    expect(writes.values).toEqual({
      workspaceId: "workspace-1",
      selectedModel: "saved-model",
      ...preferences,
    });
    expect(writes.set).toEqual(preferences);
    expect(mocks.safeRemoteFetch).not.toHaveBeenCalled();
  });

  it("selects no model for a first local preference save", async () => {
    mocks.isLocalDeployment.mockReturnValue(true);
    const { db, writes } = preferenceDb();

    await caller(db).savePreferences(preferences);

    expect(writes.values).toMatchObject({ selectedModel: "" });
  });

  it("refuses a member who cannot administer the workspace", async () => {
    mocks.requireAdmin.mockRejectedValueOnce(
      new TRPCError({
        code: "FORBIDDEN",
        message: "Workspace administrator access required",
      }),
    );
    const { db, writes } = preferenceDb();

    await expect(caller(db).savePreferences(preferences)).rejects.toMatchObject(
      { code: "FORBIDDEN" },
    );
    expect(writes.values).toBeUndefined();
  });
});

describe("ai.testConfiguration OpenRouter credentials", () => {
  it("checks the key endpoint because the model list is public", async () => {
    mocks.isLocalDeployment.mockReturnValue(true);
    mocks.safeRemoteFetch.mockResolvedValueOnce(
      new Response('{"error":"unauthorized"}', { status: 401 }),
    );
    const { db } = createFakeDb();

    await expect(
      caller(db).testConfiguration({
        provider: "openrouter",
        model: "openai/gpt-4o",
        apiKey: "test-token-not-real",
        baseUrl: "https://openrouter.ai/api/v1",
        useManagedModels: false,
        clearApiKey: false,
        clearHeaders: false,
        headers: {},
      }),
    ).resolves.toMatchObject({ ok: false });
    expect(mocks.safeRemoteFetch).toHaveBeenCalledOnce();
    expect(mocks.safeRemoteFetch).toHaveBeenCalledWith(
      "https://openrouter.ai/api/v1/key",
      expect.objectContaining({
        headers: { authorization: "Bearer test-token-not-real" },
      }),
      false,
    );
  });

  it("requires a key before calling OpenRouter", async () => {
    mocks.isLocalDeployment.mockReturnValue(true);
    const { db } = createFakeDb();

    await expect(
      caller(db).testConfiguration({
        provider: "openrouter",
        model: "openai/gpt-4o",
        baseUrl: "https://openrouter.ai/api/v1",
        useManagedModels: false,
        clearApiKey: false,
        clearHeaders: false,
        headers: {},
      }),
    ).resolves.toEqual({
      ok: false,
      error: "This provider requires an API key",
    });
    expect(mocks.safeRemoteFetch).not.toHaveBeenCalled();
  });
});

describe("ai.start deep review refusal", () => {
  it("tells an unentitled caller it needs a plan, not to try again", async () => {
    const { db } = createFakeDb();
    await expect(
      caller(db, false).start({
        pullRequestId: "3f1d1f9c-6b0b-4a2f-8a1c-9d5e2b7c4a10",
        kind: "review",
      }),
    ).rejects.toThrow(DEEP_REVIEW_UNENTITLED_MESSAGE);
  });

  it("does not fall through to any other reviewer", async () => {
    const { db } = createFakeDb();
    await caller(db, false)
      .start({
        pullRequestId: "3f1d1f9c-6b0b-4a2f-8a1c-9d5e2b7c4a10",
        kind: "review",
      })
      .catch(() => undefined);
    expect(mocks.order).toEqual([]);
  });

  it("does not leak unexpected start failures", async () => {
    const service = await import("~/server/ai/service");
    const job = vi
      .spyOn(service, "createAiJob")
      .mockRejectedValueOnce(new Error("relation ai_jobs does not exist"));
    const error = vi
      .spyOn(console, "error")
      .mockImplementation(() => undefined);
    const { db } = createFakeDb();
    await expect(
      caller(db, true).start({
        pullRequestId: "3f1d1f9c-6b0b-4a2f-8a1c-9d5e2b7c4a10",
        kind: "review",
      }),
    ).rejects.toThrow("Could not start the AI assistant. Try again.");
    job.mockRestore();
    error.mockRestore();
  });
});

describe("ai.cancel", () => {
  it("refuses to resolve a deep-review child by id", async () => {
    const { db, captured } = createFakeDb({ aiJob: undefined });
    await expect(
      caller(db).cancel({ jobId: "b0a1c2d3-e4f5-4061-8273-8495a6b7c8d9" }),
    ).rejects.toThrow();
    expect(renderSql(captured.jobWhere)).toContain('"parentJobId" is null');
  });

  it("closes the review tree after cancelling and before settling", async () => {
    const { db } = createFakeDb({
      aiJob: {
        id: "5d4c3b2a-1908-4f7e-9d6c-5b4a39281706",
        kind: "review",
        workflowRunId: null,
      },
    });
    await expect(
      caller(db).cancel({ jobId: "5d4c3b2a-1908-4f7e-9d6c-5b4a39281706" }),
    ).resolves.toEqual({ status: "cancelled" });
    // The tree sweep must see a parent already marked cancelled, or its
    // finalize would accept the run as completed, and it must run before the
    // one-shot settle, which would otherwise book the children's tokens as
    // zero.
    expect(mocks.order).toEqual([
      "markCancelled",
      "cancelDeepReviewTree",
      "settleAiJobQuota",
    ]);
  });

  it("leaves a run that already finished as it ended", async () => {
    const { db } = createFakeDb({
      aiJob: {
        id: "5d4c3b2a-1908-4f7e-9d6c-5b4a39281706",
        kind: "review",
        status: "completed",
        workflowRunId: null,
      },
    });
    await expect(
      caller(db).cancel({ jobId: "5d4c3b2a-1908-4f7e-9d6c-5b4a39281706" }),
    ).resolves.toEqual({ status: "completed" });
    expect(mocks.order).toEqual([]);
    expect(mocks.cancelDeepReviewTree).not.toHaveBeenCalled();
  });

  it("finishes a stop whose tree close failed the first time", async () => {
    const { db } = createFakeDb({
      aiJob: {
        id: "5d4c3b2a-1908-4f7e-9d6c-5b4a39281706",
        kind: "review",
        status: "cancelled",
        quotaSettledAt: null,
        workflowRunId: null,
      },
    });
    await expect(
      caller(db).cancel({ jobId: "5d4c3b2a-1908-4f7e-9d6c-5b4a39281706" }),
    ).resolves.toEqual({ status: "cancelled" });
    expect(mocks.order).toEqual(["cancelDeepReviewTree", "settleAiJobQuota"]);
  });

  it("does nothing more for a stop that already settled", async () => {
    const { db } = createFakeDb({
      aiJob: {
        id: "5d4c3b2a-1908-4f7e-9d6c-5b4a39281706",
        kind: "review",
        status: "cancelled",
        quotaSettledAt: new Date("2026-12-15T10:00:00Z"),
        workflowRunId: null,
      },
    });
    await expect(
      caller(db).cancel({ jobId: "5d4c3b2a-1908-4f7e-9d6c-5b4a39281706" }),
    ).resolves.toEqual({ status: "cancelled" });
    expect(mocks.order).toEqual([]);
  });

  it("keeps the outcome of a run that finished while it was being stopped", async () => {
    const { db, captured } = createFakeDb({
      aiJob: {
        id: "5d4c3b2a-1908-4f7e-9d6c-5b4a39281706",
        kind: "review",
        status: "running",
        workflowRunId: null,
      },
      finishedJob: { status: "completed" },
    });
    await expect(
      caller(db).cancel({ jobId: "5d4c3b2a-1908-4f7e-9d6c-5b4a39281706" }),
    ).resolves.toEqual({ status: "completed" });
    expect(captured.updates).toHaveLength(1);
    expect(mocks.cancelDeepReviewTree).not.toHaveBeenCalled();
    expect(mocks.settleAiJobQuota).not.toHaveBeenCalled();
  });

  it("leaves an explanation cancel on the single-job path", async () => {
    const { db } = createFakeDb({
      aiJob: {
        id: "5d4c3b2a-1908-4f7e-9d6c-5b4a39281706",
        kind: "explain",
        workflowRunId: null,
      },
    });
    await caller(db).cancel({ jobId: "5d4c3b2a-1908-4f7e-9d6c-5b4a39281706" });
    expect(mocks.cancelDeepReviewTree).not.toHaveBeenCalled();
    expect(mocks.order).toEqual(["markCancelled", "settleAiJobQuota"]);
  });
});

describe("ai.usage over a review tree", () => {
  it("counts only the parents as runs", async () => {
    const { db, captured } = createFakeDb();
    await caller(db).usage({
      pullRequestId: "3f1d1f9c-6b0b-4a2f-8a1c-9d5e2b7c4a10",
    });
    expect(renderSql(captured.usageSelection?.runs)).toBe(
      'count(*) filter (where "open_review_duck_ai_job"."parentJobId" is null)',
    );
  });

  it("sums tokens across the whole tree, where the children spend them", async () => {
    const { db, captured } = createFakeDb();
    await caller(db).usage({
      pullRequestId: "3f1d1f9c-6b0b-4a2f-8a1c-9d5e2b7c4a10",
    });
    for (const column of ["inputTokens", "outputTokens", "totalTokens"]) {
      expect(renderSql(captured.usageSelection?.[column])).not.toContain(
        "filter",
      );
    }
  });

  it("reports one run carrying the tokens its children consumed", async () => {
    const { db } = createFakeDb({
      usageRow: {
        runs: "1",
        inputTokens: "700",
        outputTokens: "200",
        cacheReadTokens: "50",
        cacheWriteTokens: "10",
        totalTokens: "900",
      },
    });
    await expect(
      caller(db).usage({
        pullRequestId: "3f1d1f9c-6b0b-4a2f-8a1c-9d5e2b7c4a10",
      }),
    ).resolves.toEqual({
      runs: 1,
      inputTokens: 700,
      outputTokens: 200,
      cacheReadTokens: 50,
      cacheWriteTokens: 10,
      totalTokens: 900,
    });
  });
});

describe("persisted PR review lookup", () => {
  it("keeps an older snapshot's run discoverable while scoping it to its reviewer", async () => {
    const job = {
      id: "saved-run",
      status: "completed",
      snapshotId: "old-snapshot",
      agentVersion: "old-version",
    };
    const { db, captured } = createFakeDb({ aiJob: job });
    const result = await caller(db).reviewStatus({
      pullRequestId: "3f1d1f9c-6b0b-4a2f-8a1c-9d5e2b7c4a10",
    });
    expect(result).toEqual(job);
    const sql = renderSql(captured.jobWhere);
    expect(sql).toContain('"userId"');
    expect(sql).toContain('"parentJobId" is null');
    expect(sql).not.toContain('"snapshotId"');
    expect(sql).not.toContain('"agentVersion"');
  });

  it("refuses details when the requested run is not owned by the caller", async () => {
    const { db, captured } = createFakeDb();
    await expect(
      caller(db).reviewRun({ jobId: "3f1d1f9c-6b0b-4a2f-8a1c-9d5e2b7c4a10" }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(renderSql(captured.jobWhere)).toContain('"userId"');
  });
});
