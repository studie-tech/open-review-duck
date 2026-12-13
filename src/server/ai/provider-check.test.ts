import { describe, expect, it, vi } from "vitest";
import {
  checkProviderConnection,
  describeProviderHttpError,
} from "./provider-check";

const modelList = { data: [{ id: "listed-model" }] };

/** A JSON response with the given status. */
function json(status: number, body: unknown = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

/** Builds a fake provider that answers by path and records each request. */
function provider(routes: Record<string, (authorized: boolean) => Response>) {
  const calls: { path: string; authorized: boolean }[] = [];
  const fetchRemote = vi.fn(async (url: string, init: RequestInit) => {
    const path = new URL(url).pathname;
    const authorized = Boolean(
      (init.headers as Record<string, string>).authorization,
    );
    calls.push({ path, authorized });
    const route = routes[path];
    return route ? route(authorized) : json(404);
  });
  return { fetchRemote, calls };
}

const base = {
  model: "listed-model",
  baseUrl: "https://provider.example/api/v1",
  headers: {},
};

describe("checkProviderConnection", () => {
  it("rejects an OpenRouter key its public model list would accept", async () => {
    const { fetchRemote, calls } = provider({
      "/api/v1/key": () => json(401),
      "/api/v1/models": () => json(200, modelList),
    });

    await expect(
      checkProviderConnection(
        { ...base, provider: "openrouter", apiKey: "not-a-real-key" },
        fetchRemote,
      ),
    ).resolves.toEqual({
      ok: false,
      error: expect.stringContaining("rejected the credentials (HTTP 401)"),
    });
    expect(calls).toEqual([{ path: "/api/v1/key", authorized: true }]);
  });

  it("verifies an OpenRouter key through its key endpoint", async () => {
    const { fetchRemote } = provider({
      "/api/v1/key": () => json(200, { data: {} }),
      "/api/v1/models": () => json(200, modelList),
    });

    await expect(
      checkProviderConnection(
        { ...base, provider: "openrouter", apiKey: "valid-key" },
        fetchRemote,
      ),
    ).resolves.toMatchObject({
      ok: true,
      credentials: "verified",
      modelVerified: true,
    });
  });

  it("reports a key as unchecked when the model list is public", async () => {
    const { fetchRemote, calls } = provider({
      "/api/v1/models": () => json(200, modelList),
    });

    await expect(
      checkProviderConnection(
        { ...base, provider: "opencode", apiKey: "any-key" },
        fetchRemote,
      ),
    ).resolves.toMatchObject({ ok: true, credentials: "unchecked" });
    expect(calls).toEqual([
      { path: "/api/v1/models", authorized: true },
      { path: "/api/v1/models", authorized: false },
    ]);
  });

  it("verifies a key when the model list refuses anonymous requests", async () => {
    const { fetchRemote } = provider({
      "/api/v1/models": (authorized) =>
        authorized ? json(200, modelList) : json(401),
    });

    await expect(
      checkProviderConnection(
        { ...base, provider: "openai", apiKey: "valid-key" },
        fetchRemote,
      ),
    ).resolves.toMatchObject({ ok: true, credentials: "verified" });
  });

  it("makes no claim about credentials that were never sent", async () => {
    const { fetchRemote, calls } = provider({
      "/api/v1/models": () => json(200, modelList),
    });

    await expect(
      checkProviderConnection({ ...base, provider: "ollama" }, fetchRemote),
    ).resolves.toMatchObject({ ok: true, credentials: "none" });
    expect(calls).toHaveLength(1);
  });

  it("names a missing model and an unexpected model list", async () => {
    const missing = provider({
      "/api/v1/models": () => json(200, modelList),
    });
    await expect(
      checkProviderConnection(
        { ...base, provider: "ollama", model: "GPT-4o" },
        missing.fetchRemote,
      ),
    ).resolves.toEqual({
      ok: false,
      error: expect.stringContaining("does not list the model GPT-4o"),
    });

    const malformed = provider({
      "/api/v1/models": () => json(200, { models: [] }),
    });
    await expect(
      checkProviderConnection(
        { ...base, provider: "ollama" },
        malformed.fetchRemote,
      ),
    ).resolves.toEqual({
      ok: false,
      error: expect.stringContaining("not in the OpenAI-compatible format"),
    });
  });

  it("explains a provider that cannot be reached", async () => {
    const refused = Object.assign(new Error("connect ECONNREFUSED ::1:11434"), {
      code: "ECONNREFUSED",
    });
    const fetchRemote = vi.fn(async () => {
      throw refused;
    });

    await expect(
      checkProviderConnection(
        { ...base, provider: "ollama", baseUrl: "http://localhost:11434/v1" },
        fetchRemote,
      ),
    ).resolves.toEqual({
      ok: false,
      error: expect.stringContaining("Nothing is listening at localhost:11434"),
    });
  });
});

describe("provider error copy", () => {
  it("points authentication and path failures at the field to fix", () => {
    expect(describeProviderHttpError(403, "models")).toMatch(/API key/);
    expect(describeProviderHttpError(404, "models")).toMatch(/\/v1/);
    expect(describeProviderHttpError(500, "models")).toBe(
      "The provider returned HTTP 500.",
    );
  });
});
