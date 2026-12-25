import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  providerConnections,
  pullRequests,
  repositories,
  reviewQueueItems,
  userProviderCredentials,
  users,
  workspaceInvitations,
  workspaceMembers,
  workspaces,
} from "@/drizzle/schema";
import { createCallerFactory } from "~/server/api/trpc";
import { db } from "~/server/db";
import { openQueuedPullRequests } from "~/server/review/dashboard";
import { queueForTeam } from "~/server/review/shared-queue";
import { teamRouter } from "../api/routers/team";

vi.mock("~/server/deployment", () => ({
  assertDeployment: vi.fn(),
  isLocalDeployment: () => false,
}));

const created: string[] = [];
let ownerId: string;
let teammateId: string;
let workspaceId: string;
let connectionId: string;

/** Calls the team procedures as one person. */
function as(userId: string) {
  return createCallerFactory(teamRouter)({
    db,
    auth: { userId, has: () => true },
    headers: new Headers(),
  });
}

/** Creates a person with a workspace of their own and returns both ids. */
async function createPerson(name: string) {
  const userId = `integration-${randomUUID()}`;
  created.push(userId);
  await db.insert(users).values({ id: userId, displayName: name });
  const id = randomUUID();
  await db.insert(workspaces).values({
    id,
    ownerId: userId,
    name: `${name}'s workspace`,
    slug: `integration-${id}`,
  });
  await db
    .insert(workspaceMembers)
    .values({ workspaceId: id, userId, role: "owner" });
  return { userId, workspaceId: id };
}

/** Adds an open pull request to a repository with this intake. */
async function createPullRequest(
  intake: "all" | "assigned" | "manual",
  overrides: Partial<typeof pullRequests.$inferInsert> = {},
) {
  const repositoryId = randomUUID();
  const id = randomUUID();
  await db.insert(repositories).values({
    id: repositoryId,
    workspaceId,
    connectionId,
    externalId: repositoryId,
    owner: "acme",
    name: intake,
    defaultBranch: "main",
    webUrl: "https://example.test/acme",
    reviewIntakeMode: intake,
    intakeOwnerId: intake === "manual" ? null : ownerId,
  });
  await db.insert(pullRequests).values({
    id,
    repositoryId,
    externalId: id,
    number: 7,
    title: `From ${intake}`,
    authorLogin: "mira",
    authorExternalId: "account-mira",
    sourceBranch: "feature",
    targetBranch: "main",
    headSha: "a".repeat(40),
    baseSha: "b".repeat(40),
    webUrl: "https://example.test/acme/pull/7",
    ...overrides,
  });
  return id;
}

/** Lists the titles in one person's inbox. */
async function inboxOf(userId: string) {
  return (await openQueuedPullRequests(db, userId))
    .map(({ title }) => title)
    .sort();
}

/** Connects a person's own provider account to the shared connection. */
async function connectAccount(userId: string, externalAccountId: string) {
  await db.insert(userProviderCredentials).values({
    userId,
    connectionId,
    provider: "gitlab",
    credentialKind: "personal_access_token",
    encryptedAccessToken: "sealed",
    displayLogin: externalAccountId,
    externalAccountId,
  });
}

/** Invites the teammate and has them join. */
async function joinTeam(role: "admin" | "member" = "member") {
  const { token } = await as(ownerId).invite({ role });
  await as(teammateId).accept({ token });
}

beforeEach(async () => {
  ({ userId: ownerId, workspaceId } = await createPerson("Olga"));
  ({ userId: teammateId } = await createPerson("Tariq"));
  connectionId = randomUUID();
  await db.insert(providerConnections).values({
    id: connectionId,
    workspaceId,
    provider: "gitlab",
    externalAccountId: "account-olga",
    displayName: "olga",
  });
});

afterAll(async () => {
  for (const id of created) await db.delete(users).where(eq(users.id, id));
});

describe("invitations", () => {
  it("lets one person join and work in the workspace", async () => {
    const { token } = await as(ownerId).invite({ role: "member" });
    await expect(as(teammateId).invitation({ token })).resolves.toMatchObject({
      alreadyMember: false,
      invitedBy: "Olga",
      members: 1,
      role: "member",
      workspaceName: "Olga's workspace",
    });

    await as(teammateId).accept({ token });
    await expect(as(teammateId).current()).resolves.toMatchObject({
      administrator: false,
      invitations: [],
      members: [{ role: "owner" }, { userId: teammateId, role: "member" }],
      workspaceId,
    });

    const { userId: strangerId } = await createPerson("Sam");
    await expect(as(strangerId).invitation({ token })).resolves.toBeNull();
    await expect(as(strangerId).accept({ token })).rejects.toThrow(
      "already used",
    );
  });

  it("refuses links that were revoked or have run out", async () => {
    const revoked = await as(ownerId).invite({ role: "admin" });
    const [open] = (await as(ownerId).current()).invitations;
    if (!open) throw new Error("Invitation missing");
    await as(ownerId).revokeInvitation({ invitationId: open.id });
    await expect(as(teammateId).accept(revoked)).rejects.toThrow("expired");

    const expired = await as(ownerId).invite({ role: "admin" });
    await db
      .update(workspaceInvitations)
      .set({ expiresAt: new Date(Date.now() - 1_000) })
      .where(eq(workspaceInvitations.workspaceId, workspaceId));
    await expect(as(teammateId).accept(expired)).rejects.toThrow("expired");
    expect((await as(ownerId).current()).invitations).toEqual([]);
  });

  it("keeps the link and the role of someone who already belongs", async () => {
    const { token } = await as(ownerId).invite({ role: "member" });
    await as(ownerId).accept({ token });
    await expect(as(ownerId).current()).resolves.toMatchObject({
      administrator: true,
      invitations: [{ role: "member" }],
    });
  });
});

describe("roles", () => {
  it("reserves managing the team for administrators", async () => {
    await joinTeam();
    const refusal = "Workspace administrator access required";
    await expect(as(teammateId).invite({ role: "admin" })).rejects.toThrow(
      refusal,
    );
    await expect(as(teammateId).rename({ name: "Mine" })).rejects.toThrow(
      refusal,
    );
    await expect(as(teammateId).remove({ userId: ownerId })).rejects.toThrow(
      refusal,
    );
    await expect(
      as(teammateId).changeRole({ userId: teammateId, role: "admin" }),
    ).rejects.toThrow(refusal);

    await as(ownerId).changeRole({ userId: teammateId, role: "admin" });
    await as(teammateId).rename({ name: "Payments" });
    await expect(as(ownerId).current()).resolves.toMatchObject({
      name: "Payments",
    });
  });

  it("never demotes or removes the owner", async () => {
    await joinTeam("admin");
    await expect(
      as(teammateId).changeRole({ userId: ownerId, role: "member" }),
    ).rejects.toThrow("Member not found");
    await expect(as(teammateId).remove({ userId: ownerId })).rejects.toThrow(
      "Member not found",
    );
    await expect(as(ownerId).remove({ userId: ownerId })).rejects.toThrow(
      "Member not found",
    );
  });

  it("switches only to workspaces the person belongs to", async () => {
    await expect(as(teammateId).switchTo({ workspaceId })).rejects.toThrow(
      "Workspace access denied",
    );
    await joinTeam();
    const own = (await as(teammateId).workspaces()).find(
      ({ role }) => role === "owner",
    );
    if (!own) throw new Error("Own workspace missing");
    await as(teammateId).switchTo({ workspaceId: own.id });
    await expect(as(teammateId).current()).resolves.toMatchObject({
      workspaceId: own.id,
    });
  });
});

describe("shared inbox", () => {
  it("fills the inbox of someone who joins", async () => {
    await createPullRequest("all");
    await createPullRequest("all", { title: "Merged", state: "merged" });
    await createPullRequest("manual");
    await createPullRequest("assigned");
    await joinTeam();
    expect(await inboxOf(teammateId)).toEqual(["From all"]);
  });

  it("brings later pull requests to everyone they are for", async () => {
    await joinTeam();
    await connectAccount(teammateId, "account-tariq");
    const pullRequestIds = [
      await createPullRequest("all"),
      await createPullRequest("manual"),
      await createPullRequest("assigned", {
        reviewerExternalIds: ["account-tariq"],
      }),
    ];
    for (const pullRequestId of pullRequestIds) {
      await queueForTeam(db, { pullRequestId, headSha: "a".repeat(40) });
    }
    expect(await inboxOf(ownerId)).toEqual(["From all"]);
    expect(await inboxOf(teammateId)).toEqual(["From all", "From assigned"]);
  });

  it("leaves a pull request out that the member removed", async () => {
    await joinTeam();
    const pullRequestId = await createPullRequest("all");
    const revision = { pullRequestId, headSha: "a".repeat(40) };
    await queueForTeam(db, revision);
    const mine = and(
      eq(reviewQueueItems.pullRequestId, pullRequestId),
      eq(reviewQueueItems.userId, teammateId),
    );
    await db
      .update(reviewQueueItems)
      .set({ state: "removed", removedHeadSha: revision.headSha })
      .where(mine);
    await queueForTeam(db, revision);
    await expect(
      db.query.reviewQueueItems.findFirst({ where: mine }),
    ).resolves.toMatchObject({ state: "removed" });
  });

  it("tells the owner's account from a teammate's", async () => {
    await createPullRequest("all", {
      authorExternalId: "account-olga",
      reviewerExternalIds: ["account-tariq"],
    });
    await joinTeam();
    await connectAccount(teammateId, "account-tariq");
    const [pullRequest] = await db.query.pullRequests.findMany({
      where: eq(pullRequests.title, "From all"),
      orderBy: (table, { desc }) => desc(table.createdAt),
      limit: 1,
    });
    if (!pullRequest) throw new Error("Pull request missing");
    await queueForTeam(db, {
      pullRequestId: pullRequest.id,
      headSha: pullRequest.headSha,
    });
    await expect(openQueuedPullRequests(db, ownerId)).resolves.toMatchObject([
      { authoredByViewer: true, assignedToViewer: false },
    ]);
    await expect(openQueuedPullRequests(db, teammateId)).resolves.toMatchObject(
      [{ authoredByViewer: false, assignedToViewer: true }],
    );
  });
});

describe("leaving", () => {
  it("ends access and hands what ran through the member to the owner", async () => {
    await joinTeam("admin");
    await connectAccount(teammateId, "account-tariq");
    const pullRequestId = await createPullRequest("all");
    await queueForTeam(db, { pullRequestId, headSha: "a".repeat(40) });
    await db
      .update(repositories)
      .set({
        intakeOwnerId: teammateId,
        automaticReviewUserId: teammateId,
        automaticReviewEnabledAt: new Date(),
      })
      .where(eq(repositories.workspaceId, workspaceId));

    await as(teammateId).remove({ userId: teammateId });

    expect(await inboxOf(teammateId)).toEqual([]);
    await expect(as(teammateId).current()).resolves.toMatchObject({
      name: "Tariq's workspace",
    });
    await expect(
      db.query.repositories.findFirst({
        where: eq(repositories.workspaceId, workspaceId),
      }),
    ).resolves.toMatchObject({
      intakeOwnerId: ownerId,
      automaticReviewUserId: null,
      automaticReviewEnabledAt: null,
    });
    await expect(
      db.query.userProviderCredentials.findMany({
        where: eq(userProviderCredentials.userId, teammateId),
      }),
    ).resolves.toEqual([]);
  });
});
