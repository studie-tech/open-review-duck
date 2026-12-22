import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  local: vi.fn(),
  usage: vi.fn(),
  runs: vi.fn(),
  execute: vi.fn(),
  catalog: vi.fn(),
  access: vi.fn(),
}));
vi.mock("workflow/runtime", () => ({
  getWorld: async () => ({ runs: { list: mocks.runs } }),
}));
vi.mock("uploadthing/server", () => ({
  UTApi: class {
    getUsageInfo = mocks.usage;
  },
}));
vi.mock("~/server/deployment", () => ({ isLocalDeployment: mocks.local }));
vi.mock("node:fs/promises", async (original) => ({
  ...(await original<typeof import("node:fs/promises")>()),
  access: mocks.access,
}));
vi.mock("~/env", () => ({
  env: {
    OPENROUTER_MODEL_ALLOWLIST: "provider/model",
    OPENROUTER_MANAGEMENT_KEY: "management-test",
    CLERK_SECRET_KEY: "clerk-test",
    UPLOADTHING_TOKEN: "storage-test",
    LOCAL_DATA_DIR: "/data",
  },
}));
vi.mock("~/server/db", () => ({
  db: {
    execute: mocks.execute,
    query: { managedAiModels: { findFirst: mocks.catalog } },
  },
}));

import { GET } from "./route.shared";

const clerk = "https://api.clerk.com/v1/instance";
const credits = "https://openrouter.ai/api/v1/credits";
const endpoints =
  "https://openrouter.ai/api/v1/models/provider/model/endpoints";
const endpoint = { status: 0, supported_parameters: ["tools"] };
const remote = vi.fn<(url: string, init: RequestInit) => Promise<Response>>();
let minute = 0;
let responses: Record<string, unknown>;

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubEnv("WORKFLOW_TARGET_WORLD", "vercel");
  mocks.local.mockReturnValue(false);
  mocks.access.mockResolvedValue(undefined);
  mocks.execute.mockResolvedValue({
    rows: [{ migrations: true, schema: true, exists: true }],
  });
  mocks.catalog.mockResolvedValue({ supportsTools: true });
  responses = {
    [clerk]: { id: "instance" },
    [credits]: { data: { total_credits: 10, total_usage: 1 } },
    [endpoints]: { data: { id: "provider/model", endpoints: [endpoint] } },
  };
  remote.mockImplementation(async (url) => {
    const body = responses[url];
    if (body instanceof Error) throw body;
    return body instanceof Response ? body : Response.json(body);
  });
  vi.stubGlobal("fetch", remote);
  // Start each test beyond the lifetime of the last provider check.
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(2026, 0, 1).getTime() + ++minute * 60_000);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("GET /api/health", () => {
  it("reports readiness with read-only requests and isolates each credential", async () => {
    const response = await GET();
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.text()).toContain('"healthy":true');
    expect(remote).toHaveBeenCalledTimes(3);
    for (const [url, init] of remote.mock.calls) {
      expect(init.method ?? "GET").toBe("GET");
      expect(init.body).toBeUndefined();
      expect(init.redirect).toBe("error");
      expect(init.signal).toBeInstanceOf(AbortSignal);
      expect(init.headers).toEqual(
        {
          [clerk]: { authorization: "Bearer clerk-test" },
          [credits]: { authorization: "Bearer management-test" },
          [endpoints]: undefined,
        }[url],
      );
    }
  });

  it.each([
    ["clerk", clerk, new Error("private diagnostic")],
    [
      "openrouter",
      credits,
      new Response("private diagnostic", { status: 401 }),
    ],
    ["openrouter", credits, { data: { total_credits: 5, total_usage: 5 } }],
    ["model", endpoints, { data: { id: "provider/model", endpoints: [] } }],
    [
      "model",
      endpoints,
      {
        data: {
          id: "provider/model",
          endpoints: [{ ...endpoint, status: -1 }],
        },
      },
    ],
    [
      "model",
      endpoints,
      {
        data: {
          id: "provider/model",
          endpoints: [{ ...endpoint, supported_parameters: [] }],
        },
      },
    ],
    [
      "model",
      endpoints,
      { data: { id: "wrong/model", endpoints: [endpoint] } },
    ],
    ["model", endpoints, new Response("bad json")],
  ] as const)("fails closed for %s", async (check, url, body) => {
    responses[url] = body;
    const response = await GET();
    expect(response.status).toBe(503);
    const result = await response.json();
    expect(result).toMatchObject({
      healthy: false,
      checks: { [check]: false, postgres: true },
    });
    expect(JSON.stringify(result)).not.toMatch(
      /private|management-test|clerk-test|provider\/model/,
    );
  });

  it("accepts remaining active grants after paid credits are exhausted", async () => {
    responses[credits] = {
      data: {
        total_credits: 1,
        total_usage: 1,
        grant_credits: 2,
        grant_usage: 1,
      },
    };
    expect((await GET()).status).toBe(200);
  });

  it("coalesces provider requests but always checks Postgres and refreshes the next poll", async () => {
    await Promise.all([GET(), GET()]);
    expect(remote).toHaveBeenCalledTimes(3);
    mocks.execute.mockRejectedValueOnce(new Error("private database url"));
    const failed = await GET();
    expect(failed.status).toBe(503);
    expect(await failed.text()).not.toContain("private");
    vi.advanceTimersByTime(30_000);
    expect((await GET()).status).toBe(200);
    expect(remote).toHaveBeenCalledTimes(6);
  });

  it("returns 503 for pending migrations even with a responsive database", async () => {
    mocks.execute.mockResolvedValue({
      rows: [{ migrations: false, schema: true }],
    });
    const response = await GET();
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({
      healthy: false,
      checks: { postgres: true, migrations: false, schema: true },
    });
  });

  it("requires a tool-capable local catalog entry for the managed model", async () => {
    mocks.catalog.mockResolvedValue(undefined);
    const response = await GET();
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({
      checks: { catalog: false, model: true },
    });
  });

  it("reports storage and workflow outages without dispatching a run", async () => {
    mocks.usage.mockRejectedValue(new Error("storage unavailable"));
    mocks.runs.mockRejectedValue(new Error("workflow unavailable"));
    const response = await GET();
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({
      checks: { storage: false, workflow: false },
    });
    expect(mocks.runs).toHaveBeenCalledWith(
      expect.objectContaining({ resolveData: "none" }),
    );
  });

  it("fails closed when the database pool stalls", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    mocks.execute.mockReturnValue(new Promise(() => {}));
    const pending = GET();
    await vi.advanceTimersByTimeAsync(8_000);
    const response = await pending;
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({
      checks: { postgres: false },
    });
  });

  it("keeps local workflow and storage checks offline", async () => {
    mocks.local.mockReturnValue(true);
    vi.stubEnv("WORKFLOW_TARGET_WORLD", "@workflow/world-postgres");
    expect((await GET()).status).toBe(200);
    mocks.access.mockRejectedValue(new Error("read-only"));
    mocks.execute.mockResolvedValue({
      rows: [{ migrations: true, schema: true, exists: false }],
    });
    const response = await GET();
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({
      checks: { workflow: false, storage: false },
    });
    expect(remote).not.toHaveBeenCalled();
    expect(mocks.runs).not.toHaveBeenCalled();
    expect(mocks.usage).not.toHaveBeenCalled();
    expect(mocks.catalog).not.toHaveBeenCalled();
  });
});
