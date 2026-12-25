import "server-only";

import { randomBytes, randomUUID } from "node:crypto";
import { hash, verify } from "@node-rs/argon2";
import { and, asc, eq, isNull, sql } from "drizzle-orm";
import { repositories, semanticUploadCredentials } from "@/drizzle/schema";
import type { db as database } from "~/server/db";
import { enforceRateLimit } from "~/server/security/rate-limit";

type Database = typeof database;
const CREDENTIAL_TOKEN =
  /^(?<id>[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})\.[A-Za-z0-9_-]{32,}$/i;

/** How many tokens a repository can have at a time. */
const MAXIMUM_CREDENTIALS = 20;

/** Keeps the tokens of a repository that nobody revoked. */
function activeCredentialsOf(repositoryId: string) {
  return and(
    eq(semanticUploadCredentials.repositoryId, repositoryId),
    isNull(semanticUploadCredentials.revokedAt),
  );
}

/** Creates a lookup-addressable bearer token while keeping its secret random. */
export function newSemanticUploadCredential() {
  const id = randomUUID();
  return { id, token: `${id}.${randomBytes(48).toString("base64url")}` };
}

/** Resolves and verifies one repository credential. */
export async function authorizeSemanticUploadCredential(
  db: Database,
  repositoryId: string,
  token: string,
) {
  const repository = await db.query.repositories.findFirst({
    columns: { id: true },
    where: eq(repositories.id, repositoryId),
  });
  if (!repository) return undefined;
  const credentialId = CREDENTIAL_TOKEN.exec(token)?.groups?.id;
  if (!credentialId) return undefined;
  await enforceRateLimit(db, `scip-upload:${repositoryId}`, 30, 60_000);
  const [credential] = await db
    .select({
      id: semanticUploadCredentials.id,
      tokenHash: semanticUploadCredentials.tokenHash,
      workspaceId: repositories.workspaceId,
      revokedAt: semanticUploadCredentials.revokedAt,
    })
    .from(semanticUploadCredentials)
    .innerJoin(
      repositories,
      eq(semanticUploadCredentials.repositoryId, repositories.id),
    )
    .where(
      and(
        eq(semanticUploadCredentials.repositoryId, repositoryId),
        isNull(semanticUploadCredentials.revokedAt),
        eq(semanticUploadCredentials.id, credentialId),
      ),
    )
    .limit(1);
  if (!credential || !(await verify(credential.tokenHash, token))) return;
  return credential;
}

/**
 * Resolves the repository an upload token belongs to, for uploads that name no
 * repository themselves.
 */
export async function authorizeUploadToken(db: Database, token: string) {
  const id = CREDENTIAL_TOKEN.exec(token)?.groups?.id;
  if (!id) return undefined;
  const named = await db.query.semanticUploadCredentials.findFirst({
    columns: { repositoryId: true },
    where: eq(semanticUploadCredentials.id, id),
  });
  if (!named) return undefined;
  const { repositoryId } = named;
  const credential = await authorizeSemanticUploadCredential(
    db,
    repositoryId,
    token,
  );
  if (!credential) return undefined;
  await db
    .update(semanticUploadCredentials)
    .set({ lastUsedAt: new Date() })
    .where(eq(semanticUploadCredentials.id, credential.id));
  return { repositoryId, workspaceId: credential.workspaceId };
}

/**
 * Creates a token that uploads to one repository and returns it, once. Only
 * its hash is stored. Nothing is created once a repository has as many as it
 * may have.
 */
export async function createUploadCredential(
  db: Database,
  { label, repositoryId }: { label: string; repositoryId: string },
) {
  const { id, token } = newSemanticUploadCredential();
  const tokenHash = await hash(token, {
    algorithm: 2,
    memoryCost: 19_456,
    timeCost: 2,
    parallelism: 1,
  });
  return db.transaction(async (tx) => {
    await tx.execute(
      sql`select pg_advisory_xact_lock(hashtext(${`scip-credentials:${repositoryId}`}))`,
    );
    const active = await tx.$count(
      semanticUploadCredentials,
      activeCredentialsOf(repositoryId),
    );
    if (active >= MAXIMUM_CREDENTIALS) return undefined;
    await tx
      .insert(semanticUploadCredentials)
      .values({ id, label, repositoryId, tokenHash });
    return { id, token };
  });
}

/** Lists the tokens that can upload to a repository, oldest first. */
export function listUploadCredentials(db: Database, repositoryId: string) {
  return db
    .select({
      id: semanticUploadCredentials.id,
      label: semanticUploadCredentials.label,
      createdAt: semanticUploadCredentials.createdAt,
      lastUsedAt: semanticUploadCredentials.lastUsedAt,
    })
    .from(semanticUploadCredentials)
    .where(activeCredentialsOf(repositoryId))
    .orderBy(asc(semanticUploadCredentials.createdAt));
}
