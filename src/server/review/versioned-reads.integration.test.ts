import { randomUUID } from "node:crypto";
import { and, eq, isNull } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  providerConnections,
  pullRequests,
  repositories,
  repositoryBranchMonitors,
  reviewSessions,
  reviewSnapshots,
  reviewUnits,
  reviewWaits,
  signOffs,
  snapshotFiles,
  users,
  workspaceMembers,
  workspaces,
} from "@/drizzle/schema";
import { db } from "~/server/db";
import { retireSnapshot } from "~/server/sync/snapshot-deletion";
import {
  describeEachUnitStorageMode,
  materializeUnitRows,
  PUBLISHED_UNIT_STORAGES,
  publishingUnitStorage,
} from "~/test/unit-storage";
import { hasSignOffSinceSnapshot } from "./snapshot-units";

const branch = vi.hoisted(() => ({
  sha: "",
  files: new Map<string, string>(),
  threads: [] as unknown[],
}));

vi.mock("~/server/providers/credentials", () => ({
  providerForConnection: async () => ({
    getBranch: async () => ({
      sha: branch.sha,
      webUrl: "https://github.com/reviewduck/versioned-reads/tree/main",
    }),
    listRepositoryFiles: async () => [...branch.files.keys()],
    getFileContent: async (_repository: string, path: string) =>
      branch.files.get(path),
    listInlineCommentThreads: async () => branch.threads,
    publishInlineComment: async () => ({
      externalId: `thread-${randomUUID()}`,
    }),
  }),
}));
vi.mock("~/server/deployment", () => ({ isLocalDeployment: () => true }));

const { syncRepositoryBranch } = await import("~/server/repo-reviews/sync");
const { createCallerFactory } = await import("~/server/api/trpc");
const { reviewRouter } = await import("~/server/api/routers/review");
const { publishReviewComment } = await import("./publish-comment");
const { exportRepositoryReviewData } = await import(
  "~/server/providers/export"
);

const createCaller = createCallerFactory(reviewRouter);
const MODULES = 12;

/** Writes one module whose declarations change with its revision. */
function moduleSource(index: number, revision = 0) {
  return [
    `export function read${index}(value: number) {`,
    `  return value + ${revision};`,
    "}",
    "",
    `export function keep${index}(value: number) {`,
    "  return value * 2;",
    "}",
    "",
  ].join("\n");
}

describe.each(PUBLISHED_UNIT_STORAGES)(
  "published with unitStorage %i",
  (storage) => {
    publishingUnitStorage(storage);
    describeEachUnitStorageMode("review state read from versions", (mode) => {
      const versioned = mode === "versioned";
      // Whether review state is read by the code it names: from versions, or
      // from the rows materialization gave a snapshot stored as versions alone,
      // which hold each review on the newest row with its code. Read from the
      // rows of snapshots published with them, each review sits on its own copy.
      const byCode = versioned || storage === 3;
      const fixture = {
        userId: `versioned-reads-${randomUUID()}`,
        workspaceId: randomUUID(),
        connectionId: randomUUID(),
        repositoryId: randomUUID(),
        pullRequestId: randomUUID(),
        monitorId: randomUUID(),
      };
      /** Calls the review router as the fixture's reviewer. */
      const caller = () =>
        createCaller({
          db,
          auth: { userId: fixture.userId, has: () => true },
          headers: new Headers(),
        });
      const heads = {} as Record<"a" | "b" | "c" | "d", string>;

      /**
       * Points the provider at a new head, publishes it and gives it unit rows
       * when it was published without them, so it is stored both ways and each
       * mode reads its own.
       */
      async function publish(
        sha: string,
        revisions = new Map<number, number>(),
      ) {
        branch.sha = sha.padEnd(40, "0");
        branch.files = new Map(
          Array.from({ length: MODULES }, (_value, index) => [
            `src/m${index}/module.ts`,
            moduleSource(index, revisions.get(index)),
          ]),
        );
        const result = await syncRepositoryBranch(db, fixture.monitorId);
        await materializeUnitRows([result.snapshotId]);
        return result.snapshotId;
      }

      /** Reads the workspace's units by name. */
      async function workspaceUnits() {
        const workspace = await caller().workspace({
          pullRequestId: fixture.pullRequestId,
        });
        return {
          workspace,
          byName: new Map(workspace.units.map((unit) => [unit.name, unit])),
        };
      }

      /** Reads one workspace unit by name, failing when it is absent. */
      async function unitNamed(name: string) {
        const unit = (await workspaceUnits()).byName.get(name);
        if (!unit) throw new Error(`expected a unit named ${name}`);
        return unit;
      }

      /** Reads the `review_unit` row of one snapshot with this name. */
      async function rowNamed(snapshotId: string, name: string) {
        const row = await db.query.reviewUnits.findFirst({
          where: and(
            eq(reviewUnits.snapshotId, snapshotId),
            eq(reviewUnits.name, name),
          ),
        });
        if (!row) throw new Error(`expected a row named ${name}`);
        return row;
      }

      /** Picks the review-state fields of a workspace unit. */
      const stateOf = (unit: {
        status: string;
        signOffOrigin: string;
        changedSinceSignOff: boolean;
      }) => ({
        status: unit.status,
        signOffOrigin: unit.signOffOrigin,
        changedSinceSignOff: unit.changedSinceSignOff,
      });

      beforeAll(async () => {
        await db.insert(users).values({ id: fixture.userId });
        await db.insert(workspaces).values({
          id: fixture.workspaceId,
          ownerId: fixture.userId,
          name: "Versioned reads workspace",
          slug: `versioned-reads-${randomUUID()}`,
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
          externalAccountId: `versioned-reads-${randomUUID()}`,
          displayName: "Versioned reads connection",
        });
        await db.insert(repositories).values({
          id: fixture.repositoryId,
          workspaceId: fixture.workspaceId,
          connectionId: fixture.connectionId,
          externalId: `versioned-reads-${randomUUID()}`,
          owner: "reviewduck",
          name: "versioned-reads",
          defaultBranch: "main",
          webUrl: "https://github.com/reviewduck/versioned-reads",
        });
        await db.insert(pullRequests).values({
          id: fixture.pullRequestId,
          repositoryId: fixture.repositoryId,
          externalId: `repository-branch:${fixture.monitorId}`,
          number: 0,
          title: "Versioned reads branch",
          authorLogin: "reviewduck",
          sourceBranch: "main",
          targetBranch: "main",
          headSha: "0".repeat(40),
          baseSha: "0".repeat(40),
          webUrl: "https://github.com/reviewduck/versioned-reads/tree/main",
        });
        await db.insert(repositoryBranchMonitors).values({
          id: fixture.monitorId,
          workspaceId: fixture.workspaceId,
          repositoryId: fixture.repositoryId,
          pullRequestId: fixture.pullRequestId,
          branch: "main",
          createdBy: fixture.userId,
        });
        // A branch compares each head with the one before it, so the first head
        // adds every file and only the second one compares unchanged files.
        await publish("a0");
        heads.a = await publish("a1");
      });

      afterAll(async () => {
        await db
          .delete(pullRequests)
          .where(eq(pullRequests.id, fixture.pullRequestId));
        await db.delete(users).where(eq(users.id, fixture.userId));
      });

      it("names units by version, which an unchanged unit keeps", async () => {
        const before = await workspaceUnits();
        const listed = new Set(
          (
            await db
              .select({ unitIds: snapshotFiles.unitIds })
              .from(snapshotFiles)
              .where(eq(snapshotFiles.snapshotId, heads.a))
          ).flatMap(({ unitIds }) => unitIds ?? []),
        );
        const rows = new Set(
          (
            await db
              .select({ id: reviewUnits.id })
              .from(reviewUnits)
              .where(eq(reviewUnits.snapshotId, heads.a))
          ).map(({ id }) => id),
        );
        for (const unit of before.workspace.units) {
          expect((versioned ? listed : rows).has(unit.id)).toBe(true);
        }
        await caller().signOff({
          unitId: before.byName.get("read3")?.id ?? "",
          durationSeconds: 1,
        });
        await caller().signOff({
          unitId: before.byName.get("keep5")?.id ?? "",
          durationSeconds: 1,
        });
        const commented = before.byName.get("keep6");
        if (!commented) throw new Error("expected keep6");
        await publishReviewComment(db, fixture.userId, {
          unitId: commented.id,
          line: commented.startLine,
          body: "Why double?",
        });

        heads.b = await publish("b1", new Map([[3, 1]]));
        const after = await workspaceUnits();
        const keep5 = after.byName.get("keep5");
        expect(keep5 && stateOf(keep5)).toEqual({
          status: "signed_off",
          signOffOrigin: "preserved",
          changedSinceSignOff: false,
        });
        // A row id names one snapshot's unit; a version names the same code in
        // every snapshot that holds it.
        expect(keep5?.id === before.byName.get("keep5")?.id).toBe(versioned);
        const read3 = after.byName.get("read3");
        expect(read3 && stateOf(read3)).toEqual({
          status: "changed",
          signOffOrigin: "none",
          changedSinceSignOff: true,
        });
        if (versioned) {
          // The changed unit is a new version, not the row it was published as.
          const row = await rowNamed(heads.b, "read3");
          expect(read3?.id).not.toBe(row.id);
        }
      });

      it("shows a comment on every snapshot that still holds its unit's code", async () => {
        const keep6 = await unitNamed("keep6");
        const discussion = await caller().unitDiscussion({ unitId: keep6.id });
        // Read from rows, the comment belongs to the first snapshot's row.
        expect(discussion.comments.map(({ body }) => body)).toEqual(
          versioned ? ["Why double?"] : [],
        );
        const published = await caller().publishComment({
          unitId: keep6.id,
          line: keep6.startLine,
          body: "Second look",
        });
        // A comment names its unit as the request did, which is how the client
        // keys the unit's discussion.
        expect(published.unitId).toBe(keep6.id);
        const after = await caller().unitDiscussion({ unitId: keep6.id });
        expect(after.comments.map(({ body }) => body)).toContain("Second look");
        for (const comment of after.comments)
          expect(comment.unitId).toBe(keep6.id);
      });

      it("brings a sign-off back when the code returns to what was signed", async () => {
        heads.c = await publish("c1");
        const read3 = await unitNamed("read3");
        // Read from copies on rows, the chain of copies broke at the change, so
        // the earlier sign-off only marks the returned code as changed since it.
        expect(stateOf(read3)).toEqual(
          byCode
            ? {
                status: "signed_off",
                signOffOrigin: "preserved",
                changedSinceSignOff: false,
              }
            : {
                status: "changed",
                signOffOrigin: "none",
                changedSinceSignOff: true,
              },
        );
      });

      it("keeps marking a unit changed since a sign-off on a retired snapshot", async () => {
        heads.d = await publish("d1", new Map([[3, 2]]));
        await db.transaction((tx) => retireSnapshot(tx, heads.a));
        const read3 = await unitNamed("read3");
        expect(stateOf(read3)).toEqual(
          byCode
            ? {
                status: "changed",
                signOffOrigin: "none",
                changedSinceSignOff: true,
              }
            : {
                status: "pending",
                signOffOrigin: "none",
                changedSinceSignOff: false,
              },
        );
      });

      it("signs off and takes back units, files and concepts by the ids it reads", async () => {
        const { workspace, byName } = await workspaceUnits();
        const keep1 = byName.get("keep1");
        if (!keep1) throw new Error("expected keep1");
        const signed = await caller().signOff({
          unitId: keep1.id,
          durationSeconds: 1,
        });
        expect(signed.unitId).toBe(keep1.id);
        expect((await unitNamed("keep1")).status).toBe("signed_off");
        const read1 = byName.get("read1");
        if (!read1) throw new Error("expected read1");
        expect(
          await caller().signOffBatch({
            signOffs: [
              { unitId: keep1.id, durationSeconds: 1 },
              { unitId: read1.id, durationSeconds: 1 },
            ],
          }),
        ).toEqual([
          expect.objectContaining({ ok: true, unitId: keep1.id }),
          expect.objectContaining({ ok: true, unitId: read1.id }),
        ]);
        await caller().unreview({ unitId: keep1.id });
        expect((await unitNamed("keep1")).status).toBe("pending");
        expect((await unitNamed("read1")).status).toBe("signed_off");

        const file = workspace.files.find(
          ({ path }) => path === "src/m2/module.ts",
        );
        if (!file) throw new Error("expected src/m2/module.ts");
        const fileUnitIds = workspace.units
          .filter(({ path }) => path === file.path)
          .map(({ id }) => id)
          .sort();
        const signedFile = await caller().signOffFile({
          snapshotFileId: file.id,
          durationSeconds: 2,
        });
        expect([...signedFile.signedUnitIds].sort()).toEqual(fileUnitIds);
        const undoneFile = await caller().unreviewFile({
          snapshotFileId: file.id,
        });
        expect([...undoneFile.unreviewedUnitIds].sort()).toEqual(fileUnitIds);

        const layout = workspace.conceptLayout;
        const concept = workspace.concepts.find(({ memberIds }) =>
          memberIds.includes(byName.get("keep4")?.id ?? ""),
        );
        if (!layout || !concept) throw new Error("expected a concept layout");
        const conceptSigned = await caller().signOffConcept({
          layoutId: layout.id,
          layoutVersion: layout.version,
          conceptId: concept.id,
          durationSeconds: concept.memberIds.length,
        });
        expect([...conceptSigned.signedUnitIds].sort()).toEqual(
          [...concept.memberIds].sort(),
        );
        const after = await workspaceUnits();
        for (const id of concept.memberIds) {
          expect(
            after.workspace.units.find((unit) => unit.id === id)?.status,
          ).toBe("signed_off");
        }
      });

      it("signs off a unit named by the row an earlier snapshot held", async () => {
        const row = await rowNamed(heads.b, "keep7");
        await caller().signOff({ unitId: row.id, durationSeconds: 1 });
        expect((await unitNamed("keep7")).status).toBe("signed_off");
      });

      it("waits on a unit and releases every copy of the wait", async () => {
        const keep0 = await unitNamed("keep0");
        branch.threads = [
          {
            externalId: "thread-keep0",
            path: keep0.path,
            line: keep0.startLine,
            side: "right",
            status: "open",
            comments: [
              { externalId: "comment-1", body: "Why?", authorLogin: "x" },
            ],
          },
        ];
        const wait = await caller().awaitResponse({ unitId: keep0.id });
        expect(wait.unitId).toBe(keep0.id);
        expect((await unitNamed("keep0")).status).toBe("waiting");
        // The next revision holds the same code, so the wait on it still
        // applies: published with rows, as a copy on the next revision's row.
        const next = await publish("e1", new Map([[3, 2]]));
        const carried = await unitNamed("keep0");
        expect(carried.status).toBe("waiting");
        expect(
          await db
            .select({ id: reviewWaits.id })
            .from(reviewWaits)
            .where(eq(reviewWaits.pullRequestId, fixture.pullRequestId)),
        ).toHaveLength(storage === 2 ? 2 : 1);
        if (storage === 2 && versioned) {
          // Read from versions, the first wait alone keeps the code waiting.
          const row = await rowNamed(next, "keep0");
          await db.delete(reviewWaits).where(eq(reviewWaits.unitId, row.id));
          expect((await unitNamed("keep0")).status).toBe("waiting");
        }
        const released = await caller().releaseReviewWaits({
          unitIds: [carried.id, carried.id],
        });
        expect(released.authorizedUnitIds).toEqual([carried.id]);
        expect(released.releasedUnitIds).toEqual([carried.id]);
        expect((await unitNamed("keep0")).status).toBe("pending");
        const remaining = await db
          .select({ id: reviewWaits.id })
          .from(reviewWaits)
          .where(eq(reviewWaits.pullRequestId, fixture.pullRequestId));
        // A reviewer waits on any code once, so every copy is released.
        expect(remaining).toHaveLength(0);
        await db
          .delete(reviewWaits)
          .where(eq(reviewWaits.pullRequestId, fixture.pullRequestId));
        branch.threads = [];
      });

      it("counts progress as the workspace reads it", async () => {
        const [snapshot] = await db
          .select({ id: reviewSnapshots.id })
          .from(reviewSnapshots)
          .where(eq(reviewSnapshots.pullRequestId, fixture.pullRequestId))
          .orderBy(reviewSnapshots.version)
          .then((rows) => rows.slice(-1));
        const { workspace } = await workspaceUnits();
        expect(workspace.snapshot?.id).toBe(snapshot?.id);
        const index = await caller().readerIndex({
          pullRequestId: fixture.pullRequestId,
        });
        expect(index.files.map(({ unitStates }) => unitStates.length)).toEqual(
          index.files.map(
            ({ path }) =>
              workspace.units.filter((unit) => unit.path === path).length,
          ),
        );
        const signed = workspace.units.filter(
          ({ status }) => status === "signed_off",
        ).length;
        const active = await db
          .select({ id: signOffs.id })
          .from(signOffs)
          .where(
            and(
              eq(signOffs.pullRequestId, fixture.pullRequestId),
              eq(signOffs.userId, fixture.userId),
              isNull(signOffs.invalidatedAt),
            ),
          );
        expect(signed).toBeGreaterThan(0);
        expect(active.length).toBeGreaterThanOrEqual(signed);
      });

      it("takes back a sign-off the code returned to, on a unit and on a file", async () => {
        const before = await workspaceUnits();
        const read5 = before.byName.get("read5");
        const file6 = before.workspace.files.find(
          ({ path }) => path === "src/m6/module.ts",
        );
        if (!read5 || !file6) throw new Error("expected read5 and src/m6");
        await caller().signOff({ unitId: read5.id, durationSeconds: 1 });
        await caller().signOffFile({
          snapshotFileId: file6.id,
          durationSeconds: 1,
        });
        await publish(
          "f1",
          new Map([
            [3, 2],
            [5, 1],
            [6, 1],
          ]),
        );
        await publish("g1", new Map([[3, 2]]));
        const returned = await workspaceUnits();
        const read5Back = returned.byName.get("read5");
        const read6Back = returned.byName.get("read6");
        const file6Back = returned.workspace.files.find(
          ({ path }) => path === "src/m6/module.ts",
        );
        if (!read5Back || !read6Back || !file6Back) {
          throw new Error("expected read5, read6 and src/m6");
        }
        const restored = byCode ? "signed_off" : "changed";
        expect(read5Back.status).toBe(restored);
        expect(read6Back.status).toBe(restored);

        const undone = await caller().unreview({ unitId: read5Back.id });
        expect(undone.unreviewed).toBe(byCode);
        const undoneFile = await caller().unreviewFile({
          snapshotFileId: file6Back.id,
        });
        expect(undoneFile.unreviewedUnitIds.includes(read6Back.id)).toBe(
          byCode,
        );
        const after = await workspaceUnits();
        expect(after.byName.get("read5")?.status).toBe(
          byCode ? "pending" : "changed",
        );
        // Taking a file back withdraws every revision's sign-off of its units.
        expect(after.byName.get("read6")?.status).toBe("pending");
      });

      /** Opens a provider conversation on one unit's first line. */
      function threadOn(unit: { path: string; startLine: number }, id: string) {
        branch.threads = [
          {
            externalId: `thread-${id}`,
            path: unit.path,
            line: unit.startLine,
            side: "right",
            status: "open",
            comments: [
              { externalId: `comment-${id}`, body: "Why?", authorLogin: "x" },
            ],
          },
        ];
      }

      /** Reads the newest workspace's unit and file by name and path. */
      async function unitAndFile(name: string) {
        const { workspace, byName } = await workspaceUnits();
        const unit = byName.get(name);
        const file = workspace.files.find(({ path }) => path === unit?.path);
        if (!unit || !file) throw new Error(`expected ${name} and its file`);
        return { workspace, unit, file };
      }

      /** Finds the concept of the newest layout that holds one unit. */
      function conceptOf(
        workspace: Awaited<ReturnType<typeof workspaceUnits>>["workspace"],
        unitId: string,
      ) {
        const layout = workspace.conceptLayout;
        const concept = workspace.concepts.find(({ memberIds }) =>
          memberIds.includes(unitId),
        );
        if (!layout || !concept) throw new Error("expected a concept layout");
        return {
          layoutId: layout.id,
          layoutVersion: layout.version,
          conceptId: concept.id,
          memberIds: concept.memberIds,
        };
      }

      /** Counts the reviewer's active sign-offs on one stable key. */
      async function activeSignOffsOn(stableKey: string) {
        const rows = await db
          .select({ id: signOffs.id })
          .from(signOffs)
          .where(
            and(
              eq(signOffs.pullRequestId, fixture.pullRequestId),
              eq(signOffs.userId, fixture.userId),
              eq(signOffs.stableKey, stableKey),
              isNull(signOffs.invalidatedAt),
            ),
          );
        return rows.length;
      }

      it("takes back a sign-off the code returned to, through a wait and a concept", async () => {
        const before = await workspaceUnits();
        for (const name of ["read7", "read8"]) {
          const unit = before.byName.get(name);
          if (!unit) throw new Error(`expected ${name}`);
          await caller().signOff({ unitId: unit.id, durationSeconds: 1 });
        }
        await publish(
          "h1",
          new Map([
            [3, 2],
            [7, 1],
            [8, 1],
          ]),
        );
        await publish("i1", new Map([[3, 2]]));
        const restored = byCode ? "signed_off" : "changed";
        const read8 = await unitNamed("read8");
        expect(read8.status).toBe(restored);

        // Waiting on a response takes the review back, wherever it was written.
        threadOn(read8, "read8");
        await caller().awaitResponse({ unitId: read8.id });
        expect((await unitNamed("read8")).status).toBe("waiting");
        await caller().releaseReviewWaits({ unitIds: [read8.id] });
        expect((await unitNamed("read8")).status).toBe(
          byCode ? "pending" : "changed",
        );
        expect(
          await activeSignOffsOn((await rowNamed(heads.b, "read8")).stableKey),
        ).toBe(byCode ? 0 : 1);
        branch.threads = [];

        const { workspace, unit: read7 } = await unitAndFile("read7");
        expect(read7.status).toBe(restored);
        const { memberIds: _members, ...concept } = conceptOf(
          workspace,
          read7.id,
        );
        const undone = await caller().unreviewConcept(concept);
        expect(undone.unitIds.includes(read7.id)).toBe(byCode);
        if (byCode) expect(undone.unreviewed).toBe(true);
        expect((await unitNamed("read7")).status).toBe(
          byCode ? "pending" : "changed",
        );
      });

      it("adds nothing when signing off code a review already covers", async () => {
        const { file: file9 } = await unitAndFile("read9");
        await caller().signOffFile({
          snapshotFileId: file9.id,
          durationSeconds: 2,
        });
        await publish(
          "j1",
          new Map([
            [3, 2],
            [9, 1],
          ]),
        );
        const latest = await publish("k1", new Map([[3, 2]]));
        const { workspace, unit: read9, file } = await unitAndFile("read9");
        expect(read9.status).toBe(byCode ? "signed_off" : "changed");
        const { stableKey } = await rowNamed(latest, "read9");
        const session = await caller().beginSession({
          pullRequestId: fixture.pullRequestId,
        });
        if (!session) throw new Error("expected a review session");

        // Read by code, the returned code is signed off already, so the file has
        // nothing outstanding. Read from copies on rows it is a change to
        // review, and signing it off moves the earlier review of the code onto
        // its row, so nothing is added either way.
        const fileSigned = await caller()
          .signOffFile({
            snapshotFileId: file.id,
            durationSeconds: 2,
            sessionId: session.id,
          })
          .then(
            ({ signedUnitIds }) => signedUnitIds,
            (error: unknown) => {
              expect(String(error)).toContain("no outstanding review units");
              return [] as string[];
            },
          );
        expect(fileSigned.includes(read9.id)).toBe(false);
        expect(await activeSignOffsOn(stableKey)).toBe(1);

        const { memberIds, ...concept } = conceptOf(workspace, read9.id);
        for (const unitId of memberIds.filter((id) => id !== read9.id)) {
          await caller().signOff({ unitId, durationSeconds: 1 });
        }
        /** Reads what the reviewer has been credited so far. */
        const credited = async () => {
          const [user] = await db
            .select({ experience: users.experiencePoints })
            .from(users)
            .where(eq(users.id, fixture.userId));
          const [current] = await db
            .select({
              reviewedUnits: reviewSessions.reviewedUnits,
              experienceAwarded: reviewSessions.experienceAwarded,
            })
            .from(reviewSessions)
            .where(eq(reviewSessions.id, session.id));
          return {
            experience: user?.experience,
            session: current,
            signOffs: await activeSignOffsOn(stableKey),
          };
        };
        const beforeConcept = await credited();
        const conceptSigned = await caller().signOffConcept({
          ...concept,
          durationSeconds: memberIds.length,
          sessionId: session.id,
        });
        expect(conceptSigned.signedUnitIds).toContain(read9.id);
        await caller().signOff({
          unitId: read9.id,
          durationSeconds: 5,
          sessionId: session.id,
        });
        expect(await credited()).toEqual(beforeConcept);
        expect((await unitNamed("read9")).status).toBe("signed_off");
      });

      it("leaves a unit waiting on its code out of file and concept sign-offs", async () => {
        const read10 = await unitNamed("read10");
        threadOn(read10, "read10");
        await caller().awaitResponse({ unitId: read10.id });
        // The wait on the earlier revision names code the next one repeats.
        const next = await publish("l1", new Map([[3, 2]]));
        if (storage === 2) {
          // Only the wait written on the earlier revision's row remains.
          await db
            .delete(reviewWaits)
            .where(eq(reviewWaits.unitId, (await rowNamed(next, "read10")).id));
        }
        const { workspace, unit, file } = await unitAndFile("read10");
        expect(unit.status).toBe(byCode ? "waiting" : "pending");

        // Read from copies on rows, the newest row shows no wait, but the
        // reviewer still waits on the code, so it is not signed off either.
        const fileSigned = caller().signOffFile({
          snapshotFileId: file.id,
          durationSeconds: 1,
        });
        if (byCode) {
          expect((await fileSigned).signedUnitIds).not.toContain(unit.id);
        } else {
          await expect(fileSigned).rejects.toThrow(
            "waiting for a provider response",
          );
        }
        const { memberIds, ...concept } = conceptOf(workspace, unit.id);
        await expect(
          caller().signOffConcept({
            ...concept,
            durationSeconds: memberIds.length,
          }),
        ).rejects.toThrow("waiting for a provider response");
        expect((await unitNamed("read10")).status).toBe(
          byCode ? "waiting" : "pending",
        );
        await db
          .delete(reviewWaits)
          .where(eq(reviewWaits.pullRequestId, fixture.pullRequestId));
        branch.threads = [];
      });

      it("exports units and the review records on them by the same ids", async () => {
        const exported = await exportRepositoryReviewData(
          db,
          fixture.repositoryId,
        );
        if (!exported) throw new Error("expected an export");
        const unitIds = new Set(exported.units.map(({ id }) => id));
        const keep5 = await unitNamed("keep5");
        expect(unitIds.has(keep5.id)).toBe(true);
        expect(
          exported.signOffs.some(
            ({ unitId, invalidatedAt }) =>
              unitId === keep5.id && invalidatedAt === null,
          ),
        ).toBe(true);
        expect(exported.comments.map(({ body }) => body)).toContain(
          "Second look",
        );
        for (const comment of exported.comments) {
          expect(unitIds.has(String(comment.unitId))).toBe(true);
        }
      });

      it("reads a row of a snapshot stored without versions as itself once its code changed", async () => {
        const { workspace, byName } = await workspaceUnits();
        const read3 = byName.get("read3");
        if (!read3 || !workspace.snapshot) throw new Error("expected read3");
        await caller().publishComment({
          unitId: read3.id,
          line: read3.startLine,
          body: "Newest revision",
        });
        const earlier = await rowNamed(heads.b, "read3");
        expect(earlier.semanticHash).not.toBe(
          (await rowNamed(workspace.snapshot.id, "read3")).semanticHash,
        );
        await db
          .update(reviewSnapshots)
          .set({ unitStorage: 1 })
          .where(eq(reviewSnapshots.id, heads.b));
        try {
          const discussion = await caller().unitDiscussion({
            unitId: earlier.id,
          });
          expect(discussion.comments).toEqual([]);
        } finally {
          await db
            .update(reviewSnapshots)
            .set({ unitStorage: 2 })
            .where(eq(reviewSnapshots.id, heads.b));
        }
      });

      it("locks a revision's grouping only for a sign-off on code it holds", async () => {
        const latest = await publish("m1", new Map([[3, 2]]));
        const snapshot = await db.query.reviewSnapshots.findFirst({
          where: eq(reviewSnapshots.id, latest),
        });
        if (!snapshot) throw new Error("expected the newest snapshot");
        /** Reads whether the workspace shows the grouping locked, and the check. */
        const locked = async () => ({
          shown: (await workspaceUnits()).workspace.conceptLayout?.locked,
          checked: await hasSignOffSinceSnapshot(db, fixture.userId, snapshot),
        });
        // A tab still on an earlier revision signs off code this one no longer
        // holds.
        const earlier = await rowNamed(heads.b, "read3");
        await caller().signOff({ unitId: earlier.id, durationSeconds: 1 });
        expect(await locked()).toEqual({ shown: false, checked: false });
        const pending = (await workspaceUnits()).workspace.units.find(
          ({ status }) => status === "pending",
        );
        if (!pending) throw new Error("expected a pending unit");
        await caller().signOff({ unitId: pending.id, durationSeconds: 1 });
        expect(await locked()).toEqual({ shown: true, checked: true });
      });

      it.runIf(!versioned)(
        "keeps a sign-off on the newest row when an older revision of its code is signed off",
        async () => {
          const first = await publish("q1", new Map([[11, 5]]));
          await publish("q2", new Map([[11, 6]]));
          const latest = await publish("q3", new Map([[11, 5]]));
          const current = await unitNamed("read11");
          expect(current.id).toBe((await rowNamed(latest, "read11")).id);
          await caller().signOff({ unitId: current.id, durationSeconds: 1 });
          // The newest revision changed since the one before it, so a tab on
          // the first revision signs off that revision's row, whose code the
          // newest row's sign-off already covers.
          const earlier = await rowNamed(first, "read11");
          await caller().signOff({ unitId: earlier.id, durationSeconds: 1 });
          expect((await unitNamed("read11")).status).toBe("signed_off");
          const active = await db
            .select({ unitId: signOffs.unitId })
            .from(signOffs)
            .where(
              and(
                eq(signOffs.pullRequestId, fixture.pullRequestId),
                eq(signOffs.stableKey, earlier.stableKey),
                eq(signOffs.semanticHash, earlier.semanticHash),
                isNull(signOffs.invalidatedAt),
              ),
            );
          expect(active).toEqual([{ unitId: current.id }]);
        },
      );
    });
  },
);
