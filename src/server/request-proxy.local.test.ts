import { type NextFetchEvent, NextRequest } from "next/server";
import { describe, expect, it } from "vitest";
import { LOCAL_SESSION_COOKIE } from "~/lib/deployment";
import { deploymentProxy } from "./request-proxy.local";

/** Sends one request through the local proxy. */
function proxy(path: string, headers: Record<string, string> = {}) {
  const request = new NextRequest(`http://localhost:3000${path}`, {
    headers: { host: "localhost:3000", ...headers },
  });
  return deploymentProxy(request, {} as NextFetchEvent);
}

describe("local request proxy", () => {
  it("rejects requests that do not come through loopback", () => {
    const response = proxy("/dashboard", { host: "reviewduck.example" });

    expect(response.status).toBe(403);
  });

  it("redirects application pages to setup before rendering when no session exists", () => {
    const response = proxy("/review/import");

    expect(response.status).toBe(307);
    expect(response.headers.get("location")).toBe(
      "http://localhost:3000/local/setup",
    );
  });

  it("lets a browser with a session cookie reach the page with a nonce policy", () => {
    const response = proxy("/dashboard", {
      cookie: `${LOCAL_SESSION_COOKIE}=token`,
    });

    expect(response.headers.get("location")).toBeNull();
    expect(response.headers.get("Content-Security-Policy")).toContain(
      "'nonce-",
    );
  });

  it("keeps the setup page reachable without a session", () => {
    const response = proxy("/local/setup");

    expect(response.headers.get("location")).toBeNull();
    expect(response.headers.get("Content-Security-Policy")).toBeTruthy();
  });
});
