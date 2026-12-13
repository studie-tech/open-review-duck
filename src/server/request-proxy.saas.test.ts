import type { NextRequest } from "next/server";
import { describe, expect, it, vi } from "vitest";
import { COMMENT_IMAGE_CSP_SOURCES } from "~/lib/content-security-policy";
import { deploymentProxy } from "./request-proxy.saas";

type ProxyHandler = (
  auth: { protect: () => Promise<unknown> },
  request: NextRequest,
) => Promise<void>;

const captured = vi.hoisted(() => ({
  handler: undefined as unknown,
  options: undefined as unknown,
}));

vi.mock("@clerk/nextjs/server", () => ({
  clerkMiddleware: vi.fn((handler: unknown, options: unknown) => {
    captured.handler = handler;
    captured.options = options;
    return vi.fn();
  }),
}));
vi.mock("~/env", () => ({ env: { NEXT_PUBLIC_SENTRY_DSN: undefined } }));

/** Runs the captured Clerk handler for one path and reports whether it protected it. */
async function protects(pathname: string) {
  const protect = vi.fn(async () => undefined);
  await (captured.handler as ProxyHandler)({ protect }, {
    nextUrl: new URL(`https://www.reviewduck.ai${pathname}`),
  } as NextRequest);
  return protect.mock.calls.length > 0;
}

describe("hosted request proxy", () => {
  it("allows HTTPS attachments while preserving strict script and connection restrictions", () => {
    expect(deploymentProxy).toBeDefined();
    expect(captured.options).toMatchObject({
      contentSecurityPolicy: {
        strict: true,
        directives: {
          "img-src": [...COMMENT_IMAGE_CSP_SOURCES],
          "script-src": ["'wasm-unsafe-eval'"],
          "connect-src": ["'self'", "https://*.ufs.sh"],
          "object-src": ["'none'"],
        },
      },
    });
  });

  it("sends signed-out visitors to the application's own sign-in pages", () => {
    expect(captured.options).toMatchObject({
      signInUrl: "/sign-in",
      signUpUrl: "/sign-up",
    });
  });

  it("protects application pages before they render", async () => {
    await expect(protects("/dashboard")).resolves.toBe(true);
    await expect(protects("/review/import")).resolves.toBe(true);
    await expect(protects("/settings/providers")).resolves.toBe(true);
  });

  it("leaves public pages and API routes to their own handling", async () => {
    await expect(protects("/")).resolves.toBe(false);
    await expect(protects("/sign-in")).resolves.toBe(false);
    await expect(protects("/api/trpc/review.get")).resolves.toBe(false);
  });
});
