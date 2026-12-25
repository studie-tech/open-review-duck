import "server-only";

import { createHash, randomBytes } from "node:crypto";
import { and, asc, eq, sql } from "drizzle-orm";
import { agentTokens } from "@/drizzle/schema";
import type { db as database } from "~/server/db";

type Database = typeof database;

/** How many tokens a person can have at a time. */
const MAXIMUM_TOKENS = 20;
/** How old the time of last use gets before another call refreshes it. */
const LAST_USED_PRECISION_MS = 60_000;
/** Names the application, so that a leaked token can be recognized. */
const TOKEN_PREFIX = "reviewduck_";

/** Hashes a token. Its 256 random bits leave a fast hash nothing to give away. */
function tokenHash(token: string) {
  return createHash("sha256").update(token).digest("hex");
}

/**
 * Creates a token that lets a coding agent read what its owner can read, and
 * returns it, once. Nothing is created for someone who has as many as they may
 * have.
 */
export async function createAgentToken(
  db: Database,
  { label, userId }: { label: string; userId: string },
) {
  const token = `${TOKEN_PREFIX}${randomBytes(32).toString("base64url")}`;
  return db.transaction(async (tx) => {
    await tx.execute(
      sql`select pg_advisory_xact_lock(hashtext(${`agent-tokens:${userId}`}))`,
    );
    const held = await tx.$count(agentTokens, eq(agentTokens.userId, userId));
    if (held >= MAXIMUM_TOKENS) return undefined;
    const [created] = await tx
      .insert(agentTokens)
      .values({ label, tokenHash: tokenHash(token), userId })
      .returning({ id: agentTokens.id });
    return created && { id: created.id, token };
  });
}

/** Lists someone's tokens, oldest first. */
export function listAgentTokens(db: Database, userId: string) {
  return db
    .select({
      id: agentTokens.id,
      label: agentTokens.label,
      createdAt: agentTokens.createdAt,
      lastUsedAt: agentTokens.lastUsedAt,
    })
    .from(agentTokens)
    .where(eq(agentTokens.userId, userId))
    .orderBy(asc(agentTokens.createdAt), asc(agentTokens.id));
}

/** Deletes one of someone's tokens, which stops working at once. */
export async function revokeAgentToken(
  db: Database,
  { id, userId }: { id: string; userId: string },
) {
  await db
    .delete(agentTokens)
    .where(and(eq(agentTokens.id, id), eq(agentTokens.userId, userId)));
}

/** Finds whose token this is, and records roughly when it was last used. */
export async function authorizeAgentToken(db: Database, token: string) {
  if (!token.startsWith(TOKEN_PREFIX)) return undefined;
  const [found] = await db
    .select({
      id: agentTokens.id,
      lastUsedAt: agentTokens.lastUsedAt,
      userId: agentTokens.userId,
    })
    .from(agentTokens)
    .where(eq(agentTokens.tokenHash, tokenHash(token)));
  if (!found) return undefined;
  const now = new Date();
  // Agents call in bursts, so not every call is worth a write.
  if (
    !found.lastUsedAt ||
    now.getTime() - found.lastUsedAt.getTime() > LAST_USED_PRECISION_MS
  ) {
    await db
      .update(agentTokens)
      .set({ lastUsedAt: now })
      .where(eq(agentTokens.id, found.id));
  }
  return found.userId;
}
