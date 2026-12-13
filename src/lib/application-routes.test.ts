import { describe, expect, it } from "vitest";
import { isApplicationPath } from "./application-routes";

describe("isApplicationPath", () => {
  it.each([
    "/dashboard",
    "/dashboard/achievements",
    "/evaluations",
    "/pullrequests",
    "/repo-reviews/monitor/read",
    "/review/7c3a0b36-6a52-4b8b-9df5-0d2c8a2d9a10",
    "/review/import",
    "/settings",
    "/settings/providers",
  ])("treats %s as an authenticated page", (pathname) => {
    expect(isApplicationPath(pathname)).toBe(true);
  });

  it.each([
    "/",
    "/sign-in",
    "/sign-up/verify",
    "/local/setup",
    "/robots.txt",
    "/reviews",
    "/dashboards",
    "/api/trpc/review.get",
  ])("leaves %s public", (pathname) => {
    expect(isApplicationPath(pathname)).toBe(false);
  });
});
