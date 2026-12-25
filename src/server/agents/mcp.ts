import "server-only";

import {
  type CallToolResult,
  createMcpHandler,
  McpServer,
} from "@modelcontextprotocol/server";
import { TRPCError } from "@trpc/server";
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import { z } from "zod";
import {
  providerConnections,
  pullRequests,
  repositories,
  users,
  workspaceMembers,
} from "@/drizzle/schema";
import {
  matchesPullRequestRepository,
  parsePullRequestLink,
} from "~/lib/pull-request-link";
import { createCaller } from "~/server/api/root";
import { db } from "~/server/db";
import { latestPublishedSnapshot } from "~/server/sync/snapshot-versions";
import { findingsReport, inboxReport, reviewReport } from "./report";

/** A problem whose message helps an agent, or the person it works for. */
class AgentRequestError extends Error {}

/**
 * Finds the pull request a link names among those someone can open. When two
 * of their workspaces have it, the one they work in comes first.
 */
async function pullRequestOf(userId: string, url: string) {
  const link = parsePullRequestLink(url);
  if (!link) {
    throw new AgentRequestError("This is not the link of a pull request.");
  }
  const candidates = await db
    .select({
      id: pullRequests.id,
      provider: providerConnections.provider,
      webUrl: repositories.webUrl,
    })
    .from(pullRequests)
    .innerJoin(repositories, eq(pullRequests.repositoryId, repositories.id))
    .innerJoin(
      providerConnections,
      eq(repositories.connectionId, providerConnections.id),
    )
    .innerJoin(
      workspaceMembers,
      eq(repositories.workspaceId, workspaceMembers.workspaceId),
    )
    .innerJoin(users, eq(workspaceMembers.userId, users.id))
    .where(
      and(
        eq(workspaceMembers.userId, userId),
        eq(pullRequests.number, link.number),
      ),
    )
    .orderBy(
      sql`${repositories.workspaceId} is distinct from ${users.activeWorkspaceId}`,
      desc(pullRequests.updatedAt),
    );
  const found = candidates.find((candidate) =>
    matchesPullRequestRepository(link, candidate),
  );
  if (!found) {
    throw new AgentRequestError(
      "ReviewDuck does not have this pull request. Open it in ReviewDuck once to import it.",
    );
  }
  return found.id;
}

/** Finds the provider links of pull requests. */
async function pullRequestLinks(ids: string[]) {
  const found = await db
    .select({ id: pullRequests.id, webUrl: pullRequests.webUrl })
    .from(pullRequests)
    .where(inArray(pullRequests.id, ids));
  return new Map(found.map(({ id, webUrl }) => [id, webUrl]));
}

/** Answers a tool call, with what went wrong if the agent can act on it. */
async function answer(report: () => Promise<string>): Promise<CallToolResult> {
  try {
    return { content: [{ type: "text", text: await report() }] };
  } catch (cause) {
    const readable =
      cause instanceof AgentRequestError ||
      (cause instanceof TRPCError && cause.code !== "INTERNAL_SERVER_ERROR");
    if (!readable) console.error("An agent's request failed", cause);
    return {
      isError: true,
      content: [
        {
          type: "text",
          text: readable ? cause.message : "ReviewDuck could not answer this.",
        },
      ],
    };
  }
}

const pullRequestInput = z.object({
  url: z
    .string()
    .max(4_096)
    .describe(
      "The link of the pull request, such as https://github.com/acme/shop/pull/12",
    ),
});

/**
 * Describes ReviewDuck to one person's coding agent.
 *
 * Every tool only reads, and reads as that person. A sign-off says that a
 * person looked at the code, so there is deliberately no tool for one.
 */
function agentServer(userId: string) {
  const api = createCaller({
    db,
    auth: { userId, has: () => false },
    headers: new Headers(),
  });
  const server = new McpServer(
    { name: "reviewduck", title: "ReviewDuck", version: "1.0.0" },
    {
      instructions:
        "ReviewDuck splits pull requests into units, such as functions, that people sign off one by one, and reviews them with AI. Use get_findings to learn what to fix in a pull request. Push the fixes, and the next review checks them. Only a person can sign off units.",
    },
  );
  const annotations = { readOnlyHint: true, openWorldHint: false };

  server.registerTool(
    "list_pull_requests",
    {
      title: "List pull requests",
      description:
        "Lists the open pull requests in the user's ReviewDuck inbox, the most pressing first, with what each one waits for and how much of it is signed off.",
      annotations,
    },
    () =>
      answer(async () => {
        const inbox = await api.review.dashboard();
        return inboxReport(
          inbox,
          await pullRequestLinks(inbox.map(({ id }) => id)),
        );
      }),
  );

  server.registerTool(
    "get_review",
    {
      title: "Get review progress",
      description:
        "Says how far the user's review of a pull request is, and lists the changed units that are not signed off.",
      inputSchema: pullRequestInput,
      annotations,
    },
    ({ url }) =>
      answer(async () => {
        const pullRequestId = await pullRequestOf(userId, url);
        return reviewReport(await api.review.workspace({ pullRequestId }));
      }),
  );

  server.registerTool(
    "get_findings",
    {
      title: "Get findings",
      description:
        "Lists the open problems of a pull request with their files and lines: findings of ReviewDuck's AI review with suggested fixes, checks of the team that are not met, and what linters and scanners reported on the changed code.",
      inputSchema: pullRequestInput,
      annotations,
    },
    ({ url }) =>
      answer(async () => {
        const pullRequestId = await pullRequestOf(userId, url);
        const [review, scan, revision] = await Promise.all([
          api.review.deepReviewFindings({ pullRequestId }),
          api.scan.results({ pullRequestId }),
          latestPublishedSnapshot(db, pullRequestId),
        ]);
        return findingsReport({ headSha: revision?.headSha, review, scan });
      }),
  );
  return server;
}

/** Answers one request of a person's coding agent. */
export function answerAgent(request: Request, userId: string) {
  return createMcpHandler(() => agentServer(userId), {
    onerror: (error) => console.error("An agent's request failed", error),
  }).fetch(request);
}
