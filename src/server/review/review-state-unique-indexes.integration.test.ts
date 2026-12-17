import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { and, eq, isNull } from "drizzle-orm";
import type { PoolClient } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  providerConnections,
  pullRequests,
  repositories,
  repositoryBranchMonitors,
  reviewEvents,
  reviewUnits,
  signOffs,
  users,
  workspaceMembers,
  workspaces,
} from "@/drizzle/schema";
import { db } from "~/server/db";
import { publishingUnitStorage } from "~/test/unit-storage";
import { recomputeReviewStats } from "./experience";

const branch = vi.hoisted(() => ({
  sha: "",
  files: new Map<string, string>(),
}));

vi.mock("~/server/providers/credentials", () => ({
  providerForConnection: async () => ({
    getBranch: async () => ({
      sha: branch.sha,
      webUrl: "https://github.com/reviewduck/review-state-indexes/tree/main",
    }),
    listRepositoryFiles: async () => [...branch.files.keys()],
    getFileContent: async (_repository: string, path: string) =>
      branch.files.get(path),
    listInlineCommentThreads: async () => [],
  }),
}));
vi.mock("~/server/deployment", () => ({ isLocalDeployment: () => true }));

const { syncRepositoryBranch } = await import("~/server/repo-reviews/sync");
const { createCallerFactory } = await import("~/server/api/trpc");
const { reviewRouter } = await import("~/server/api/routers/review");

const createCaller = createCallerFactory(reviewRouter);
const MODULES = 3;

/** The tables the script reads or writes, each copied for one pull request. */
const SCRIPT_TABLES = {
  open_review_duck_sign_off: `"pullRequestId" = $1`,
  open_review_duck_review_wait: `"pullRequestId" = $1`,
  open_review_duck_review_event: `"userId" = $2`,
  open_review_duck_user: `id = $2`,
  open_review_duck_review_unit: `"snapshotId" in (select id from public.open_review_duck_review_snapshot where "pullRequestId" = $1)`,
  open_review_duck_review_snapshot: `"pullRequestId" = $1`,
  open_review_duck_review_unit_version: `"pullRequestId" = $1`,
  open_review_duck_snapshot_file: `"snapshotId" in (select id from public.open_review_duck_review_snapshot where "pullRequestId" = $1)`,
} as const;

/** Reads one numbered step of the unique-index script. */
async function scriptStep(step: 1 | 2) {
  const script = await readFile(
    new URL(
      "../../../scripts/review-state-unique-indexes.sql",
      import.meta.url,
    ),
    "utf8",
  );
  const start = script.indexOf(`\n-- ${step}. `);
  const end = script.indexOf(`\n-- ${step + 1}. `, start);
  if (start < 0 || end < 0) throw new Error(`expected step ${step}`);
  return script.slice(start, end);
}

/**
 * Copies one pull request's rows of every table the script touches into
 * temporary tables of the same names, which a session reads before the real
 * ones, so the script resolves this test's copies and nothing of the tests
 * running beside it. The snapshots are dated two hours back, as a database
 * that stopped publishing with rows is.
 */
async function isolate(
  client: PoolClient,
  pullRequestId: string,
  userId: string,
) {
  for (const [table, where] of Object.entries(SCRIPT_TABLES)) {
    // A CREATE TABLE AS takes no parameters, so the ids are quoted into it.
    const filter = where
      .replaceAll("$1", client.escapeLiteral(pullRequestId))
      .replaceAll("$2", client.escapeLiteral(userId));
    await client.query(
      `create temporary table ${table} as select * from public.${table} where ${filter}`,
    );
  }
  await client.query(
    `update open_review_duck_review_snapshot set "createdAt" = "createdAt" - interval '2 hours'`,
  );
}

/** Writes what the script changed in the temporary tables back to the real ones. */
async function writeBack(client: PoolClient) {
  await client.query(`
    update public.open_review_duck_sign_off real
    set "invalidatedAt" = copy."invalidatedAt", "unitId" = copy."unitId"
    from open_review_duck_sign_off copy
    where copy.id = real.id`);
  await client.query(`
    update public.open_review_duck_review_event real
    set "invalidatedAt" = copy."invalidatedAt"
    from open_review_duck_review_event copy
    where copy.id = real.id`);
  await client.query(`
    update public.open_review_duck_user real
    set "experiencePoints" = copy."experiencePoints",
      "reviewStatsComputedAt" = copy."reviewStatsComputedAt"
    from open_review_duck_user copy
    where copy.id = real.id`);
}

/** Writes one module whose declarations stay the same at every head. */
function moduleSource(index: number) {
  return [
    `export function read${index}(value: number) {`,
    `  return value + ${index};`,
    "}",
    "",
  ].join("\n");
}

describe("review-state-unique-indexes.sql", () => {
  publishingUnitStorage(2);
  const fixture = {
    userId: `review-state-indexes-${randomUUID()}`,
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

  /** Points the provider at a new head and publishes it. */
  async function publish(sha: string) {
    branch.sha = sha.padEnd(40, "0");
    branch.files = new Map(
      Array.from({ length: MODULES }, (_value, index) => [
        `src/m${index}/module.ts`,
        moduleSource(index),
      ]),
    );
    return (await syncRepositoryBranch(db, fixture.monitorId)).snapshotId;
  }

  /** Reads one workspace unit by name, failing when it is absent. */
  async function unitNamed(name: string) {
    const workspace = await caller().workspace({
      pullRequestId: fixture.pullRequestId,
    });
    const unit = workspace.units.find((candidate) => candidate.name === name);
    if (!unit) throw new Error(`expected a unit named ${name}`);
    return unit;
  }

  /** Reads the reviewer's statistics. */
  async function reviewerStats() {
    const [reviewer] = await db
      .select({
        experiencePoints: users.experiencePoints,
        currentStreak: users.currentStreak,
        longestStreak: users.longestStreak,
        lastReviewDate: users.lastReviewDate,
      })
      .from(users)
      .where(eq(users.id, fixture.userId));
    return reviewer;
  }

  beforeAll(async () => {
    await db.insert(users).values({ id: fixture.userId });
    await db.insert(workspaces).values({
      id: fixture.workspaceId,
      ownerId: fixture.userId,
      name: "Review state indexes workspace",
      slug: `review-state-indexes-${randomUUID()}`,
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
      externalAccountId: `review-state-indexes-${randomUUID()}`,
      displayName: "Review state indexes connection",
    });
    await db.insert(repositories).values({
      id: fixture.repositoryId,
      workspaceId: fixture.workspaceId,
      connectionId: fixture.connectionId,
      externalId: `review-state-indexes-${randomUUID()}`,
      owner: "reviewduck",
      name: "review-state-indexes",
      defaultBranch: "main",
      webUrl: "https://github.com/reviewduck/review-state-indexes",
    });
    await db.insert(pullRequests).values({
      id: fixture.pullRequestId,
      repositoryId: fixture.repositoryId,
      externalId: `repository-branch:${fixture.monitorId}`,
      number: 0,
      title: "Review state indexes branch",
      authorLogin: "reviewduck",
      sourceBranch: "main",
      targetBranch: "main",
      headSha: "0".repeat(40),
      baseSha: "0".repeat(40),
      webUrl: "https://github.com/reviewduck/review-state-indexes/tree/main",
    });
    await db.insert(repositoryBranchMonitors).values({
      id: fixture.monitorId,
      workspaceId: fixture.workspaceId,
      repositoryId: fixture.repositoryId,
      pullRequestId: fixture.pullRequestId,
      branch: "main",
      createdBy: fixture.userId,
    });
    await publish("a0");
    await publish("a1");
  });

  afterAll(async () => {
    await db
      .delete(pullRequests)
      .where(eq(pullRequests.id, fixture.pullRequestId));
    await db.delete(users).where(eq(users.id, fixture.userId));
  });

  it("keeps the original of a sign-off publication copied, and its review", async () => {
    const signed = await unitNamed("read1");
    await caller().signOff({ unitId: signed.id, durationSeconds: 120 });
    await publish("a2");
    const newest = await publish("a3");

    const [event] = await db
      .select()
      .from(reviewEvents)
      .where(eq(reviewEvents.userId, fixture.userId));
    if (!event) throw new Error("expected a review event");
    const copies = await db
      .select({ signedOffAt: signOffs.signedOffAt })
      .from(signOffs)
      .where(
        and(
          eq(signOffs.pullRequestId, fixture.pullRequestId),
          isNull(signOffs.invalidatedAt),
        ),
      );
    // The sign-off and the two snapshots published after it each hold one,
    // all of the same millisecond.
    expect(copies).toHaveLength(3);
    for (const { signedOffAt } of copies) {
      expect(signedOffAt.getTime()).toBe(event.signedOffAt.getTime());
    }
    await recomputeReviewStats(db, fixture.userId);
    const before = await reviewerStats();
    expect(before?.experiencePoints).toBe(event.experience);

    const client = await db.$client.connect();
    try {
      await isolate(client, fixture.pullRequestId, fixture.userId);
      const preview = await client.query<{ subject: string; rows: string }>(
        await scriptStep(1),
      );
      const counts = new Map(
        preview.rows.map(({ subject, rows }) => [subject, Number(rows)]),
      );
      expect(counts.get("active sign-offs step 2 invalidates")).toBe(2);
      expect(counts.get("sign-off groups holding distinct reviews")).toBe(0);
      expect(counts.get("review events step 2 invalidates")).toBe(0);

      await client.query(await scriptStep(2));
      // The original keeps the microseconds its review event records.
      const kept = await client.query<{ unitId: string; original: boolean }>(
        `select sign_off."unitId", exists (
            select 1
            from open_review_duck_review_event event
            where event."signedOffAt" = sign_off."signedOffAt"
          ) as original
        from open_review_duck_sign_off sign_off
        where sign_off."invalidatedAt" is null`,
      );
      const newestRow = await db.query.reviewUnits.findFirst({
        where: and(
          eq(reviewUnits.snapshotId, newest),
          eq(reviewUnits.name, "read1"),
        ),
      });
      expect(kept.rows).toEqual([{ unitId: newestRow?.id, original: true }]);
      const events = await client.query<{ invalidatedAt: Date | null }>(
        `select "invalidatedAt" from open_review_duck_review_event`,
      );
      expect(events.rows).toEqual([{ invalidatedAt: null }]);
      const reviewer = await client.query<{ experiencePoints: number }>(
        `select "experiencePoints" from open_review_duck_user`,
      );
      expect(reviewer.rows).toEqual([
        { experiencePoints: before?.experiencePoints },
      ]);
      await writeBack(client);
    } finally {
      // Ending the session drops its temporary tables.
      client.release(true);
    }

    await recomputeReviewStats(db, fixture.userId);
    expect(await reviewerStats()).toEqual(before);
    expect((await unitNamed("read1")).status).toBe("signed_off");
  });
});
