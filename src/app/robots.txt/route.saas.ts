import { PRIVATE_SITE_PATHS, SITE_URL } from "~/lib/site";

export const dynamic = "force-static";

/** Lets crawlers index the public landing page and skips account-only routes. */
export function GET() {
  const body = [
    "User-agent: *",
    "Allow: /",
    ...PRIVATE_SITE_PATHS.map((path) => `Disallow: ${path}`),
    "",
    `Sitemap: ${SITE_URL}/sitemap.xml`,
    "",
  ].join("\n");
  return new Response(body, {
    headers: { "Content-Type": "text/plain; charset=utf-8" },
  });
}
