import { randomUUID } from "node:crypto";
import { eq, inArray } from "drizzle-orm";
import { afterAll, describe, expect, it, vi } from "vitest";
import {
  localCredentials,
  providerConnections,
  rateLimits,
  users,
} from "@/drizzle/schema";
import { createCaller } from "~/server/api/root";
import { db } from "~/server/db";
import { ensurePersonalWorkspace } from "~/server/workspaces/service";

const verifiedTokens = vi.hoisted(() => new Set<string>());

vi.mock("~/server/providers", () => ({
  createProvider: (_provider: string, token: string) => ({
    getConnectionIdentity: async () => {
      if (!verifiedTokens.has(token)) {
        throw Object.assign(new Error("401 Unauthorized"), { status: 401 });
      }
      return {
        externalAccountId: `account-${token}`,
        displayName: `Account ${token}`,
      };
    },
  }),
}));

const reviewerIds: string[] = [];

/** Creates an isolated local reviewer so each test owns one workspace. */
async function localReviewer() {
  const userId = `provider-connect-${randomUUID()}`;
  reviewerIds.push(userId);
  const workspace = await ensurePersonalWorkspace(db, userId);
  return {
    workspaceId: workspace.id,
    userId,
    caller: createCaller({
      auth: { userId, has: () => false },
      db,
      headers: new Headers(),
    }),
  };
}

/** Registers a token the mocked provider accepts and returns it. */
function verifiedToken(name: string) {
  const token = `${name}-${randomUUID()}`;
  verifiedTokens.add(token);
  return token;
}

afterAll(async () => {
  await db.delete(users).where(inArray(users.id, reviewerIds));
});

describe("provider connections", () => {
  it("deletes the encrypted local credential when a connection is disconnected", async () => {
    const { caller, workspaceId } = await localReviewer();
    const connection = await caller.provider.connect({
      provider: "github",
      accessToken: verifiedToken("disconnect"),
      displayName: "Disconnect me",
    });
    await expect(
      db.query.localCredentials.findMany({
        where: eq(localCredentials.workspaceId, workspaceId),
      }),
    ).resolves.toHaveLength(1);

    await caller.provider.disconnect({ connectionId: connection.id });

    await expect(
      db.query.localCredentials.findMany({
        where: eq(localCredentials.workspaceId, workspaceId),
      }),
    ).resolves.toHaveLength(0);
  });

  it("keeps a credential another connection still points at", async () => {
    const { caller, workspaceId } = await localReviewer();
    const first = await caller.provider.connect({
      provider: "github",
      accessToken: verifiedToken("shared"),
      displayName: "First",
    });
    const stored = await db.query.providerConnections.findFirst({
      where: eq(providerConnections.id, first.id),
    });
    if (!stored?.localCredentialId) throw new Error("No credential stored");
    const [sibling] = await db
      .insert(providerConnections)
      .values({
        workspaceId,
        provider: "github",
        externalAccountId: "sibling",
        credentialKind: "local_pat",
        displayName: "Sibling",
        localCredentialId: stored.localCredentialId,
      })
      .returning({ id: providerConnections.id });

    await caller.provider.disconnect({ connectionId: first.id });

    await expect(
      db.query.localCredentials.findFirst({
        where: eq(localCredentials.id, stored.localCredentialId),
      }),
    ).resolves.toBeDefined();
    await expect(
      db.query.providerConnections.findFirst({
        where: eq(providerConnections.id, sibling?.id ?? ""),
      }),
    ).resolves.toMatchObject({ localCredentialId: stored.localCredentialId });
  });

  it("deletes a shared credential when its connections disconnect together", async () => {
    const { caller, workspaceId } = await localReviewer();
    const first = await caller.provider.connect({
      provider: "github",
      accessToken: verifiedToken("concurrent"),
      displayName: "First",
    });
    const stored = await db.query.providerConnections.findFirst({
      where: eq(providerConnections.id, first.id),
    });
    if (!stored?.localCredentialId) throw new Error("No credential stored");
    const [sibling] = await db
      .insert(providerConnections)
      .values({
        workspaceId,
        provider: "github",
        externalAccountId: "concurrent-sibling",
        credentialKind: "local_pat",
        displayName: "Sibling",
        localCredentialId: stored.localCredentialId,
      })
      .returning({ id: providerConnections.id });
    if (!sibling) throw new Error("No sibling connection stored");

    await Promise.all([
      caller.provider.disconnect({ connectionId: first.id }),
      caller.provider.disconnect({ connectionId: sibling.id }),
    ]);

    await expect(
      db.query.localCredentials.findFirst({
        where: eq(localCredentials.id, stored.localCredentialId),
      }),
    ).resolves.toBeUndefined();
  });

  it("refuses a token that is already connected instead of renaming that connection", async () => {
    const { caller, workspaceId } = await localReviewer();
    const token = verifiedToken("duplicate");
    await caller.provider.connect({
      provider: "github",
      accessToken: token,
      displayName: "Original",
    });

    await expect(
      caller.provider.connect({
        provider: "github",
        accessToken: token,
        displayName: "Renamed",
      }),
    ).rejects.toMatchObject({
      code: "BAD_REQUEST",
      message: expect.stringContaining("already connected as “Original”"),
    });
    await expect(
      db.query.providerConnections.findMany({
        where: eq(providerConnections.workspaceId, workspaceId),
      }),
    ).resolves.toEqual([expect.objectContaining({ displayName: "Original" })]);
  });

  it("treats spellings of the same provider URL as one endpoint", async () => {
    const { caller } = await localReviewer();
    const token = verifiedToken("normalized");
    const connection = await caller.provider.connect({
      provider: "gitlab",
      accessToken: token,
      baseUrl: "https://GitLab.com:443/api/v4/",
      displayName: "Normalized",
    });
    expect(connection.baseUrl).toBe("https://gitlab.com/api/v4");

    await expect(
      caller.provider.connect({
        provider: "gitlab",
        accessToken: token,
        baseUrl: "  https://gitlab.com/api/v4  ",
        displayName: "Again",
      }),
    ).rejects.toMatchObject({
      message: expect.stringContaining("already connected as “Normalized”"),
    });
  });

  it.each([
    ["ftp://gitlab.example.com/api/v4", "must start with https://"],
    ["https://gitlab.example.com/api/v4?x=1", "query string"],
    ["gitlab.example.com", "full URL"],
  ])("explains why the provider URL %s is refused", async (baseUrl, reason) => {
    const { caller } = await localReviewer();
    await expect(
      caller.provider.connect({
        provider: "gitlab",
        accessToken: verifiedToken("url"),
        baseUrl,
      }),
    ).rejects.toMatchObject({
      code: "BAD_REQUEST",
      message: expect.stringContaining(reason),
    });
  });

  it("names a provider host that does not resolve", async () => {
    const { caller } = await localReviewer();
    await expect(
      caller.provider.connect({
        provider: "github",
        accessToken: verifiedToken("dns"),
        baseUrl: "https://reviewduck-missing-host.invalid/api/v3",
      }),
    ).rejects.toMatchObject({
      code: "BAD_REQUEST",
      message:
        "reviewduck-missing-host.invalid could not be found. Check the host name in the GitHub URL.",
    });
  });

  it("does not count malformed URLs against the attempt limit and says when to retry", async () => {
    const { caller, workspaceId, userId } = await localReviewer();
    for (let attempt = 0; attempt < 12; attempt++) {
      await expect(
        caller.provider.connect({
          provider: "github",
          accessToken: "unverified",
          baseUrl: "ftp://github.example.com",
        }),
      ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    }
    for (let attempt = 0; attempt < 10; attempt++) {
      await expect(
        caller.provider.connect({
          provider: "github",
          accessToken: "unverified",
        }),
      ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    }
    await expect(
      caller.provider.connect({
        provider: "github",
        accessToken: "unverified",
      }),
    ).rejects.toMatchObject({
      code: "TOO_MANY_REQUESTS",
      message: "Too many connection attempts. Try again in 10 minutes.",
    });
    await db
      .delete(rateLimits)
      .where(eq(rateLimits.key, `provider-connect:${workspaceId}:${userId}`));
  });

  it("lists connections in the order they were added", async () => {
    const { caller } = await localReviewer();
    const names = ["Zulu", "Alpha", "Mike"];
    for (const displayName of names) {
      await caller.provider.connect({
        provider: "github",
        accessToken: verifiedToken(displayName),
        displayName,
      });
    }
    const connections = await caller.provider.listConnections();
    expect(connections.map(({ displayName }) => displayName)).toEqual(names);
  });
});
