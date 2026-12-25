import { afterEach, expect, it, vi } from "vitest";
import { GitHubProvider } from "./github";

vi.mock("~/server/security/remote-url", () => ({
  /** Sends provider requests to the stubbed fetch of each test. */
  safeRemoteFetch: (url: string, init: RequestInit) =>
    globalThis.fetch(url, init),
}));

afterEach(() => vi.unstubAllGlobals());

it("reads what finished checks marked on a commit", async () => {
  const run = { status: "completed", html_url: "https://github.com/runs/1" };
  const fetchMock = vi.fn(async (url: string) =>
    Response.json(
      url.includes("/check-runs/1/annotations")
        ? [
            {
              path: "src/a.ts",
              start_line: 4,
              annotation_level: "failure",
              title: "no-undef",
              message: "'total' is not defined.",
            },
            {
              path: "src/a.ts",
              start_line: 9,
              annotation_level: "notice",
              title: "Slow test",
              message: "",
            },
            {
              path: "src/a.ts",
              start_line: 1,
              annotation_level: null,
              title: null,
              message: null,
            },
          ]
        : {
            check_runs: [
              { ...run, id: 1, name: "lint", output: { annotations_count: 3 } },
              { ...run, id: 2, name: "test", output: { annotations_count: 0 } },
              {
                id: 3,
                name: "build",
                status: "in_progress",
                output: { annotations_count: 2 },
              },
            ],
          },
    ),
  );
  vi.stubGlobal("fetch", fetchMock);
  const provider = new GitHubProvider("token");
  await expect(
    provider.listCheckAnnotations("7", "a".repeat(40)),
  ).resolves.toEqual([
    {
      tool: "lint",
      category: "",
      results: [
        {
          rule: "no-undef",
          level: "error",
          message: "'total' is not defined.",
          path: "src/a.ts",
          line: 4,
          helpUrl: "https://github.com/runs/1",
        },
        {
          rule: null,
          level: "note",
          message: "Slow test",
          path: "src/a.ts",
          line: 9,
          helpUrl: "https://github.com/runs/1",
        },
      ],
    },
  ]);
  expect(fetchMock).toHaveBeenCalledTimes(2);
});
