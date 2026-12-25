import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  providerConnections,
  pullRequests,
  repositories,
  reviewQueueItems,
  reviewSnapshots,
  signOffs,
  users,
  workspaceMembers,
  workspaces,
} from "@/drizzle/schema";
import { createCallerFactory } from "~/server/api/trpc";
import { db } from "~/server/db";
import { insertUnits, signOffKeyOfUnit } from "~/test/unit-storage";
import { reviewRouter } from "./review";

const userId = `integration-${randomUUID()}`;
const otherUserId = `integration-${randomUUID()}`;
const workspaceId = randomUUID();
const githubConnectionId = randomUUID();
const gitlabConnectionId = randomUUID();
const webRepositoryId = randomUUID();
const apiRepositoryId = randomUUID();
const gitlabRepositoryId = randomUUID();
const viewerAccount = `viewer-${randomUUID()}`;

type PullRequestState = (typeof pullRequests.$inferInsert)["state"];

/** One pull request of the fixture and the reviewer's queue entry for it. */
interface FixturePullRequest {
  key: string;
  repositoryId: string;
  number: number;
  state: PullRequestState;
  queue: "active" | "removed" | "other-user" | "none";
  hoursAgo: number;
  authoredByViewer?: boolean;
  labels?: { name: string; color: string }[];
  title?: string;
}

const fixturePullRequests: FixturePullRequest[] = [
  {
    key: "open",
    repositoryId: webRepositoryId,
    number: 1,
    state: "open",
    queue: "active",
    hoursAgo: 1,
  },
  {
    key: "draft",
    repositoryId: webRepositoryId,
    number: 2,
    state: "draft",
    queue: "active",
    hoursAgo: 2,
  },
  {
    key: "open-removed",
    repositoryId: apiRepositoryId,
    number: 3,
    state: "open",
    queue: "removed",
    hoursAgo: 3,
  },
  {
    key: "merged-web",
    repositoryId: webRepositoryId,
    number: 10,
    state: "merged",
    queue: "active",
    hoursAgo: 4,
    labels: [{ name: "billing", color: "ffffff" }],
    title: "Settle invoices nightly",
  },
  {
    key: "closed-api",
    repositoryId: apiRepositoryId,
    number: 11,
    state: "closed",
    queue: "active",
    hoursAgo: 5,
    authoredByViewer: true,
  },
  {
    key: "merged-removed",
    repositoryId: apiRepositoryId,
    number: 12,
    state: "merged",
    queue: "removed",
    hoursAgo: 6,
  },
  {
    key: "merged-gitlab",
    repositoryId: gitlabRepositoryId,
    number: 13,
    state: "merged",
    queue: "active",
    hoursAgo: 7,
    authoredByViewer: true,
  },
  {
    key: "merged-web-old",
    repositoryId: webRepositoryId,
    number: 14,
    state: "merged",
    queue: "active",
    hoursAgo: 8,
  },
  {
    key: "merged-other-user",
    repositoryId: webRepositoryId,
    number: 20,
    state: "merged",
    queue: "other-user",
    hoursAgo: 0,
  },
  {
    key: "merged-unqueued",
    repositoryId: webRepositoryId,
    number: 21,
    state: "merged",
    queue: "none",
    hoursAgo: 0,
  },
];

const ids = new Map(fixturePullRequests.map(({ key }) => [key, randomUUID()]));
/** Looks up the generated id of one fixture pull request. */
function idOf(key: string) {
  const id = ids.get(key);
  if (!id) throw new Error(`Unknown fixture pull request ${key}`);
  return id;
}

const historySnapshotId = randomUUID();
const historyUnitId = randomUUID();
const now = Date.now();

const caller = createCallerFactory(reviewRouter)({
  db,
  auth: { userId, has: () => true },
  headers: new Headers(),
});

beforeAll(async () => {
  await db.insert(users).values([{ id: userId }, { id: otherUserId }]);
  await db.insert(workspaces).values({
    id: workspaceId,
    ownerId: userId,
    name: "Dashboard history workspace",
    slug: `integration-${randomUUID()}`,
  });
  await db.insert(workspaceMembers).values([
    { workspaceId, userId, role: "owner" },
    { workspaceId, userId: otherUserId, role: "member" },
  ]);
  await db.insert(providerConnections).values([
    {
      id: githubConnectionId,
      workspaceId,
      provider: "github",
      externalAccountId: viewerAccount,
      displayName: "viewer",
    },
    {
      id: gitlabConnectionId,
      workspaceId,
      provider: "gitlab",
      externalAccountId: viewerAccount,
      displayName: "viewer",
    },
  ]);
  await db.insert(repositories).values(
    [
      [webRepositoryId, githubConnectionId, "acme", "web"],
      [apiRepositoryId, githubConnectionId, "acme", "api"],
      [gitlabRepositoryId, gitlabConnectionId, "group", "service"],
    ].map(([id, connectionId, owner, name]) => ({
      id: id as string,
      workspaceId,
      connectionId: connectionId as string,
      externalId: `repository-${randomUUID()}`,
      owner: owner as string,
      name: name as string,
      defaultBranch: "main",
      webUrl: `https://example.com/${owner}/${name}`,
    })),
  );
  await db.insert(pullRequests).values(
    fixturePullRequests.map((pullRequest) => ({
      id: idOf(pullRequest.key),
      repositoryId: pullRequest.repositoryId,
      externalId: `pull-request-${randomUUID()}`,
      number: pullRequest.number,
      title: pullRequest.title ?? `Change ${pullRequest.key}`,
      authorLogin: pullRequest.authoredByViewer ? "viewer" : "teammate",
      authorAvatarUrl: "https://example.com/avatar.png",
      authorExternalId: pullRequest.authoredByViewer
        ? viewerAccount
        : "teammate-account",
      sourceBranch: `feature/${pullRequest.key}`,
      targetBranch: "main",
      headSha: "a".repeat(40),
      baseSha: "b".repeat(40),
      state: pullRequest.state,
      webUrl: `https://example.com/pull/${pullRequest.number}`,
      labels: pullRequest.labels ?? [],
      updatedAt: new Date(now - pullRequest.hoursAgo * 3_600_000),
    })),
  );
  await db.insert(reviewQueueItems).values(
    fixturePullRequests.flatMap((pullRequest) => {
      if (pullRequest.queue === "none") return [];
      const removed = pullRequest.queue === "removed";
      return [
        {
          pullRequestId: idOf(pullRequest.key),
          userId: pullRequest.queue === "other-user" ? otherUserId : userId,
          state: removed ? ("removed" as const) : ("active" as const),
          removedAt: removed ? new Date() : null,
        },
      ];
    }),
  );
  await db.insert(reviewSnapshots).values({
    id: historySnapshotId,
    pullRequestId: idOf("merged-web"),
    headSha: "a".repeat(40),
    baseSha: "b".repeat(40),
    version: 1,
  });
  await insertUnits([
    {
      id: historyUnitId,
      snapshotId: historySnapshotId,
      stableKey: "unit-1",
      path: "src/unit.ts",
      language: "typescript",
      kind: "function",
      name: "unit",
      startLine: 1,
      endLine: 10,
      contentHash: "c".repeat(64),
      semanticHash: "d".repeat(64),
      reviewOrder: 1,
    },
  ]);
  await db.insert(signOffs).values({
    userId,
    semanticHash: "d".repeat(64),
    durationSeconds: 30,
    ...signOffKeyOfUnit(historyUnitId),
  });
});

afterAll(async () => {
  await db.delete(workspaces).where(eq(workspaces.id, workspaceId));
  await db.delete(users).where(eq(users.id, userId));
  await db.delete(users).where(eq(users.id, otherUserId));
});

describe("dashboard queue read", () => {
  it("lists only open and draft pull requests, including removed ones", async () => {
    const rows = await caller.dashboard();

    expect(rows.map(({ id }) => id)).toEqual([
      idOf("open"),
      idOf("draft"),
      idOf("open-removed"),
    ]);
    expect(rows[2]).toMatchObject({ queueState: "removed" });
  });

  it("sends only the fields the inbox renders", async () => {
    const [row] = await caller.dashboard();

    expect(Object.keys(row ?? {}).sort()).toEqual(
      [
        "additions",
        "assignedToViewer",
        "authorLogin",
        "authoredByViewer",
        "changedUnits",
        "deletions",
        "id",
        "labels",
        "lastSyncedAt",
        "number",
        "provider",
        "openFindings",
        "queueState",
        "queuedAt",
        "repositoryName",
        "repositoryOwner",
        "signedUnits",
        "sourceBranch",
        "state",
        "targetBranch",
        "title",
        "totalUnits",
        "updatedAt",
      ].sort(),
    );
  });
});

describe("closed pull request history", () => {
  const closedKeys = [
    "merged-web",
    "closed-api",
    "merged-removed",
    "merged-gitlab",
    "merged-web-old",
  ];

  it("counts history and its repositories without reading rows", async () => {
    await expect(caller.closedHistory({ limit: 0 })).resolves.toEqual({
      total: 5,
      matching: 5,
      repositories: [
        { provider: "github", repositoryOwner: "acme", repositoryName: "api" },
        { provider: "github", repositoryOwner: "acme", repositoryName: "web" },
        {
          provider: "gitlab",
          repositoryOwner: "group",
          repositoryName: "service",
        },
      ],
      items: [],
      nextCursor: null,
    });
  });

  it("pages history newest first with provider links and progress", async () => {
    const first = await caller.closedHistory({ limit: 2 });
    expect(first.items.map(({ id }) => id)).toEqual(
      closedKeys.slice(0, 2).map(idOf),
    );
    expect(first.nextCursor).toBe(2);
    expect(first.items[0]).toMatchObject({
      webUrl: "https://example.com/pull/10",
      totalUnits: 1,
      signedUnits: 1,
      state: "merged",
    });
    expect(first.items[0]).not.toHaveProperty("authorAvatarUrl");
    expect(first.items[0]).not.toHaveProperty("authorExternalId");

    const second = await caller.closedHistory({ limit: 2, cursor: 2 });
    expect(second.items.map(({ id }) => id)).toEqual(
      closedKeys.slice(2, 4).map(idOf),
    );
    const last = await caller.closedHistory({ limit: 2, cursor: 4 });
    expect(last.items.map(({ id }) => id)).toEqual([idOf("merged-web-old")]);
    expect(last.nextCursor).toBeNull();
  });

  it("applies provider and repository filters to counts and pages", async () => {
    const gitlab = await caller.closedHistory({
      limit: 10,
      provider: "gitlab",
    });
    expect(gitlab).toMatchObject({ total: 5, matching: 1 });
    expect(gitlab.items.map(({ id }) => id)).toEqual([idOf("merged-gitlab")]);

    const web = await caller.closedHistory({
      limit: 10,
      repositories: ["github:acme/web"],
    });
    expect(web.matching).toBe(2);
    expect(web.items.map(({ id }) => id)).toEqual(
      ["merged-web", "merged-web-old"].map(idOf),
    );
  });

  it("searches and filters involvement like the inbox does", async () => {
    const byLabel = await caller.closedHistory({
      limit: 10,
      search: "BILLING",
    });
    expect(byLabel.matching).toBe(1);
    expect(byLabel.items.map(({ id }) => id)).toEqual([idOf("merged-web")]);

    const byNumber = await caller.closedHistory({ limit: 10, search: "#13" });
    expect(byNumber.items.map(({ id }) => id)).toEqual([idOf("merged-gitlab")]);

    const created = await caller.closedHistory({
      limit: 1,
      involvement: "created",
    });
    expect(created).toMatchObject({ total: 5, matching: 2, nextCursor: 1 });
    expect(created.items.map(({ id }) => id)).toEqual([idOf("closed-api")]);
    const createdNext = await caller.closedHistory({
      limit: 1,
      cursor: 1,
      involvement: "created",
    });
    expect(createdNext.items.map(({ id }) => id)).toEqual([
      idOf("merged-gitlab"),
    ]);
    expect(createdNext.nextCursor).toBeNull();

    const createdOnGithub = await caller.closedHistory({
      limit: 10,
      involvement: "created",
      provider: "github",
    });
    expect(createdOnGithub.items.map(({ id }) => id)).toEqual([
      idOf("closed-api"),
    ]);
  });
});

describe("recent pull requests", () => {
  it("lists the newest queued pull requests of any state", async () => {
    const recent = await caller.recentPullRequests();

    expect(recent.map(({ id }) => id)).toEqual(
      [
        "open",
        "draft",
        "open-removed",
        "merged-web",
        "closed-api",
        "merged-removed",
      ].map(idOf),
    );
    expect(Object.keys(recent[0] ?? {}).sort()).toEqual([
      "id",
      "number",
      "repositoryName",
      "repositoryOwner",
      "title",
      "updatedAt",
    ]);
  });
});
