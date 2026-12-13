import { describe, expect, it } from "vitest";
import { GET } from "./route.saas";

describe("robots.txt", () => {
  it("keeps crawlers out of account-only pages", async () => {
    const body = await GET().text();

    expect(body).toContain("Disallow: /dashboard");
    expect(body).toContain("Disallow: /review/");
    expect(body).toContain("Sitemap: https://www.reviewduck.ai/sitemap.xml");
  });

  it("lets crawlers fetch the sign-in pages so they can read their noindex", async () => {
    const body = await GET().text();

    expect(body).not.toContain("/sign-in");
    expect(body).not.toContain("/sign-up");
  });
});
