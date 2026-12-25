import { gzipSync } from "node:zlib";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import {
  pullRequests,
  rateLimits,
  scanReports,
  users,
  workspaces,
} from "@/drizzle/schema";
import { POST } from "~/app/api/sarif/route.shared";
import type { ScanReport } from "~/lib/scan-result";
import { scanRouter } from "~/server/api/routers/scan";
import { createCallerFactory } from "~/server/api/trpc";
import { db } from "~/server/db";
import {
  createMovedCodeFixture,
  publishFixtureRevision,
} from "~/test/moved-code-fixture";
import { pruneExpiredScanReports } from "./scan-results";

const provider = vi.hoisted(() => ({
  listCheckAnnotations: vi.fn<() => Promise<ScanReport[]>>(),
}));
vi.mock("~/server/providers/credentials", async (importOriginal) => ({
  ...(await importOriginal<typeof import("~/server/providers/credentials")>()),
  providerForConnection: async () => provider,
}));

const headSha = "d".repeat(40);
let ownerId: string;
let workspaceId: string;
let pullRequestId: string;
let repositoryId: string;

/** Calls the scan procedures as the workspace's owner. */
function scan() {
  return createCallerFactory(scanRouter)({
    db,
    auth: { userId: ownerId, has: () => true },
    headers: new Headers(),
  });
}

/** Creates a token of the fixture's repository. */
async function createToken() {
  return scan().createToken({ repositoryId, label: "CI" });
}

/** Writes a SARIF file with one problem per line given. */
function sarif(tool: string, ...lines: number[]) {
  return JSON.stringify({
    version: "2.1.0",
    runs: [
      {
        tool: { driver: { name: tool } },
        results: lines.map((startLine) => ({
          message: { text: `Problem on ${startLine}` },
          locations: [
            {
              physicalLocation: {
                artifactLocation: { uri: "/builds/shop/src/a.ts" },
                region: { startLine },
              },
            },
          ],
        })),
      },
    ],
  });
}

/** Uploads a file as a CI job does. */
function upload(
  token: string,
  body: BodyInit,
  { commit = headSha }: { commit?: string } = {},
) {
  return POST(
    new Request(`https://review.example/api/sarif?commit=${commit}`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}` },
      body,
    }),
  );
}

beforeAll(async () => {
  ({ ownerId, workspaceId, pullRequestId } = await createMovedCodeFixture());
  const pullRequest = await db.query.pullRequests.findFirst({
    where: eq(pullRequests.id, pullRequestId),
  });
  if (!pullRequest) throw new Error("Pull request missing");
  repositoryId = pullRequest.repositoryId;
  await publishFixtureRevision({
    workspaceId,
    pullRequestId,
    headSha,
    version: 2,
    files: [
      {
        path: "src/a.ts",
        content:
          "export function a() {\n  return 1;\n}\n\nexport function b() {\n  return 2;\n}",
        changeType: "added",
      },
    ],
  });
});

beforeEach(async () => {
  provider.listCheckAnnotations.mockReset().mockResolvedValue([]);
  await db
    .delete(scanReports)
    .where(eq(scanReports.repositoryId, repositoryId));
});

afterAll(async () => {
  await db
    .delete(rateLimits)
    .where(eq(rateLimits.key, `scip-upload:${repositoryId}`));
  await db.delete(pullRequests).where(eq(pullRequests.id, pullRequestId));
  await db.delete(workspaces).where(eq(workspaces.id, workspaceId));
  await db.delete(users).where(eq(users.id, ownerId));
});

it("shows what was uploaded for the newest revision on its units", async () => {
  const { token } = await createToken();
  await upload(token, sarif("Linter", 2), { commit: "e".repeat(40) });
  await expect(scan().results({ pullRequestId })).resolves.toEqual({
    results: [],
    tools: [],
    total: 0,
  });

  const response = await upload(token, sarif("Linter", 2, 4));
  expect(response.status).toBe(200);
  await expect(response.json()).resolves.toEqual({
    reports: [{ tool: "Linter", results: 2 }],
  });
  await upload(token, gzipSync(sarif("Scanner")));
  // Line 4 stands between the two functions, on no unit.
  await expect(scan().results({ pullRequestId })).resolves.toMatchObject({
    results: [{ line: 2, path: "src/a.ts", tool: "Linter" }],
    tools: ["Linter", "Scanner"],
    total: 1,
  });

  // A later run of the same tool replaces the earlier one.
  await upload(token, sarif("Linter", 6));
  await expect(scan().results({ pullRequestId })).resolves.toMatchObject({
    results: [{ line: 6 }],
    total: 1,
  });
});

it("adds what checks marked, once, and works without them", async () => {
  const { token } = await createToken();
  await upload(token, sarif("Linter", 2));
  const marked = {
    rule: null,
    level: "error",
    path: "src/a.ts",
    helpUrl: null,
  } as const;
  provider.listCheckAnnotations.mockResolvedValue([
    {
      tool: "lint",
      category: "",
      results: [
        { ...marked, line: 2, message: "Problem on 2" },
        { ...marked, line: 6, message: "Type error" },
        { ...marked, line: 1, message: "Elsewhere", path: ".github" },
      ],
    },
  ]);
  await expect(scan().results({ pullRequestId })).resolves.toMatchObject({
    results: [
      { line: 6, tool: "lint" },
      { line: 2, tool: "Linter" },
    ],
    tools: ["Linter"],
  });

  const logged = vi.spyOn(console, "error").mockReturnValue();
  provider.listCheckAnnotations.mockRejectedValue(new Error("Offline"));
  await expect(scan().results({ pullRequestId })).resolves.toMatchObject({
    total: 1,
  });
  expect(logged).toHaveBeenCalledOnce();
  logged.mockRestore();
});

it("refuses a revoked token and a file it cannot read", async () => {
  const { id, token } = await createToken();
  expect((await upload(token, "not json")).status).toBe(400);
  const unnamed = await upload(token, sarif("Linter"), { commit: "main" });
  expect(unnamed.status).toBe(400);
  await expect(scan().tokens({ repositoryId })).resolves.toContainEqual(
    expect.objectContaining({ id, lastUsedAt: expect.any(Date) }),
  );
  await scan().revokeToken({ id, repositoryId });
  expect((await upload(token, sarif("Linter", 2))).status).toBe(401);
  await expect(scan().results({ pullRequestId })).resolves.toMatchObject({
    total: 0,
  });
});

it("forgets reports after a month", async () => {
  const { token } = await createToken();
  await upload(token, sarif("Linter", 2));
  await pruneExpiredScanReports(db);
  await expect(scan().results({ pullRequestId })).resolves.toMatchObject({
    total: 1,
  });
  await db
    .update(scanReports)
    .set({ createdAt: new Date(Date.now() - 31 * 86_400_000) })
    .where(eq(scanReports.repositoryId, repositoryId));
  await pruneExpiredScanReports(db);
  await expect(scan().results({ pullRequestId })).resolves.toMatchObject({
    total: 0,
  });
});
