import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  providerConnections,
  pullRequests,
  repositories,
  repositoryBranchMonitors,
  reviewUnits,
  reviewWaits,
  signOffs,
  users,
  workspaceMembers,
  workspaces,
} from "@/drizzle/schema";
import {
  decodeReaderUnitStates,
  encodeReaderUnitState,
} from "~/lib/reader-index";
import { reviewRouter } from "~/server/api/routers/review";
import { createCallerFactory } from "~/server/api/trpc";
import { db } from "~/server/db";
import { insertWait } from "~/test/unit-storage";

const branch = vi.hoisted(() => ({
  sha: "",
  files: new Map<string, string>(),
}));

vi.mock("~/server/providers/credentials", () => ({
  providerForConnection: async () => ({
    getBranch: async () => ({
      sha: branch.sha,
      webUrl: "https://github.com/reviewduck/reader/tree/main",
    }),
    listRepositoryFiles: async () => [...branch.files.keys()],
    getFileContent: async (_repository: string, path: string) =>
      branch.files.get(path),
  }),
}));

const { syncRepositoryBranch } = await import("./sync");

const fixture = {
  userId: `reader-${randomUUID()}`,
  outsiderId: `reader-outsider-${randomUUID()}`,
  workspaceId: randomUUID(),
  connectionId: randomUUID(),
  repositoryId: randomUUID(),
  pullRequestId: randomUUID(),
  monitorId: randomUUID(),
};
const MODULES = 12;
const createCaller = createCallerFactory(reviewRouter);

/** Writes one module with a few declarations that depend on its neighbour. */
function moduleSource(index: number, revision = 0) {
  const previous = Math.max(0, index - 1);
  return [
    `import { read${previous} } from "../m${previous}/module";`,
    "",
    `export function read${index}(value: number) {`,
    `  return value + ${revision};`,
    "}",
    "",
    `export class Store${index} {`,
    "  get(key: string) {",
    `    return read${previous}(key.length);`,
    "  }",
    "}",
    "",
  ].join("\n");
}

/** Points the provider at a new head and publishes it. */
async function publish(sha: string, revisions = new Map<number, number>()) {
  branch.sha = sha.padEnd(40, "0");
  branch.files = new Map(
    Array.from({ length: MODULES }, (_value, index) => [
      `src/m${index}/module.ts`,
      moduleSource(index, revisions.get(index)),
    ]),
  );
  return syncRepositoryBranch(db, fixture.monitorId);
}

/** Calls the review router as one user. */
function callerFor(userId: string) {
  return createCaller({
    db,
    auth: { userId, has: () => true },
    headers: new Headers(),
  });
}

beforeAll(async () => {
  await db
    .insert(users)
    .values([{ id: fixture.userId }, { id: fixture.outsiderId }]);
  await db.insert(workspaces).values({
    id: fixture.workspaceId,
    ownerId: fixture.userId,
    name: "Reader integration workspace",
    slug: `reader-${randomUUID()}`,
  });
  await db.insert(workspaceMembers).values({
    workspaceId: fixture.workspaceId,
    userId: fixture.userId,
    role: "owner",
  });
  await db.insert(providerConnections).values({
    id: fixture.connectionId,
    workspaceId: fixture.workspaceId,
    provider: "github",
    externalAccountId: `reader-${randomUUID()}`,
    displayName: "Reader integration connection",
  });
  await db.insert(repositories).values({
    id: fixture.repositoryId,
    workspaceId: fixture.workspaceId,
    connectionId: fixture.connectionId,
    externalId: `reader-${randomUUID()}`,
    owner: "reviewduck",
    name: "reader",
    defaultBranch: "main",
    webUrl: "https://github.com/reviewduck/reader",
  });
  await db.insert(pullRequests).values({
    id: fixture.pullRequestId,
    repositoryId: fixture.repositoryId,
    externalId: `branch-${randomUUID()}`,
    number: 0,
    title: "Reader branch",
    authorLogin: "reviewduck",
    sourceBranch: "main",
    targetBranch: "main",
    headSha: "0".repeat(40),
    baseSha: "0".repeat(40),
    webUrl: "https://github.com/reviewduck/reader/tree/main",
  });
  await db.insert(repositoryBranchMonitors).values({
    id: fixture.monitorId,
    workspaceId: fixture.workspaceId,
    repositoryId: fixture.repositoryId,
    pullRequestId: fixture.pullRequestId,
    branch: "main",
    createdBy: fixture.userId,
  });

  const first = await publish("r1");
  // Signs off the first half of the modules before the next revision.
  const signed = await db.query.reviewUnits.findMany({
    where: eq(reviewUnits.snapshotId, first.snapshotId),
  });
  await db.insert(signOffs).values(
    signed
      .filter(
        (unit) =>
          unit.kind !== "file" &&
          Number(unit.path.match(/m(\d+)/)?.[1]) < MODULES / 2,
      )
      .map((unit) => ({
        unitId: unit.id,
        userId: fixture.userId,
        semanticHash: unit.semanticHash,
        pullRequestId: fixture.pullRequestId,
        stableKey: unit.stableKey,
      })),
  );
  await publish("r2", new Map([[1, 1]]));
});

afterAll(async () => {
  await db
    .delete(pullRequests)
    .where(eq(pullRequests.id, fixture.pullRequestId));
  await db
    .delete(users)
    .where(eq(users.id, fixture.userId))
    .then(() => db.delete(users).where(eq(users.id, fixture.outsiderId)));
});

describe("repository reader", () => {
  it("indexes every file's unit states as the review workspace reads them", async () => {
    const caller = callerFor(fixture.userId);
    const [index, workspace] = await Promise.all([
      caller.readerIndex({ pullRequestId: fixture.pullRequestId }),
      caller.workspace({ pullRequestId: fixture.pullRequestId }),
    ]);
    if (!index.snapshot) throw new Error("expected a published snapshot");

    expect(index.snapshot.version).toBe(2);
    expect(index.files.map(({ path }) => path).sort()).toEqual(
      workspace.files.map(({ path }) => path).sort(),
    );
    const workspaceUnits = new Map(
      workspace.units.map((unit) => [unit.id, unit]),
    );
    let compared = 0;
    for (const file of index.files) {
      const details = await caller.readerFile({
        pullRequestId: fixture.pullRequestId,
        snapshotId: index.snapshot.id,
        path: file.path,
      });
      const states = decodeReaderUnitStates(file.unitStates);
      expect(details.units).toHaveLength(states.length);
      details.units.forEach((unit, position) => {
        const expected = workspaceUnits.get(unit.id);
        const state = {
          status: unit.status,
          signOffOrigin: unit.signOffOrigin,
          revisionState: unit.revisionState,
          changedSinceSignOff: unit.changedSinceSignOff,
        };
        expect(states[position]).toEqual(state);
        expect(expected).toMatchObject({
          ...state,
          name: unit.name,
          startLine: unit.startLine,
          endLine: unit.endLine,
          currentBlobId: unit.currentBlobId,
          startByte: unit.startByte,
          endByte: unit.endByte,
        });
        compared += 1;
      });
      expect(details.context).toEqual(
        workspace.fileContexts.find(({ path }) => path === file.path) ?? null,
      );
    }
    expect(compared).toBe(workspaceUnits.size);
  });

  it("tells changed sign-offs from carried ones", async () => {
    const caller = callerFor(fixture.userId);
    const index = await caller.readerIndex({
      pullRequestId: fixture.pullRequestId,
    });
    /** Decodes the unit states the index holds for one path. */
    const statesOf = (path: string) =>
      decodeReaderUnitStates(
        index.files.find((file) => file.path === path)?.unitStates ?? "",
      );

    expect(statesOf("src/m1/module.ts")).toContainEqual({
      status: "changed",
      signOffOrigin: "none",
      revisionState: "updated",
      changedSinceSignOff: true,
    });
    expect(statesOf("src/m2/module.ts").map(({ status }) => status)).toEqual(
      expect.arrayContaining(["signed_off"]),
    );
    expect(
      statesOf("src/m2/module.ts").every(
        ({ status, signOffOrigin }) =>
          status === "signed_off" && signOffOrigin === "preserved",
      ),
    ).toBe(true);
    expect(
      statesOf(`src/m${MODULES - 1}/module.ts`).every(
        ({ status, changedSinceSignOff }) =>
          status === "pending" && !changedSinceSignOff,
      ),
    ).toBe(true);
  });

  it("reads a file sign-off back as current", async () => {
    const caller = callerFor(fixture.userId);
    const before = await caller.readerIndex({
      pullRequestId: fixture.pullRequestId,
    });
    const file = before.files.find(
      ({ path }) => path === `src/m${MODULES - 1}/module.ts`,
    );
    if (!file) throw new Error("expected the last module");

    await caller.signOffFile({ snapshotFileId: file.id, durationSeconds: 1 });

    const after = await caller.readerIndex({
      pullRequestId: fixture.pullRequestId,
    });
    const states = decodeReaderUnitStates(
      after.files.find(({ id }) => id === file.id)?.unitStates ?? "",
    );
    expect(states.length).toBeGreaterThan(0);
    expect(
      states.every(
        ({ status, signOffOrigin }) =>
          status === "signed_off" && signOffOrigin === "current",
      ),
    ).toBe(true);
  });

  it("reads waits and fresh sign-offs for every file as the workspace does", async () => {
    const caller = callerFor(fixture.userId);
    const before = await caller.workspace({
      pullRequestId: fixture.pullRequestId,
    });
    const pending = before.units.filter((unit) => unit.status === "pending");
    const [waited, signed] = pending;
    if (!waited || !signed) throw new Error("expected two pending units");
    const wait = await insertWait(waited.id, fixture.userId);
    await caller.signOff({ unitId: signed.id, durationSeconds: 1 });

    const [index, workspace] = await Promise.all([
      caller.readerIndex({ pullRequestId: fixture.pullRequestId }),
      caller.workspace({ pullRequestId: fixture.pullRequestId }),
    ]);
    await db.delete(reviewWaits).where(eq(reviewWaits.id, wait.id));
    await caller.unreview({ unitId: signed.id });

    const expected = new Map<string, string>();
    for (const unit of workspace.units) {
      expected.set(
        unit.path,
        (expected.get(unit.path) ?? "") + encodeReaderUnitState(unit),
      );
    }
    for (const file of index.files) {
      expect(file.unitStates).toBe(expected.get(file.path) ?? "");
    }
    expect(workspace.units.find((unit) => unit.id === waited.id)?.status).toBe(
      "waiting",
    );
    expect(workspace.units.find((unit) => unit.id === signed.id)).toMatchObject(
      { status: "signed_off", signOffOrigin: "current" },
    );
  });

  it("refuses readers outside the workspace and snapshots of other branches", async () => {
    const outsider = callerFor(fixture.outsiderId);
    await expect(
      outsider.readerIndex({ pullRequestId: fixture.pullRequestId }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });

    const owner = callerFor(fixture.userId);
    const index = await owner.readerIndex({
      pullRequestId: fixture.pullRequestId,
    });
    if (!index.snapshot) throw new Error("expected a published snapshot");
    await expect(
      outsider.readerFile({
        pullRequestId: fixture.pullRequestId,
        snapshotId: index.snapshot.id,
        path: "src/m0/module.ts",
      }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(
      owner.readerFile({
        pullRequestId: fixture.pullRequestId,
        snapshotId: randomUUID(),
        path: "src/m0/module.ts",
      }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  it("returns no units for a path the snapshot does not hold", async () => {
    const owner = callerFor(fixture.userId);
    const index = await owner.readerIndex({
      pullRequestId: fixture.pullRequestId,
    });
    if (!index.snapshot) throw new Error("expected a published snapshot");
    const details = await owner.readerFile({
      pullRequestId: fixture.pullRequestId,
      snapshotId: index.snapshot.id,
      path: "src/missing.ts",
    });
    expect(details).toEqual({ units: [], context: null });
    const units = await db
      .select({ id: reviewUnits.id })
      .from(reviewUnits)
      .where(
        and(
          eq(reviewUnits.snapshotId, index.snapshot.id),
          eq(reviewUnits.path, "src/missing.ts"),
        ),
      );
    expect(units).toEqual([]);
  });
});
