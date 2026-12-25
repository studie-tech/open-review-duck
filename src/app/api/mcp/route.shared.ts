import { TRPCError } from "@trpc/server";
import { NextResponse } from "next/server";
import { answerAgent } from "~/server/agents/mcp";
import { authorizeAgentToken } from "~/server/agents/tokens";
import { db } from "~/server/db";
import { enforceRateLimit } from "~/server/security/rate-limit";

/** Answers a refused request. */
function refusal(status: number, error: string, headers?: HeadersInit) {
  return NextResponse.json({ error }, { status, headers });
}

/** Serves the Model Context Protocol to the coding agent of a token's owner. */
export async function POST(request: Request) {
  const token = /^Bearer\s+(\S+)$/i.exec(
    request.headers.get("authorization") ?? "",
  )?.[1];
  const userId = token && (await authorizeAgentToken(db, token));
  if (!userId) {
    return refusal(
      401,
      "Send a token from the settings of ReviewDuck as a bearer token.",
      { "WWW-Authenticate": "Bearer" },
    );
  }
  try {
    await enforceRateLimit(db, `agent:${userId}`, 120, 60_000);
  } catch (cause) {
    if (cause instanceof TRPCError && cause.code === "TOO_MANY_REQUESTS") {
      return refusal(429, cause.message);
    }
    throw cause;
  }
  return answerAgent(request, userId);
}
