import { createHash, randomUUID } from "node:crypto";
import { TRPCError } from "@trpc/server";
import { and, asc, eq, inArray, ne, notExists, sql } from "drizzle-orm";
import {
  credentialAuditEvents,
  localCredentials,
  oauthCredentials,
  providerConnections,
  providerPatCredentials,
  pullRequests,
  repositories,
  reviewQueueItems,
  userProviderCredentials,
  workspaceMembers,
} from "@/drizzle/schema";
import { env } from "~/env";
import { priorityInboxRepositoryKey } from "~/lib/priority-inbox";
import { parseProviderBaseUrl } from "~/lib/provider-base-url";
import { supportsTokenReplacement } from "~/lib/provider-credential-recovery";
import { viewerOwnsPullRequest } from "~/lib/pull-request-involvement";
import type { PullRequestLabel } from "~/lib/pull-request-labels";
import {
  excludeImportedPullRequests,
  sortUnimportedPullRequests,
} from "~/lib/unimported-pull-requests";
import { managedAiPlanTier } from "~/server/ai/plan";
import {
  DEEP_REVIEW_UNENTITLED_MESSAGE,
  deepReviewAvailable,
} from "~/server/ai/service";
import type { db as database } from "~/server/db";
import { isLocalDeployment } from "~/server/deployment";
import { createProvider } from "~/server/providers";
import { providerConnectionErrorMessage } from "~/server/providers/connection-error";
import {
  providerForConnection,
  revokeGitHubInstallation,
  revokeProviderOAuth,
} from "~/server/providers/credentials";
import { exportRepositoryReviewData } from "~/server/providers/export";
import {
  githubAppJwt,
  githubInstallationSettingsUrl,
} from "~/server/providers/github-app-authorization";
import { interactiveVerificationPolicy } from "~/server/providers/http";
import { cachedInboxDiscovery } from "~/server/providers/inbox-cache";
import {
  reconcileRepositoryIntake,
  reconcileWorkspaceIntake,
} from "~/server/providers/intake";
import { supportsAssignedIntake } from "~/server/providers/intake-policy";
import {
  hostedPatBaseUrl,
  sealProviderPat,
} from "~/server/providers/pat-credential";
import { ProviderError, type ProviderName } from "~/server/providers/types";
import {
  deleteUserProviderCredential,
  listUserProviderCredentials,
  revokeUserProviderCredentials,
  savePersonalProviderPat,
} from "~/server/providers/user-credentials";
import {
  ensureProviderWebhook,
  removeProviderWebhook,
} from "~/server/providers/webhook-registration";
import { shouldActivateQueueItem } from "~/server/review/queue-policy";
import {
  enforceRateLimit,
  formatRetryDelay,
} from "~/server/security/rate-limit";
import { assertSafeRemoteUrl } from "~/server/security/remote-url";
import { sealVaultSecret } from "~/server/security/vault";
import { recoverAbandonedPullRequestSyncs } from "~/server/workflows/recovery";
import { pruneReviewSnapshotsAndDrain } from "~/server/workflows/retention-drain-start";
import {
  requireCurrentWorkspaceAdministrator,
  requireWorkspaceMembership,
} from "~/server/workspaces/access";
import { ensureCurrentWorkspace } from "~/server/workspaces/service";
import {
  connectionIdSchema,
  connectPersonalProviderSchema,
  connectProviderSchema,
  importRepositorySchema,
  repositoryAutomaticReviewsSchema,
  repositoryIdSchema,
  repositoryIntakeSchema,
  repositoryRetentionSchema,
  saveCommentIdentitySchema,
} from "~/validators/provider";
import { createTRPCRouter, protectedProcedure } from "../trpc";

const PROVIDER_WEBHOOK_REGISTRATION_ERROR =
  "Automatic provider notifications could not be enabled with this account. Reviews still work; use Check now to fetch updates.";

const DUPLICATE_CONNECTION_TOKEN_ERROR =
  "Another connection in this workspace already uses this token. Remove that connection first, or supply a different token.";

/** Number of matching pull requests an intake preview names individually. */
const INTAKE_PREVIEW_LIMIT = 10;

/** Refuses a new connection whose token and URL another connection already holds. */
function duplicateConnectionError(displayName: string) {
  return new TRPCError({
    code: "BAD_REQUEST",
    message: `This token is already connected as “${displayName}”. Select that connection in the list, or use a different token.`,
  });
}

/** The API each provider reaches when a connection names no URL. */
const PUBLIC_PROVIDER_API_URLS: Partial<Record<ProviderName, string>> = {
  github: "https://api.github.com",
  gitlab: "https://gitlab.com/api/v4",
  bitbucket: "https://api.bitbucket.org/2.0",
};

/**
 * Fingerprints a token for the endpoint it reaches. Naming a provider's public
 * API stores the same fingerprint as naming no URL. A stored connection may
 * carry the hash of another spelling of the same endpoint, so `matches` holds
 * every spelling's hash for the duplicate lookup.
 */
function connectionTokenFingerprints(key: {
  workspaceId: string;
  provider: ProviderName;
  baseUrl: string | undefined;
  typedBaseUrl: string | undefined;
  token: string;
}) {
  const publicUrl = PUBLIC_PROVIDER_API_URLS[key.provider];
  const endpoint = key.baseUrl === publicUrl ? "" : (key.baseUrl ?? "");
  const spellings = new Set([
    endpoint,
    key.baseUrl ?? "",
    key.typedBaseUrl ?? "",
  ]);
  if (!endpoint && publicUrl) spellings.add(publicUrl);
  /** Hashes the token under one spelling of its endpoint. */
  const hash = (spelling: string) =>
    createHash("sha256")
      .update(`${key.workspaceId}\0${key.provider}\0${spelling}\0${key.token}`)
      .digest("hex");
  return { fingerprint: hash(endpoint), matches: [...spellings].map(hash) };
}

/** Explains when another verification attempt will be accepted. */
function connectionAttemptLimitMessage(retryInMilliseconds: number) {
  return `Too many connection attempts. Try again in ${formatRetryDelay(retryInMilliseconds)}.`;
}

type Transaction = Parameters<
  Parameters<(typeof database)["transaction"]>[0]
>[0];

/**
 * Refuses a create that lost the race for a token to a concurrent request,
 * naming the connection that now holds it.
 */
async function concurrentDuplicateConnectionError(
  tx: Transaction,
  key: {
    workspaceId: string;
    provider: (typeof providerConnections.$inferSelect)["provider"];
    fingerprint: string;
  },
) {
  const holder = await tx.query.providerConnections.findFirst({
    columns: { displayName: true },
    where: and(
      eq(providerConnections.workspaceId, key.workspaceId),
      eq(providerConnections.provider, key.provider),
      eq(providerConnections.credentialFingerprint, key.fingerprint),
    ),
  });
  if (!holder) return new Error("Could not persist provider connection");
  return duplicateConnectionError(holder.displayName);
}

/**
 * Frees the local-credential fingerprint a recovery is about to store on its own
 * credential row. A credential no connection points at still holds its token's
 * fingerprint and would collide on the unique index, so it is deleted; a row
 * another connection still points at is refused instead, because deleting it
 * would strip that connection of its credential.
 */
async function releaseLocalCredentialFingerprint(
  tx: Transaction,
  claim: {
    workspaceId: string;
    kind: string;
    fingerprint: string;
    credentialId: string;
  },
) {
  const conflicting = await tx.query.localCredentials.findFirst({
    where: and(
      eq(localCredentials.workspaceId, claim.workspaceId),
      eq(localCredentials.kind, claim.kind),
      eq(localCredentials.fingerprint, claim.fingerprint),
      ne(localCredentials.id, claim.credentialId),
    ),
  });
  if (!conflicting) return;
  const owner = await tx.query.providerConnections.findFirst({
    where: eq(providerConnections.localCredentialId, conflicting.id),
  });
  if (owner) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: DUPLICATE_CONNECTION_TOKEN_ERROR,
    });
  }
  await tx
    .delete(localCredentials)
    .where(eq(localCredentials.id, conflicting.id));
}

export const providerRouter = createTRPCRouter({
  listConnections: protectedProcedure.query(async ({ ctx }) => {
    const workspace = await ensureCurrentWorkspace(ctx.db, ctx.auth.userId);
    return ctx.db
      .select({
        id: providerConnections.id,
        provider: providerConnections.provider,
        displayName: providerConnections.displayName,
        baseUrl: providerConnections.baseUrl,
        credentialKind: providerConnections.credentialKind,
        credentialStatus: providerConnections.credentialStatus,
        createdAt: providerConnections.createdAt,
      })
      .from(providerConnections)
      .where(eq(providerConnections.workspaceId, workspace.id))
      .orderBy(asc(providerConnections.createdAt), asc(providerConnections.id));
  }),

  commentIdentity: protectedProcedure.query(async ({ ctx }) => {
    const workspace = await ensureCurrentWorkspace(ctx.db, ctx.auth.userId);
    const [membership, connections, credentials] = await Promise.all([
      ctx.db.query.workspaceMembers.findFirst({
        columns: { publishAsSelf: true },
        where: and(
          eq(workspaceMembers.workspaceId, workspace.id),
          eq(workspaceMembers.userId, ctx.auth.userId),
        ),
      }),
      ctx.db.query.providerConnections.findMany({
        columns: {
          id: true,
          provider: true,
          displayName: true,
          credentialKind: true,
          baseUrl: true,
        },
        where: eq(providerConnections.workspaceId, workspace.id),
        orderBy: [
          asc(providerConnections.createdAt),
          asc(providerConnections.id),
        ],
      }),
      listUserProviderCredentials(ctx.db, ctx.auth.userId, workspace.id),
    ]);
    const identityByConnection = new Map(
      credentials.map((credential) => [credential.connectionId, credential]),
    );
    return {
      publishAsSelf: membership?.publishAsSelf === true,
      connections: connections.map((connection) => ({
        connectionId: connection.id,
        provider: connection.provider,
        displayName: connection.displayName,
        credentialKind: connection.credentialKind,
        baseUrl: connection.baseUrl,
        identity: identityByConnection.get(connection.id) ?? null,
      })),
    };
  }),

  saveCommentIdentity: protectedProcedure
    .input(saveCommentIdentitySchema)
    .mutation(async ({ ctx, input }) => {
      const workspace = await ensureCurrentWorkspace(ctx.db, ctx.auth.userId);
      const [membership] = await ctx.db
        .update(workspaceMembers)
        .set({ publishAsSelf: input.publishAsSelf })
        .where(
          and(
            eq(workspaceMembers.workspaceId, workspace.id),
            eq(workspaceMembers.userId, ctx.auth.userId),
          ),
        )
        .returning({ publishAsSelf: workspaceMembers.publishAsSelf });
      if (!membership) throw new TRPCError({ code: "NOT_FOUND" });
      return membership;
    }),

  connectPersonalCredential: protectedProcedure
    .input(connectPersonalProviderSchema)
    .mutation(async ({ ctx, input, signal }) => {
      await enforceRateLimit(
        ctx.db,
        `personal-provider-connect:${input.connectionId}:${ctx.auth.userId}`,
        10,
        10 * 60_000,
        { describe: connectionAttemptLimitMessage },
      );
      const connection = await ctx.db.query.providerConnections.findFirst({
        where: eq(providerConnections.id, input.connectionId),
      });
      if (!connection) throw new TRPCError({ code: "NOT_FOUND" });
      await requireWorkspaceMembership(
        ctx.db,
        connection.workspaceId,
        ctx.auth.userId,
      );
      try {
        return await savePersonalProviderPat(ctx.db, {
          userId: ctx.auth.userId,
          connection,
          accessToken: input.accessToken,
          signal,
        });
      } catch (cause) {
        if (cause instanceof TRPCError) throw cause;
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: providerConnectionErrorMessage(connection.provider, cause),
          cause,
        });
      }
    }),

  disconnectPersonalCredential: protectedProcedure
    .input(connectionIdSchema)
    .mutation(async ({ ctx, input }) => {
      const workspace = await ensureCurrentWorkspace(ctx.db, ctx.auth.userId);
      const connection = await ctx.db.query.providerConnections.findFirst({
        where: and(
          eq(providerConnections.id, input.connectionId),
          eq(providerConnections.workspaceId, workspace.id),
        ),
      });
      if (!connection) throw new TRPCError({ code: "NOT_FOUND" });
      const { revoked } = await deleteUserProviderCredential(
        ctx.db,
        ctx.auth.userId,
        connection,
      );
      return {
        disconnected: true as const,
        remoteRevokeComplete: revoked,
      };
    }),

  connect: protectedProcedure
    .input(connectProviderSchema)
    .mutation(async ({ ctx, input, signal }) => {
      const localMode = isLocalDeployment();
      const workspace = await requireCurrentWorkspaceAdministrator(
        ctx.db,
        ctx.auth.userId,
      );
      const existingConnection = input.connectionId
        ? await ctx.db.query.providerConnections.findFirst({
            where: and(
              eq(providerConnections.id, input.connectionId),
              eq(providerConnections.workspaceId, workspace.id),
            ),
          })
        : undefined;
      if (input.connectionId && !existingConnection) {
        throw new TRPCError({ code: "NOT_FOUND" });
      }
      if (
        existingConnection &&
        (existingConnection.provider !== input.provider ||
          !supportsTokenReplacement(
            localMode,
            existingConnection.credentialKind,
          ))
      ) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message:
            "This connection must be reauthorized with its original method.",
        });
      }
      const parsedBaseUrl = parseProviderBaseUrl(input.baseUrl);
      if (!parsedBaseUrl.ok) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: parsedBaseUrl.message,
        });
      }
      let baseUrl = parsedBaseUrl.url;
      if (!localMode) {
        try {
          baseUrl = hostedPatBaseUrl(input.provider, baseUrl);
        } catch (cause) {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message:
              cause instanceof Error
                ? cause.message
                : "Provider PAT settings are invalid",
            cause,
          });
        }
      }
      // Counted only once the input is well formed: a typo in the URL should
      // not use up an attempt, while every host lookup and token check does.
      await enforceRateLimit(
        ctx.db,
        `provider-connect:${workspace.id}:${ctx.auth.userId}`,
        10,
        10 * 60_000,
        { describe: connectionAttemptLimitMessage },
      );
      if (baseUrl) {
        try {
          const lookupDeadline = AbortSignal.timeout(
            interactiveVerificationPolicy.timeoutMilliseconds,
          );
          await assertSafeRemoteUrl(
            baseUrl,
            localMode && env.ALLOW_PRIVATE_PROVIDER_HOSTS,
            signal ? AbortSignal.any([signal, lookupDeadline]) : lookupDeadline,
          );
        } catch (cause) {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: providerConnectionErrorMessage(input.provider, cause),
            cause,
          });
        }
      }
      const { fingerprint, matches } = connectionTokenFingerprints({
        workspaceId: workspace.id,
        provider: input.provider,
        baseUrl,
        typedBaseUrl: input.baseUrl,
        token: input.accessToken,
      });
      const conflicting = await ctx.db.query.providerConnections.findFirst({
        columns: { displayName: true },
        where: and(
          eq(providerConnections.workspaceId, workspace.id),
          eq(providerConnections.provider, input.provider),
          inArray(providerConnections.credentialFingerprint, matches),
          existingConnection
            ? ne(providerConnections.id, existingConnection.id)
            : undefined,
        ),
      });
      if (conflicting) {
        throw existingConnection
          ? new TRPCError({
              code: "BAD_REQUEST",
              message: DUPLICATE_CONNECTION_TOKEN_ERROR,
            })
          : duplicateConnectionError(conflicting.displayName);
      }
      const provider = createProvider(
        input.provider,
        input.accessToken,
        baseUrl,
        localMode ? "local_pat" : "pat",
      );
      let identity: Awaited<ReturnType<typeof provider.getConnectionIdentity>>;
      try {
        identity = await provider.getConnectionIdentity({
          ...interactiveVerificationPolicy,
          signal,
        });
      } catch (cause) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: providerConnectionErrorMessage(input.provider, cause),
          cause,
        });
      }
      /**
       * A person who cancelled the check must not find a connection saved
       * anyway, so the saves below check again before their transaction commits.
       */
      const throwIfCancelled = () => {
        if (signal?.aborted) {
          throw new TRPCError({
            code: "CLIENT_CLOSED_REQUEST",
            message: "The connection check was cancelled.",
          });
        }
      };
      throwIfCancelled();
      if (!localMode) {
        const connectionId = existingConnection?.id ?? randomUUID();
        return ctx.db.transaction(async (tx) => {
          const connectionValues = {
            externalAccountId: identity.externalAccountId,
            credentialKind: "pat",
            credentialStatus: "active",
            credentialFingerprint: fingerprint,
            displayName: input.displayName ?? identity.displayName,
            installationId: null,
            localCredentialId: null,
            baseUrl,
          } as const;
          const [connection] = existingConnection
            ? await tx
                .update(providerConnections)
                .set(connectionValues)
                .where(eq(providerConnections.id, existingConnection.id))
                .returning()
            : await tx
                .insert(providerConnections)
                .values({
                  id: connectionId,
                  workspaceId: workspace.id,
                  provider: input.provider,
                  ...connectionValues,
                })
                .onConflictDoNothing({
                  target: [
                    providerConnections.workspaceId,
                    providerConnections.provider,
                    providerConnections.credentialFingerprint,
                  ],
                })
                .returning();
          if (!connection) {
            if (existingConnection) {
              throw new Error("Could not persist PAT connection");
            }
            throw await concurrentDuplicateConnectionError(tx, {
              workspaceId: workspace.id,
              provider: input.provider,
              fingerprint,
            });
          }
          const encryptedToken = await sealProviderPat(
            {
              workspaceId: workspace.id,
              connectionId: connection.id,
              provider: input.provider,
            },
            input.accessToken,
          );
          await tx
            .insert(providerPatCredentials)
            .values({ connectionId: connection.id, encryptedToken })
            .onConflictDoUpdate({
              target: providerPatCredentials.connectionId,
              set: { encryptedToken },
            });
          await tx.insert(credentialAuditEvents).values({
            workspaceId: workspace.id,
            actorId: ctx.auth.userId,
            credentialId: connection.id,
            action: existingConnection ? "rotated" : "created",
            provider: input.provider,
            metadata: { credentialKind: "pat" },
          });
          if (
            existingConnection?.localCredentialId &&
            existingConnection.localCredentialId !==
              connection.localCredentialId
          ) {
            await tx
              .delete(localCredentials)
              .where(
                eq(localCredentials.id, existingConnection.localCredentialId),
              );
          }
          throwIfCancelled();
          return {
            id: connection.id,
            provider: connection.provider,
            displayName: connection.displayName,
            baseUrl: connection.baseUrl,
            credentialKind: connection.credentialKind,
            credentialStatus: connection.credentialStatus,
            createdAt: connection.createdAt,
          };
        });
      }
      const credentialId =
        existingConnection?.localCredentialId ?? randomUUID();
      const credentialKind = `${input.provider}_pat`;
      const initialEncryptedPayload = await sealVaultSecret(
        {
          workspaceId: workspace.id,
          recordId: credentialId,
          provider: input.provider,
        },
        JSON.stringify({ token: input.accessToken }),
      );
      return ctx.db.transaction(async (tx) => {
        if (existingConnection?.localCredentialId) {
          await releaseLocalCredentialFingerprint(tx, {
            workspaceId: workspace.id,
            kind: credentialKind,
            fingerprint,
            credentialId: existingConnection.localCredentialId,
          });
        }
        const credentialValues = {
          kind: credentialKind,
          label: input.displayName ?? identity.displayName,
          encryptedPayload: initialEncryptedPayload,
          fingerprint,
        };
        const [credential] = existingConnection?.localCredentialId
          ? await tx
              .update(localCredentials)
              .set(credentialValues)
              .where(
                eq(localCredentials.id, existingConnection.localCredentialId),
              )
              .returning()
          : await tx
              .insert(localCredentials)
              .values({
                id: credentialId,
                workspaceId: workspace.id,
                ...credentialValues,
              })
              .onConflictDoUpdate({
                target: [
                  localCredentials.workspaceId,
                  localCredentials.kind,
                  localCredentials.fingerprint,
                ],
                set: {
                  label: input.displayName ?? identity.displayName,
                },
              })
              .returning();
        if (!credential) throw new Error("Could not persist local credential");
        const encryptedPayload = await sealVaultSecret(
          {
            workspaceId: workspace.id,
            recordId: credential.id,
            provider: input.provider,
          },
          JSON.stringify({ token: input.accessToken }),
        );
        await tx
          .update(localCredentials)
          .set({ encryptedPayload })
          .where(eq(localCredentials.id, credential.id));
        const connectionValues = {
          externalAccountId: identity.externalAccountId,
          credentialKind: "local_pat",
          credentialStatus: "active",
          credentialFingerprint: fingerprint,
          displayName: input.displayName ?? identity.displayName,
          localCredentialId: credential.id,
          installationId: null,
          baseUrl,
        } as const;
        const returningConnection = {
          id: providerConnections.id,
          provider: providerConnections.provider,
          displayName: providerConnections.displayName,
          baseUrl: providerConnections.baseUrl,
          credentialKind: providerConnections.credentialKind,
          credentialStatus: providerConnections.credentialStatus,
          createdAt: providerConnections.createdAt,
        };
        const [connection] = existingConnection
          ? await tx
              .update(providerConnections)
              .set(connectionValues)
              .where(eq(providerConnections.id, existingConnection.id))
              .returning(returningConnection)
          : await tx
              .insert(providerConnections)
              .values({
                workspaceId: workspace.id,
                provider: input.provider,
                ...connectionValues,
              })
              .onConflictDoNothing({
                target: [
                  providerConnections.workspaceId,
                  providerConnections.provider,
                  providerConnections.credentialFingerprint,
                ],
              })
              .returning(returningConnection);
        if (!connection) {
          if (existingConnection) {
            throw new Error("Could not persist provider connection");
          }
          throw await concurrentDuplicateConnectionError(tx, {
            workspaceId: workspace.id,
            provider: input.provider,
            fingerprint,
          });
        }
        if (existingConnection) {
          await tx
            .delete(providerPatCredentials)
            .where(
              eq(providerPatCredentials.connectionId, existingConnection.id),
            );
          await tx
            .delete(oauthCredentials)
            .where(eq(oauthCredentials.connectionId, existingConnection.id));
        }
        await tx.insert(credentialAuditEvents).values({
          workspaceId: workspace.id,
          actorId: ctx.auth.userId,
          credentialId: credential.id,
          action: existingConnection ? "rotated" : "created",
          provider: input.provider,
          metadata: { credentialKind: "local_pat" },
        });
        throwIfCancelled();
        return connection;
      });
    }),

  disconnect: protectedProcedure
    .input(connectionIdSchema)
    .mutation(async ({ ctx, input }) => {
      const workspace = await requireCurrentWorkspaceAdministrator(
        ctx.db,
        ctx.auth.userId,
      );
      const connection = await ctx.db.query.providerConnections.findFirst({
        where: and(
          eq(providerConnections.id, input.connectionId),
          eq(providerConnections.workspaceId, workspace.id),
        ),
      });
      if (!connection) throw new TRPCError({ code: "NOT_FOUND" });
      let remoteCleanupFailures = 0;
      /** Records one provider-side cleanup failure without retaining credentials. */
      const recordRemoteCleanupFailure = (
        operation: string,
        cause: unknown,
        repositoryId?: string,
      ) => {
        remoteCleanupFailures += 1;
        console.error("Provider disconnect cleanup failed", {
          provider: connection.provider,
          connectionId: connection.id,
          operation,
          repositoryId,
          cause,
        });
      };
      if (!isLocalDeployment() && connection.provider !== "github") {
        const imported = await ctx.db.query.repositories.findMany({
          where: eq(repositories.connectionId, connection.id),
        });
        for (const repository of imported) {
          try {
            await removeProviderWebhook(ctx.db, { connection, repository });
          } catch (cause) {
            recordRemoteCleanupFailure(
              "remove_repository_webhook",
              cause,
              repository.id,
            );
          }
        }
      }
      if (!isLocalDeployment()) {
        if (
          connection.provider === "github" &&
          connection.credentialKind === "github_app" &&
          connection.installationId
        ) {
          try {
            await revokeGitHubInstallation(connection.installationId);
          } catch (cause) {
            recordRemoteCleanupFailure("revoke_github_installation", cause);
          }
        }
        try {
          await revokeProviderOAuth(ctx.db, connection);
        } catch (cause) {
          recordRemoteCleanupFailure("revoke_oauth_token", cause);
        }
        const userRevokeFailures = await revokeUserProviderCredentials(
          ctx.db,
          connection,
        );
        if (userRevokeFailures > 0) {
          recordRemoteCleanupFailure(
            "revoke_user_oauth_tokens",
            new Error(
              `${userRevokeFailures} personal token revocation(s) failed`,
            ),
          );
        }
      }
      const removed = await ctx.db.transaction(async (tx) => {
        // Locks the row so a token saved concurrently either commits first and
        // its credential is seen here, or waits and then finds no connection.
        const [locked] = await tx
          .select({ localCredentialId: providerConnections.localCredentialId })
          .from(providerConnections)
          .where(
            and(
              eq(providerConnections.id, input.connectionId),
              eq(providerConnections.workspaceId, workspace.id),
            ),
          )
          .for("update");
        if (!locked) return undefined;
        const { localCredentialId } = locked;
        await tx.insert(credentialAuditEvents).values({
          workspaceId: workspace.id,
          actorId: ctx.auth.userId,
          credentialId: connection.id,
          action: "disconnected",
          provider: connection.provider,
          metadata: {
            credentialKind: connection.credentialKind,
            remoteCleanupComplete: remoteCleanupFailures === 0,
            remoteCleanupFailures,
          },
        });
        // Serializes disconnects of connections sharing one local credential,
        // so the last of them sees no remaining reference and deletes it.
        if (localCredentialId) {
          await tx.execute(
            sql`select pg_advisory_xact_lock(hashtextextended(${`local-credential:${localCredentialId}`}, 0))`,
          );
        }
        const [deleted] = await tx
          .delete(providerConnections)
          .where(
            and(
              eq(providerConnections.id, input.connectionId),
              eq(providerConnections.workspaceId, workspace.id),
            ),
          )
          .returning({ id: providerConnections.id });
        if (deleted && localCredentialId) {
          await tx
            .delete(localCredentials)
            .where(
              and(
                eq(localCredentials.id, localCredentialId),
                notExists(
                  tx
                    .select({ id: providerConnections.id })
                    .from(providerConnections)
                    .where(
                      eq(
                        providerConnections.localCredentialId,
                        localCredentialId,
                      ),
                    ),
                ),
              ),
            );
        }
        return deleted;
      });
      if (!removed) throw new TRPCError({ code: "NOT_FOUND" });
      return {
        ...removed,
        remoteCleanupComplete: remoteCleanupFailures === 0,
      };
    }),

  githubInstallationSettings: protectedProcedure
    .input(connectionIdSchema)
    .query(async ({ ctx, input }) => {
      const workspace = await requireCurrentWorkspaceAdministrator(
        ctx.db,
        ctx.auth.userId,
      );
      const connection = await ctx.db.query.providerConnections.findFirst({
        where: and(
          eq(providerConnections.id, input.connectionId),
          eq(providerConnections.workspaceId, workspace.id),
        ),
      });
      if (!connection) throw new TRPCError({ code: "NOT_FOUND" });
      if (
        connection.provider !== "github" ||
        connection.credentialKind !== "github_app" ||
        !connection.installationId
      ) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "This connection does not use a GitHub App installation",
        });
      }
      try {
        return {
          url: await githubInstallationSettingsUrl(
            connection.installationId,
            await githubAppJwt({
              appId: env.GITHUB_APP_ID,
              privateKey: env.GITHUB_APP_PRIVATE_KEY,
            }),
          ),
        };
      } catch (cause) {
        throw new TRPCError({
          code: "BAD_GATEWAY",
          message: "Could not load GitHub access settings. Try again.",
          cause,
        });
      }
    }),

  listAvailableRepositories: protectedProcedure
    .input(importRepositorySchema.pick({ connectionId: true }))
    .query(async ({ ctx, input }) => {
      const workspace = await requireCurrentWorkspaceAdministrator(
        ctx.db,
        ctx.auth.userId,
      );
      const connection = await ctx.db.query.providerConnections.findFirst({
        where: and(
          eq(providerConnections.id, input.connectionId),
          eq(providerConnections.workspaceId, workspace.id),
        ),
      });
      if (!connection) throw new TRPCError({ code: "NOT_FOUND" });
      try {
        return await (
          await providerForConnection(ctx.db, connection, {
            refreshInstallation: true,
          })
        ).listRepositories();
      } catch (cause) {
        const rateLimited =
          cause instanceof ProviderError &&
          (cause.status === 403 || cause.status === 429) &&
          cause.message.toLowerCase().includes("rate limit");
        throw new TRPCError({
          code: rateLimited ? "TOO_MANY_REQUESTS" : "BAD_GATEWAY",
          message: providerConnectionErrorMessage(connection.provider, cause),
          cause,
        });
      }
    }),

  importRepository: protectedProcedure
    .input(importRepositorySchema)
    .mutation(async ({ ctx, input }) => {
      const workspace = await requireCurrentWorkspaceAdministrator(
        ctx.db,
        ctx.auth.userId,
      );
      const connection = await ctx.db.query.providerConnections.findFirst({
        where: and(
          eq(providerConnections.id, input.connectionId),
          eq(providerConnections.workspaceId, workspace.id),
        ),
      });
      if (!connection) throw new TRPCError({ code: "NOT_FOUND" });
      const remote = (
        await (
          await providerForConnection(ctx.db, connection)
        ).listRepositories()
      ).find((repository) => repository.externalId === input.externalId);
      if (!remote) throw new TRPCError({ code: "NOT_FOUND" });
      const [repository] = await ctx.db
        .insert(repositories)
        .values({
          workspaceId: workspace.id,
          connectionId: connection.id,
          sourceRetentionDays: env.SOURCE_RETENTION_DAYS,
          sourceRetentionSnapshots: env.SOURCE_RETENTION_SNAPSHOTS,
          ...remote,
        })
        .onConflictDoUpdate({
          target: [
            repositories.workspaceId,
            repositories.connectionId,
            repositories.externalId,
          ],
          set: {
            owner: remote.owner,
            name: remote.name,
            defaultBranch: remote.defaultBranch,
            webUrl: remote.webUrl,
            isPrivate: remote.isPrivate,
            connectionId: connection.id,
          },
        })
        .returning();
      let importedRepository = repository;
      if (
        repository &&
        !isLocalDeployment() &&
        connection.provider !== "github"
      ) {
        try {
          await ensureProviderWebhook(ctx.db, { connection, repository });
          const [updated] = await ctx.db
            .update(repositories)
            .set({ intakeLastError: null })
            .where(
              and(
                eq(repositories.id, repository.id),
                eq(
                  repositories.intakeLastError,
                  PROVIDER_WEBHOOK_REGISTRATION_ERROR,
                ),
              ),
            )
            .returning();
          importedRepository = updated ?? repository;
        } catch (cause) {
          console.error("Provider webhook registration failed", {
            provider: connection.provider,
            repositoryId: repository.id,
            cause,
          });
          const [updated] = await ctx.db
            .update(repositories)
            .set({
              intakeLastError: PROVIDER_WEBHOOK_REGISTRATION_ERROR,
            })
            .where(eq(repositories.id, repository.id))
            .returning();
          importedRepository = updated ?? repository;
        }
      }
      return importedRepository;
    }),

  listImportedRepositories: protectedProcedure.query(async ({ ctx }) => {
    const workspace = await ensureCurrentWorkspace(ctx.db, ctx.auth.userId);
    const rows = await ctx.db
      .select({
        id: repositories.id,
        externalId: repositories.externalId,
        owner: repositories.owner,
        name: repositories.name,
        provider: providerConnections.provider,
        connectionName: providerConnections.displayName,
        credentialKind: providerConnections.credentialKind,
        connectionId: repositories.connectionId,
        webUrl: repositories.webUrl,
        reviewIntakeMode: repositories.reviewIntakeMode,
        intakeLastAttemptAt: repositories.intakeLastAttemptAt,
        intakeLastReconciledAt: repositories.intakeLastReconciledAt,
        intakeLastError: repositories.intakeLastError,
        automaticReviews: sql<boolean>`${repositories.automaticReviewUserId} is not null`,
        automaticReviewLastError: repositories.automaticReviewLastError,
        sourceRetentionDays: repositories.sourceRetentionDays,
        sourceRetentionSnapshots: repositories.sourceRetentionSnapshots,
      })
      .from(repositories)
      .innerJoin(
        providerConnections,
        eq(repositories.connectionId, providerConnections.id),
      )
      .where(eq(repositories.workspaceId, workspace.id))
      .orderBy(
        asc(repositories.owner),
        asc(repositories.name),
        asc(repositories.id),
      );
    return rows;
  }),

  listOpenPullRequests: protectedProcedure
    .input(repositoryIdSchema)
    .query(async ({ ctx, input }) => {
      const workspace = await ensureCurrentWorkspace(ctx.db, ctx.auth.userId);
      const repository = await ctx.db.query.repositories.findFirst({
        where: and(
          eq(repositories.id, input.repositoryId),
          eq(repositories.workspaceId, workspace.id),
        ),
      });
      if (!repository) throw new TRPCError({ code: "NOT_FOUND" });
      if (!repository.connectionId) return [];
      const connection = await ctx.db.query.providerConnections.findFirst({
        where: eq(providerConnections.id, repository.connectionId),
      });
      if (!connection) throw new TRPCError({ code: "NOT_FOUND" });
      try {
        return await (
          await providerForConnection(ctx.db, connection)
        ).listOpenPullRequests(repository.externalId);
      } catch (cause) {
        const rateLimited =
          cause instanceof ProviderError &&
          (cause.status === 403 || cause.status === 429) &&
          cause.message.toLowerCase().includes("rate limit");
        throw new TRPCError({
          code: rateLimited ? "TOO_MANY_REQUESTS" : "BAD_GATEWAY",
          message: providerConnectionErrorMessage(connection.provider, cause, {
            repository,
          }),
          cause,
        });
      }
    }),

  listUnimportedPullRequests: protectedProcedure.query(async ({ ctx }) => {
    const workspace = await ensureCurrentWorkspace(ctx.db, ctx.auth.userId);
    return cachedInboxDiscovery(
      ctx.db,
      workspace.id,
      ctx.auth.userId,
      async () => {
        await enforceRateLimit(
          ctx.db,
          `unimported-pull-requests:${workspace.id}`,
          20,
          5 * 60_000,
        );
        const inboxRepositories = await ctx.db
          .select({
            id: repositories.id,
            externalId: repositories.externalId,
            owner: repositories.owner,
            name: repositories.name,
            connectionId: repositories.connectionId,
            provider: providerConnections.provider,
          })
          .from(repositories)
          .innerJoin(
            providerConnections,
            eq(repositories.connectionId, providerConnections.id),
          )
          .where(eq(repositories.workspaceId, workspace.id));
        if (inboxRepositories.length === 0) {
          return {
            pullRequests: [],
            errors: [],
            repositoryCount: 0,
            mergeConflictKeys: [] as string[],
          };
        }
        const imported = await ctx.db
          .select({
            repositoryId: pullRequests.repositoryId,
            number: pullRequests.number,
          })
          .from(pullRequests)
          .innerJoin(
            reviewQueueItems,
            and(
              eq(reviewQueueItems.pullRequestId, pullRequests.id),
              eq(reviewQueueItems.userId, ctx.auth.userId),
            ),
          )
          .where(
            inArray(
              pullRequests.repositoryId,
              inboxRepositories.map((repository) => repository.id),
            ),
          );
        const importedByRepository = new Map<string, Set<number>>();
        for (const row of imported) {
          const numbers =
            importedByRepository.get(row.repositoryId) ?? new Set();
          numbers.add(row.number);
          importedByRepository.set(row.repositoryId, numbers);
        }
        const connectionIds = [
          ...new Set(
            inboxRepositories
              .map((repository) => repository.connectionId)
              .filter((connectionId): connectionId is string =>
                Boolean(connectionId),
              ),
          ),
        ];
        const connections = await ctx.db.query.providerConnections.findMany({
          where: inArray(providerConnections.id, connectionIds),
        });
        const connectionById = new Map(
          connections.map((connection) => [connection.id, connection]),
        );
        const personalCredentials =
          connectionIds.length === 0
            ? []
            : await ctx.db
                .select({
                  connectionId: userProviderCredentials.connectionId,
                  displayLogin: userProviderCredentials.displayLogin,
                  externalAccountId: userProviderCredentials.externalAccountId,
                })
                .from(userProviderCredentials)
                .where(
                  and(
                    eq(userProviderCredentials.userId, ctx.auth.userId),
                    inArray(
                      userProviderCredentials.connectionId,
                      connectionIds,
                    ),
                  ),
                );
        const credentialByConnection = new Map(
          personalCredentials.map((credential) => [
            credential.connectionId,
            credential,
          ]),
        );
        const grouped = new Map<string, typeof inboxRepositories>();
        for (const repository of inboxRepositories) {
          if (!repository.connectionId) continue;
          const group = grouped.get(repository.connectionId) ?? [];
          group.push(repository);
          grouped.set(repository.connectionId, group);
        }
        const collected: Array<{
          additions: number;
          assignedToViewer: boolean;
          authorAvatarUrl: string | null;
          authorLogin: string;
          authoredByViewer: boolean;
          deletions: number;
          externalId: string;
          labels: PullRequestLabel[];
          hasMergeConflicts: boolean | null;
          number: number;
          provider: (typeof inboxRepositories)[number]["provider"];
          repositoryId: string;
          repositoryName: string;
          repositoryOwner: string;
          sourceBranch: string;
          state: "open" | "merged" | "closed" | "draft";
          targetBranch: string;
          title: string;
          webUrl: string;
        }> = [];
        const mergeConflictKeys: string[] = [];
        const errors: Array<{
          message: string;
          repositoryId: string;
          repositoryName: string;
          repositoryOwner: string;
        }> = [];
        await Promise.all(
          [...grouped.entries()].map(
            async ([connectionId, repositoriesForConnection]) => {
              const connection = connectionById.get(connectionId);
              if (!connection) return;
              try {
                const provider = await providerForConnection(
                  ctx.db,
                  connection,
                );
                await Promise.all(
                  repositoriesForConnection.map(async (repository) => {
                    try {
                      const allOpen = await provider.listOpenPullRequests(
                        repository.externalId,
                        { includeMergeConflictStatus: true },
                      );
                      for (const pullRequest of allOpen) {
                        if (pullRequest.hasMergeConflicts !== true) continue;
                        mergeConflictKeys.push(
                          `${priorityInboxRepositoryKey({
                            provider: repository.provider,
                            repositoryOwner: repository.owner,
                            repositoryName: repository.name,
                          })}:${pullRequest.number}`,
                        );
                      }
                      const open = excludeImportedPullRequests(
                        allOpen,
                        importedByRepository.get(repository.id) ?? new Set(),
                      );
                      for (const pullRequest of open) {
                        const credential = credentialByConnection.get(
                          connection.id,
                        );
                        const involvement = viewerOwnsPullRequest({
                          accountIds: [
                            connection.externalAccountId,
                            credential?.externalAccountId,
                          ],
                          assigneeExternalIds: pullRequest.assigneeExternalIds,
                          authorExternalId: pullRequest.authorExternalId,
                          authorLogin: pullRequest.authorLogin,
                          logins: [
                            connection.displayName,
                            credential?.displayLogin,
                          ],
                          reviewerExternalIds: pullRequest.reviewerExternalIds,
                        });
                        collected.push({
                          additions: pullRequest.additions,
                          assignedToViewer: involvement.assignedToViewer,
                          authorAvatarUrl: pullRequest.authorAvatarUrl ?? null,
                          authorLogin: pullRequest.authorLogin,
                          authoredByViewer: involvement.authoredByViewer,
                          deletions: pullRequest.deletions,
                          externalId: pullRequest.externalId,
                          labels: pullRequest.labels,
                          hasMergeConflicts:
                            pullRequest.hasMergeConflicts ?? null,
                          number: pullRequest.number,
                          provider: repository.provider,
                          repositoryId: repository.id,
                          repositoryName: repository.name,
                          repositoryOwner: repository.owner,
                          sourceBranch: pullRequest.sourceBranch,
                          state:
                            pullRequest.state === "draft" ? "draft" : "open",
                          targetBranch: pullRequest.targetBranch,
                          title: pullRequest.title,
                          webUrl: pullRequest.webUrl,
                        });
                      }
                    } catch (cause) {
                      errors.push({
                        message: providerConnectionErrorMessage(
                          connection.provider,
                          cause,
                          { repository },
                        ),
                        repositoryId: repository.id,
                        repositoryName: repository.name,
                        repositoryOwner: repository.owner,
                      });
                    }
                  }),
                );
              } catch (cause) {
                for (const repository of repositoriesForConnection) {
                  errors.push({
                    message: providerConnectionErrorMessage(
                      connection.provider,
                      cause,
                    ),
                    repositoryId: repository.id,
                    repositoryName: repository.name,
                    repositoryOwner: repository.owner,
                  });
                }
              }
            },
          ),
        );
        return {
          pullRequests: sortUnimportedPullRequests(collected),
          errors,
          repositoryCount: inboxRepositories.length,
          mergeConflictKeys,
        };
      },
    );
  }),

  previewRepositoryIntake: protectedProcedure
    .input(repositoryIntakeSchema)
    .query(async ({ ctx, input }) => {
      const workspace = await ensureCurrentWorkspace(ctx.db, ctx.auth.userId);
      const repository = await ctx.db.query.repositories.findFirst({
        where: and(
          eq(repositories.id, input.repositoryId),
          eq(repositories.workspaceId, workspace.id),
        ),
      });
      if (!repository) throw new TRPCError({ code: "NOT_FOUND" });
      if (input.mode === "manual") {
        return {
          matched: 0,
          alreadyPrepared: 0,
          keptRemoved: 0,
          newReviews: 0,
          pullRequests: [],
        };
      }
      const connection = await ctx.db.query.providerConnections.findFirst({
        where: eq(providerConnections.id, repository.connectionId),
      });
      if (!connection) throw new TRPCError({ code: "NOT_FOUND" });
      if (connection.credentialStatus !== "active") {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message:
            "Reconnect this provider before enabling automatic pull-request intake.",
        });
      }
      if (input.mode === "assigned" && !supportsAssignedIntake(connection)) {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message:
            "GitHub App installations cannot identify one human reviewer.",
        });
      }
      await enforceRateLimit(
        ctx.db,
        `repository-intake-preview:${workspace.id}:${input.repositoryId}`,
        12,
        5 * 60_000,
      );
      try {
        const candidates = await (
          await providerForConnection(ctx.db, connection)
        ).listOpenPullRequests(
          repository.externalId,
          input.mode === "assigned"
            ? { reviewerExternalAccountId: connection.externalAccountId }
            : undefined,
        );
        if (candidates.length === 0) {
          return {
            matched: 0,
            alreadyPrepared: 0,
            keptRemoved: 0,
            newReviews: 0,
            pullRequests: [],
          };
        }
        const existing = await ctx.db
          .select({
            number: pullRequests.number,
            queueState: reviewQueueItems.state,
            removedHeadSha: reviewQueueItems.removedHeadSha,
          })
          .from(pullRequests)
          .innerJoin(
            reviewQueueItems,
            and(
              eq(reviewQueueItems.pullRequestId, pullRequests.id),
              eq(reviewQueueItems.userId, ctx.auth.userId),
            ),
          )
          .where(
            and(
              eq(pullRequests.repositoryId, repository.id),
              inArray(
                pullRequests.number,
                candidates.map((candidate) => candidate.number),
              ),
            ),
          );
        const existingByNumber = new Map(
          existing.map((pullRequest) => [pullRequest.number, pullRequest]),
        );
        let alreadyPrepared = 0;
        let keptRemoved = 0;
        const named: Array<{
          number: number;
          title: string;
          outcome: "new" | "prepared" | "removed";
        }> = [];
        for (const candidate of candidates) {
          const queueItem = existingByNumber.get(candidate.number);
          let outcome: "new" | "prepared" | "removed" = "new";
          if (queueItem?.queueState === "active") {
            alreadyPrepared += 1;
            outcome = "prepared";
          } else if (
            queueItem?.queueState === "removed" &&
            !shouldActivateQueueItem({
              existingState: queueItem.queueState,
              removedHeadSha: queueItem.removedHeadSha,
              incomingHeadSha: candidate.headSha,
              explicit: false,
            })
          ) {
            keptRemoved += 1;
            outcome = "removed";
          }
          if (named.length < INTAKE_PREVIEW_LIMIT) {
            named.push({
              number: candidate.number,
              title: candidate.title,
              outcome,
            });
          }
        }
        return {
          matched: candidates.length,
          alreadyPrepared,
          keptRemoved,
          newReviews: candidates.length - alreadyPrepared - keptRemoved,
          pullRequests: named,
        };
      } catch (cause) {
        throw new TRPCError({
          code: "BAD_GATEWAY",
          message: providerConnectionErrorMessage(connection.provider, cause),
          cause,
        });
      }
    }),

  updateRepositoryIntake: protectedProcedure
    .input(repositoryIntakeSchema)
    .mutation(async ({ ctx, input }) => {
      const workspace = await requireCurrentWorkspaceAdministrator(
        ctx.db,
        ctx.auth.userId,
      );
      const repository = await ctx.db.query.repositories.findFirst({
        where: and(
          eq(repositories.id, input.repositoryId),
          eq(repositories.workspaceId, workspace.id),
        ),
      });
      if (!repository) throw new TRPCError({ code: "NOT_FOUND" });
      const connection = await ctx.db.query.providerConnections.findFirst({
        where: eq(providerConnections.id, repository.connectionId),
      });
      if (!connection) throw new TRPCError({ code: "NOT_FOUND" });
      if (input.mode !== "manual" && connection.credentialStatus !== "active") {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message:
            "Reconnect this provider before enabling automatic pull-request intake.",
        });
      }
      if (input.mode === "assigned" && !supportsAssignedIntake(connection)) {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message:
            "GitHub App installations cannot identify one human reviewer. Choose manual or every open pull request.",
        });
      }
      const [updated] = await ctx.db
        .update(repositories)
        .set({
          reviewIntakeMode: input.mode,
          intakeOwnerId: input.mode === "manual" ? null : ctx.auth.userId,
          intakeLastAttemptAt: null,
          intakeLastError: null,
        })
        .where(
          and(
            eq(repositories.id, input.repositoryId),
            eq(repositories.workspaceId, workspace.id),
          ),
        )
        .returning({
          id: repositories.id,
          reviewIntakeMode: repositories.reviewIntakeMode,
        });
      if (!updated) throw new TRPCError({ code: "NOT_FOUND" });
      return updated;
    }),

  updateRepositoryAutomaticReviews: protectedProcedure
    .input(repositoryAutomaticReviewsSchema)
    .mutation(async ({ ctx, input }) => {
      const workspace = await requireCurrentWorkspaceAdministrator(
        ctx.db,
        ctx.auth.userId,
      );
      if (
        input.enabled &&
        !deepReviewAvailable(
          managedAiPlanTier((feature) => ctx.auth.has({ feature })) !== "free",
        )
      ) {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: DEEP_REVIEW_UNENTITLED_MESSAGE,
        });
      }
      const [updated] = await ctx.db
        .update(repositories)
        .set({
          automaticReviewUserId: input.enabled ? ctx.auth.userId : null,
          automaticReviewEnabledAt: input.enabled ? new Date() : null,
          automaticReviewLastError: null,
        })
        .where(
          and(
            eq(repositories.id, input.repositoryId),
            eq(repositories.workspaceId, workspace.id),
          ),
        )
        .returning({ id: repositories.id });
      if (!updated) throw new TRPCError({ code: "NOT_FOUND" });
      return { id: updated.id, automaticReviews: input.enabled };
    }),

  reconcileRepositoryIntake: protectedProcedure
    .input(repositoryIdSchema)
    .mutation(async ({ ctx, input }) => {
      const workspace = await ensureCurrentWorkspace(ctx.db, ctx.auth.userId);
      await enforceRateLimit(
        ctx.db,
        `repository-intake:${workspace.id}:${input.repositoryId}`,
        6,
        5 * 60_000,
      );
      try {
        return await reconcileRepositoryIntake(ctx.db, {
          workspaceId: workspace.id,
          repositoryId: input.repositoryId,
          force: true,
          checkNow: true,
        });
      } catch (cause) {
        const repository = await ctx.db.query.repositories.findFirst({
          where: and(
            eq(repositories.id, input.repositoryId),
            eq(repositories.workspaceId, workspace.id),
          ),
        });
        if (!repository) throw new TRPCError({ code: "NOT_FOUND" });
        const connection = await ctx.db.query.providerConnections.findFirst({
          where: eq(providerConnections.id, repository.connectionId),
        });
        throw new TRPCError({
          code: "BAD_GATEWAY",
          message: connection
            ? providerConnectionErrorMessage(connection.provider, cause)
            : "The provider connection is no longer available.",
          cause,
        });
      }
    }),

  reconcileWorkspaceIntake: protectedProcedure.mutation(async ({ ctx }) => {
    const workspace = await ensureCurrentWorkspace(ctx.db, ctx.auth.userId);
    const recovered = await recoverAbandonedPullRequestSyncs(ctx.db, {
      workspaceId: workspace.id,
    });
    const result = await reconcileWorkspaceIntake(
      ctx.db,
      workspace.id,
      isLocalDeployment() ? { intakeOwnerId: ctx.auth.userId } : undefined,
    );
    return { ...result, stateChanges: result.stateChanges + recovered };
  }),

  exportRepositoryData: protectedProcedure
    .input(repositoryIdSchema)
    .query(async ({ ctx, input }) => {
      const workspace = await requireCurrentWorkspaceAdministrator(
        ctx.db,
        ctx.auth.userId,
      );
      const repository = await ctx.db.query.repositories.findFirst({
        where: and(
          eq(repositories.id, input.repositoryId),
          eq(repositories.workspaceId, workspace.id),
        ),
      });
      if (!repository) throw new TRPCError({ code: "NOT_FOUND" });
      const exported = await exportRepositoryReviewData(ctx.db, repository.id);
      if (!exported) throw new TRPCError({ code: "NOT_FOUND" });
      return exported;
    }),

  deleteRepositoryData: protectedProcedure
    .input(repositoryIdSchema)
    .mutation(async ({ ctx, input }) => {
      const workspace = await requireCurrentWorkspaceAdministrator(
        ctx.db,
        ctx.auth.userId,
      );
      const repository = await ctx.db.query.repositories.findFirst({
        where: and(
          eq(repositories.id, input.repositoryId),
          eq(repositories.workspaceId, workspace.id),
        ),
      });
      if (!repository) throw new TRPCError({ code: "NOT_FOUND" });
      if (repository.connectionId && !isLocalDeployment()) {
        const connection = await ctx.db.query.providerConnections.findFirst({
          where: eq(providerConnections.id, repository.connectionId),
        });
        if (connection && connection.provider !== "github") {
          try {
            await removeProviderWebhook(ctx.db, { connection, repository });
          } catch (cause) {
            console.error("Provider webhook cleanup failed during deletion", {
              provider: connection.provider,
              repositoryId: repository.id,
              cause,
            });
          }
        }
      }
      const [deleted] = await ctx.db
        .delete(repositories)
        .where(
          and(
            eq(repositories.id, input.repositoryId),
            eq(repositories.workspaceId, workspace.id),
          ),
        )
        .returning({ id: repositories.id });
      if (!deleted) throw new TRPCError({ code: "NOT_FOUND" });
      return { deleted: true as const };
    }),

  updateRepositoryRetention: protectedProcedure
    .input(repositoryRetentionSchema)
    .mutation(async ({ ctx, input }) => {
      const workspace = await requireCurrentWorkspaceAdministrator(
        ctx.db,
        ctx.auth.userId,
      );
      if (
        input.days > env.SOURCE_RETENTION_DAYS ||
        input.snapshots > env.SOURCE_RETENTION_SNAPSHOTS
      ) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: `This deployment keeps source snapshots for at most ${env.SOURCE_RETENTION_DAYS} days and ${env.SOURCE_RETENTION_SNAPSHOTS} snapshots per pull request.`,
        });
      }
      const [updated] = await ctx.db
        .update(repositories)
        .set({
          sourceRetentionDays: input.days,
          sourceRetentionSnapshots: input.snapshots,
        })
        .where(
          and(
            eq(repositories.id, input.repositoryId),
            eq(repositories.workspaceId, workspace.id),
          ),
        )
        .returning({ id: repositories.id });
      if (!updated) throw new TRPCError({ code: "NOT_FOUND" });
      return {
        updated: true as const,
        prunedSnapshots: (
          await pruneReviewSnapshotsAndDrain(ctx.db, input.repositoryId)
        ).deleted,
      };
    }),
});
