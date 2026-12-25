import { eq, like } from "drizzle-orm";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import {
  pullRequests,
  rateLimits,
  repositories,
  reviewQueueItems,
  users,
  workspaces,
} from "@/drizzle/schema";
import { POST } from "~/app/api/mcp/route.shared";
import { agentRouter } from "~/server/api/routers/agent";
import { createCallerFactory } from "~/server/api/trpc";
import { db } from "~/server/db";
import { saveScanReports } from "~/server/review/scan-results";
import {
  createMovedCodeFixture,
  publishFixtureRevision,
} from "~/test/moved-code-fixture";

vi.mock("~/server/providers/credentials", async (importOriginal) => ({
  ...(await importOriginal<typeof import("~/server/providers/credentials")>()),
  providerForConnection: async () => ({}),
}));

const headSha = "d".repeat(40);
let owner: Awaited<ReturnType<typeof createMovedCodeFixture>>;
let stranger: Awaited<ReturnType<typeof createMovedCodeFixture>>;
let repositoryId: string;
let url: string;

/** Calls the token procedures as someone. */
function agent(userId: string) {
  return createCallerFactory(agentRouter)({
    db,
    auth: { userId, has: () => false },
    headers: new Headers(),
  });
}

/** Sends one request as an agent does. */
function send(token: string, method: string, params?: object) {
  return POST(
    new Request("https://review.example/api/mcp", {
      method: "POST",
      headers: {
        accept: "application/json, text/event-stream",
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        "mcp-protocol-version": "2025-06-18",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    }),
  );
}

/** Reads the result out of the event an answer is sent as. */
async function resultOf(response: Response) {
  const data = /^data: (.*)$/m.exec(await response.text())?.[1];
  return JSON.parse(data ?? "{}").result;
}

/** Uses a tool and returns what the agent gets to read. */
async function use(token: string, name: string, input: object = {}) {
  const result = await resultOf(
    await send(token, "tools/call", { name, arguments: input }),
  );
  return { text: result.content[0].text as string, failed: !!result.isError };
}

beforeAll(async () => {
  owner = await createMovedCodeFixture();
  stranger = await createMovedCodeFixture();
  const [pullRequest] = await db
    .select({
      number: pullRequests.number,
      repositoryId: pullRequests.repositoryId,
    })
    .from(pullRequests)
    .where(eq(pullRequests.id, owner.pullRequestId));
  if (!pullRequest) throw new Error("Pull request missing");
  repositoryId = pullRequest.repositoryId;
  const webUrl = `https://github.com/agents/${repositoryId}`;
  await db
    .update(repositories)
    .set({ webUrl })
    .where(eq(repositories.id, repositoryId));
  url = `${webUrl}/pull/${pullRequest.number}`;
  await publishFixtureRevision({
    workspaceId: owner.workspaceId,
    pullRequestId: owner.pullRequestId,
    headSha,
    version: 2,
    files: [
      {
        path: "src/a.ts",
        content: "export function a() {\n  return 1;\n}",
        changeType: "added",
      },
    ],
  });
  await db
    .insert(reviewQueueItems)
    .values({
      pullRequestId: owner.pullRequestId,
      userId: owner.ownerId,
      source: "manual",
    })
    .onConflictDoNothing();
});

afterAll(async () => {
  for (const { ownerId, pullRequestId, workspaceId } of [owner, stranger]) {
    await db.delete(rateLimits).where(like(rateLimits.key, `%${ownerId}`));
    await db.delete(pullRequests).where(eq(pullRequests.id, pullRequestId));
    await db.delete(workspaces).where(eq(workspaces.id, workspaceId));
    await db.delete(users).where(eq(users.id, ownerId));
  }
});

it("offers tools that only read", async () => {
  const { token } = await agent(owner.ownerId).createToken({ label: "Laptop" });
  const { tools } = await resultOf(await send(token, "tools/list"));
  expect(tools).toMatchObject(
    ["list_pull_requests", "get_review", "get_findings"].map((name) => ({
      name,
      annotations: { readOnlyHint: true },
    })),
  );
});

it("reads the reviews of the token's owner", async () => {
  const { token } = await agent(owner.ownerId).createToken({ label: "Laptop" });
  expect((await use(token, "list_pull_requests")).text).toContain(
    "0 of 1 unit signed off",
  );
  expect((await use(token, "get_review", { url })).text).toContain(
    "- a in src/a.ts:1-3",
  );
  await saveScanReports(db, {
    commitSha: headSha,
    repositoryId,
    workspaceId: owner.workspaceId,
    reports: [
      {
        tool: "Linter",
        category: "",
        results: [
          {
            rule: "no-magic",
            level: "warning",
            message: "Name this number",
            path: "src/a.ts",
            line: 2,
            helpUrl: null,
          },
        ],
      },
    ],
  });
  expect((await use(token, "get_findings", { url })).text).toContain(
    "- warning, src/a.ts:2, Linter no-magic: Name this number",
  );
});

it("tells nobody about the pull requests of others", async () => {
  const { token } = await agent(stranger.ownerId).createToken({
    label: "Mine",
  });
  for (const tool of ["get_review", "get_findings"]) {
    await expect(use(token, tool, { url })).resolves.toEqual({
      failed: true,
      text: expect.stringContaining("does not have this pull request"),
    });
  }
  await expect(
    use(token, "get_review", { url: "https://example.com" }),
  ).resolves.toEqual({
    failed: true,
    text: "This is not the link of a pull request.",
  });
});

it("refuses a token that is unknown, revoked or used too much", async () => {
  const mine = agent(owner.ownerId);
  const { id, token } = await mine.createToken({ label: "Lost laptop" });
  expect((await send(token, "tools/list")).status).toBe(200);
  await expect(mine.tokens()).resolves.toContainEqual(
    expect.objectContaining({ id, lastUsedAt: expect.any(Date) }),
  );
  // Somebody else cannot revoke it.
  await agent(stranger.ownerId).revokeToken({ id });
  await db
    .update(rateLimits)
    .set({ count: 1_000 })
    .where(eq(rateLimits.key, `agent:${owner.ownerId}`));
  expect((await send(token, "tools/list")).status).toBe(429);
  await mine.revokeToken({ id });
  const refused = await send(token, "tools/list");
  expect(refused.status).toBe(401);
  expect(refused.headers.get("www-authenticate")).toBe("Bearer");
  expect((await send("reviewduck_guess", "tools/list")).status).toBe(401);
});

it("limits how many tokens somebody has", async () => {
  const theirs = agent(stranger.ownerId);
  for (let held = (await theirs.tokens()).length; held < 20; held += 1) {
    await theirs.createToken({ label: `Token ${held}` });
  }
  await expect(theirs.createToken({ label: "One more" })).rejects.toThrow(
    "Revoke a token",
  );
});
