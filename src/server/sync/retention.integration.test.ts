import { randomUUID } from "node:crypto";
import { and, asc, eq, inArray, isNull, sql } from "drizzle-orm";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import {
  aiJobs,
  providerConnections,
  pullRequests,
  repositories,
  reviewComments,
  reviewSnapshots,
  reviewUnitVersions,
  signOffs,
  users,
  workspaceMembers,
  workspaces,
} from "@/drizzle/schema";
import { reviewRouter } from "~/server/api/routers/review";
import { createCallerFactory } from "~/server/api/trpc";
import { db } from "~/server/db";
import { insertSignOffs, insertUnits } from "~/test/unit-storage";

type Transaction = Parameters<Parameters<(typeof db)["transaction"]>[0]>[0];

import {
  holdPublishedSnapshots,
  RETIRED_SNAPSHOT_MESSAGE,
} from "~/server/review/published-snapshots";
import { readerFile, readerIndex } from "~/server/review/reader";
import { PUBLISHED_UNIT_STORAGE } from "./persist-snapshot-analysis";
import {
  lockSnapshotPublication,
  snapshotPublicationLockKey,
} from "./publication-lock";
import {
  forgetStalledSnapshotDeletions,
  pruneExpiredReviewSnapshots,
  pruneUnlistedUnitVersions,
} from "./retention";
import {
  deleteReviewSnapshot,
  forgetSnapshotDeletionBatchSizes,
  retireSnapshot,
  SNAPSHOT_DELETION_BATCH_SIZE,
  type SnapshotDeletionStep,
  snapshotDeletionBatchSize,
} from "./snapshot-deletion";

const fixture = {
  userId: `integration-${randomUUID()}`,
  workspaceId: randomUUID(),
  connectionId: randomUUID(),
  repositoryId: randomUUID(),
  historyRepositoryId: randomUUID(),
  retainedPullRequestId: randomUUID(),
  agedPullRequestId: randomUUID(),
  countedPullRequestId: randomUUID(),
  singlePullRequestId: randomUUID(),
};

/** Returns a timestamp the given number of days before the fixture run. */
const daysAgo = (days: number) => new Date(Date.now() - days * 86_400_000);

/** Returns a timestamp the given number of hours before the fixture run. */
const hoursAgo = (hours: number) => new Date(Date.now() - hours * 3_600_000);

/** Builds the columns a snapshot needs beyond its identity and ordering. */
const snapshot = (pullRequestId: string, version: number, createdAt: Date) => ({
  id: randomUUID(),
  pullRequestId,
  headSha: "a".repeat(40),
  baseSha: "b".repeat(40),
  version,
  createdAt,
  unitStorage: PUBLISHED_UNIT_STORAGE,
});

/** Builds the columns a pull request needs beyond its identity. */
const pullRequest = (
  id: string,
  number: number,
  repositoryId = fixture.repositoryId,
) => ({
  id,
  repositoryId,
  externalId: `pull-request-${randomUUID()}`,
  number,
  title: `Integration pull request ${number}`,
  authorLogin: "reviewduck",
  sourceBranch: "feature",
  targetBranch: "main",
  headSha: "a".repeat(40),
  baseSha: "b".repeat(40),
  webUrl: `https://github.com/reviewduck/integration/pull/${number}`,
});

/** Builds the columns a repository needs beyond its identity and retention. */
const repository = (id: string, retentionSnapshots: number) => ({
  id,
  workspaceId: fixture.workspaceId,
  connectionId: fixture.connectionId,
  externalId: `repository-${randomUUID()}`,
  owner: "reviewduck",
  name: `integration-${retentionSnapshots}`,
  defaultBranch: "main",
  webUrl: "https://github.com/reviewduck/integration",
  sourceRetentionDays: 30,
  sourceRetentionSnapshots: retentionSnapshots,
});

beforeAll(async () => {
  await db.insert(users).values({ id: fixture.userId });
  await db.insert(workspaces).values({
    id: fixture.workspaceId,
    ownerId: fixture.userId,
    name: "Integration workspace",
    slug: `integration-${randomUUID()}`,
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
    externalAccountId: "integration-account",
    displayName: "Integration connection",
  });
  await db
    .insert(repositories)
    .values([
      repository(fixture.repositoryId, 2),
      repository(fixture.historyRepositoryId, 5),
    ]);
  await db
    .insert(pullRequests)
    .values([
      pullRequest(fixture.retainedPullRequestId, 1),
      pullRequest(fixture.agedPullRequestId, 2),
      pullRequest(fixture.countedPullRequestId, 3),
      pullRequest(fixture.singlePullRequestId, 4),
    ]);
});

afterEach(() => {
  vi.restoreAllMocks();
  forgetSnapshotDeletionBatchSizes();
  forgetStalledSnapshotDeletions();
});

afterAll(async () => {
  await db.delete(workspaces).where(eq(workspaces.id, fixture.workspaceId));
  await db.delete(users).where(eq(users.id, fixture.userId));
});

/** Sweeps like `pruneExpiredReviewSnapshots` and returns how many it deleted. */
async function prunedCount(
  ...args: Parameters<typeof pruneExpiredReviewSnapshots>
) {
  return (await pruneExpiredReviewSnapshots(...args)).deleted;
}

/** Returns the surviving snapshot versions of one pull request. */
async function survivingVersions(pullRequestId: string) {
  const rows = await db
    .select({ version: reviewSnapshots.version })
    .from(reviewSnapshots)
    .where(eq(reviewSnapshots.pullRequestId, pullRequestId))
    .orderBy(asc(reviewSnapshots.version));
  return rows.map(({ version }) => version);
}

/** Deletes the unit versions no snapshot of a pull request lists any more. */
async function collectUnlistedVersions(pullRequestId: string) {
  await pruneUnlistedUnitVersions(db, Date.now() + 60_000, {
    createdBefore: new Date(Date.now() + 60_000),
    pullRequestIds: [pullRequestId],
    idleRatio: 0,
  });
}

/** Adds a top-level AI run on a snapshot and returns its id. */
async function runAiOn(
  pullRequestId: string,
  snapshotId: string,
  writer: Pick<typeof db, "insert"> = db,
) {
  const id = randomUUID();
  await writer.insert(aiJobs).values({
    id,
    workspaceId: fixture.workspaceId,
    pullRequestId,
    snapshotId,
    userId: fixture.userId,
    kind: "review",
  });
  return id;
}

describe("pruneExpiredReviewSnapshots", () => {
  beforeEach(async () => {
    await db
      .delete(reviewSnapshots)
      .where(
        inArray(reviewSnapshots.pullRequestId, [
          fixture.retainedPullRequestId,
          fixture.agedPullRequestId,
          fixture.countedPullRequestId,
          fixture.singlePullRequestId,
        ]),
      );
    await db
      .insert(reviewSnapshots)
      .values([
        snapshot(fixture.retainedPullRequestId, 1, daysAgo(3)),
        snapshot(fixture.retainedPullRequestId, 2, daysAgo(1)),
        snapshot(fixture.agedPullRequestId, 1, daysAgo(40)),
        snapshot(fixture.agedPullRequestId, 2, daysAgo(1)),
        snapshot(fixture.countedPullRequestId, 1, daysAgo(4)),
        snapshot(fixture.countedPullRequestId, 2, daysAgo(3)),
        snapshot(fixture.countedPullRequestId, 3, daysAgo(2)),
        snapshot(fixture.countedPullRequestId, 4, daysAgo(1)),
        snapshot(fixture.singlePullRequestId, 1, daysAgo(60)),
      ]);
  });

  it("prunes past both boundaries", async () => {
    expect(await prunedCount(db, fixture.repositoryId)).toBe(3);

    expect(await survivingVersions(fixture.retainedPullRequestId)).toEqual([
      1, 2,
    ]);
    expect(await survivingVersions(fixture.agedPullRequestId)).toEqual([2]);
    expect(await survivingVersions(fixture.countedPullRequestId)).toEqual([
      3, 4,
    ]);
    expect(await survivingVersions(fixture.singlePullRequestId)).toEqual([1]);
  });

  it("leaves a pull request alone while any of its snapshots is not stored as versions alone", async () => {
    await db
      .update(reviewSnapshots)
      .set({ unitStorage: PUBLISHED_UNIT_STORAGE - 1 })
      .where(
        and(
          eq(reviewSnapshots.pullRequestId, fixture.countedPullRequestId),
          eq(reviewSnapshots.version, 4),
        ),
      );

    // Only the newest snapshot stores its units otherwise, and it is never
    // deleted itself, yet the whole pull request waits.
    expect(await prunedCount(db, fixture.repositoryId)).toBe(1);
    expect(await survivingVersions(fixture.countedPullRequestId)).toEqual([
      1, 2, 3, 4,
    ]);
    expect(await survivingVersions(fixture.agedPullRequestId)).toEqual([2]);

    await db
      .update(reviewSnapshots)
      .set({ unitStorage: PUBLISHED_UNIT_STORAGE })
      .where(eq(reviewSnapshots.pullRequestId, fixture.countedPullRequestId));
    expect(await prunedCount(db, fixture.repositoryId)).toBe(2);
    expect(await survivingVersions(fixture.countedPullRequestId)).toEqual([
      3, 4,
    ]);
  });

  it("opens no transaction for pull requests that cannot lose a snapshot", async () => {
    await prunedCount(db, fixture.repositoryId);
    const transaction = vi.spyOn(db, "transaction");

    // The newest snapshot is always kept, so a pull request whose only
    // snapshot is old has nothing to prune.
    expect(await prunedCount(db, fixture.repositoryId)).toBe(0);
    expect(transaction).not.toHaveBeenCalled();
  });

  it("stops cleanly with a partial count when the deadline cancels a statement", async () => {
    let releaseLock!: () => void;
    const lockReleased = new Promise<void>((resolve) => {
      releaseLock = resolve;
    });
    let lockHeld!: () => void;
    const holding = new Promise<void>((resolve) => {
      lockHeld = resolve;
    });
    const contender = db.transaction(async (tx) => {
      await tx.execute(
        sql`select pg_advisory_xact_lock(hashtext(${`${fixture.repositoryId}:1`})), pg_advisory_xact_lock(hashtext(${`${fixture.repositoryId}:2`})), pg_advisory_xact_lock(hashtext(${`${fixture.repositoryId}:3`}))`,
      );
      lockHeld();
      await lockReleased;
    });
    await holding;
    try {
      await expect(
        prunedCount(db, fixture.repositoryId, Date.now() + 500),
      ).resolves.toBe(0);
    } finally {
      releaseLock();
      await contender;
    }
    expect(await survivingVersions(fixture.agedPullRequestId)).toEqual([1, 2]);
    expect(await survivingVersions(fixture.countedPullRequestId)).toEqual([
      1, 2, 3, 4,
    ]);
  });

  it("reports whether it left work behind", async () => {
    let releaseLock!: () => void;
    const lockReleased = new Promise<void>((resolve) => {
      releaseLock = resolve;
    });
    let lockHeld!: () => void;
    const holding = new Promise<void>((resolve) => {
      lockHeld = resolve;
    });
    const contender = db.transaction(async (tx) => {
      await tx.execute(
        sql`select pg_advisory_xact_lock(hashtext(${`${fixture.repositoryId}:2`})), pg_advisory_xact_lock(hashtext(${`${fixture.repositoryId}:3`}))`,
      );
      lockHeld();
      await lockReleased;
    });
    await holding;
    try {
      expect(
        await pruneExpiredReviewSnapshots(
          db,
          fixture.repositoryId,
          Date.now() + 500,
        ),
      ).toEqual({ deleted: 0, more: true });
    } finally {
      releaseLock();
      await contender;
    }
    expect(await pruneExpiredReviewSnapshots(db, fixture.repositoryId)).toEqual(
      { deleted: 3, more: false },
    );
  });

  it("finishes a deletion an earlier sweep left half done", async () => {
    const [half] = await db
      .select({ id: reviewSnapshots.id })
      .from(reviewSnapshots)
      .where(eq(reviewSnapshots.pullRequestId, fixture.retainedPullRequestId))
      .orderBy(asc(reviewSnapshots.version))
      .limit(1);
    if (!half) throw new Error("The fixture snapshot is missing");
    await db
      .update(reviewSnapshots)
      .set({ version: sql`-${reviewSnapshots.version}` })
      .where(eq(reviewSnapshots.id, half.id));

    await prunedCount(db, fixture.repositoryId);

    expect(await survivingVersions(fixture.retainedPullRequestId)).toEqual([2]);
  });
});

/**
 * Seeds one heavy snapshot: unit versions listed by its files, concepts and
 * their edges, review state on its units and every record of its AI runs.
 */
async function seedHeavySnapshot(input: {
  workspaceId: string;
  pullRequestId: string;
  snapshotId: string;
  units: number;
  files: number;
  concepts: number;
}) {
  const { pullRequestId, snapshotId, units, files, concepts } = input;
  await db.execute(sql`
    insert into open_review_duck_review_unit_version (id, "pullRequestId", "payloadDigest", "analysisVersion", "stableKey", path, language, kind, name, "startLine", "endLine", "startByte", "endByte", "contentHash", "semanticHash", "changeType", complexity, "changedLineCount")
    select md5(${snapshotId} || 'unit' || g)::uuid, ${pullRequestId}, decode(md5(${snapshotId} || 'unit' || g), 'hex'), 1,
      'key-' || g, 'src/file-' || (g % ${files}) || '.ts', 'typescript',
      (case when g % 8 = 0 then 'file' else 'function' end)::symbol_kind, 'unit' || g, 1, 2, 0, 1,
      md5(g::text), md5(g::text), 'modified', 1, 1
    from generate_series(0, ${units - 1}) g`);
  // Each file lists the units whose index falls on it, in review order.
  await db.execute(sql`
    insert into open_review_duck_snapshot_file (id, "snapshotId", path, language, "changeType", "unitIds", "unitReviewOrders", "unitDepths", "unitFlags")
    select md5(${snapshotId} || 'file' || f)::uuid, ${snapshotId}, 'src/file-' || f || '.ts', 'typescript', 'modified',
      array(select md5(${snapshotId} || 'unit' || g)::uuid from generate_series(f, ${units - 1}, ${files}) g order by g),
      array(select g / 3 from generate_series(f, ${units - 1}, ${files}) g order by g),
      array(select 0 from generate_series(f, ${units - 1}, ${files}) g),
      array(select (case when g % 8 = 0 then 4 else 0 end)::smallint from generate_series(f, ${units - 1}, ${files}) g order by g)
    from generate_series(0, ${files - 1}) f`);
  for (const [layout, userId] of [
    ["baseline", null],
    ["personal", fixture.userId],
  ] as const) {
    await db.execute(sql`
      insert into open_review_duck_review_concept_layout (id, "snapshotId", "userId", source)
      values (md5(${snapshotId} || ${layout})::uuid, ${snapshotId}, ${userId}, 'deterministic')`);
    await db.execute(sql`
      insert into open_review_duck_review_concept (id, "layoutId", "stableKey", title, "reviewOrder", "changedLineCount", "fileCount", "memberUnitIds")
      select md5(${snapshotId} || ${layout} || c)::uuid, md5(${snapshotId} || ${layout})::uuid, 'concept-' || c, 'Concept', c, 1, 1,
        array(select md5(${snapshotId} || 'unit' || g)::uuid from generate_series(c, ${units - 1}, ${concepts}) g where g % 8 <> 0 order by g)
      from generate_series(0, ${concepts - 1}) c`);
    await db.execute(sql`
      insert into open_review_duck_review_concept_dependency ("layoutId", "conceptId", "dependencyId")
      select distinct md5(${snapshotId} || ${layout})::uuid, md5(${snapshotId} || ${layout} || g)::uuid, md5(${snapshotId} || ${layout} || ((g * 31 + j * 977) % ${concepts}))::uuid
      from generate_series(0, ${concepts - 1}) g cross join generate_series(1, 2) j
      where g <> (g * 31 + j * 977) % ${concepts}`);
  }
  await db.execute(sql`
    insert into open_review_duck_sign_off ("unitVersionId", "userId", "semanticHash", "pullRequestId", "stableKey")
    select md5(${snapshotId} || 'unit' || g)::uuid, ${fixture.userId}, md5(${snapshotId} || g), ${pullRequestId}, 'key-' || g
    from generate_series(1, ${units - 1}, 7) g`);
  await db.execute(sql`
    insert into open_review_duck_review_wait ("userId", "pullRequestId", "stableKey", "contentHash")
    select ${fixture.userId}, ${pullRequestId}, 'key-' || g, md5(${snapshotId} || g)
    from generate_series(2, ${units - 1}, 50) g`);
  await db.execute(sql`
    insert into open_review_duck_review_comment ("pullRequestId", path, "unitVersionId", "userId", source, body, line)
    select ${pullRequestId}, 'src/file-' || (g % ${files}) || '.ts', md5(${snapshotId} || 'unit' || g)::uuid, ${fixture.userId}, 'user', 'Comment', 1
    from generate_series(3, ${units - 1}, 100) g`);
  /** Builds a top-level AI job on this snapshot. */
  const job = (kind: "review" | "explain", unitVersionId: string | null) => ({
    id: randomUUID(),
    workspaceId: input.workspaceId,
    pullRequestId,
    snapshotId,
    unitVersionId,
    userId: fixture.userId,
    kind,
  });
  const review = job("review", null);
  const [explained] = await db
    .select({ id: reviewUnitVersions.id })
    .from(reviewUnitVersions)
    .where(
      eq(reviewUnitVersions.id, sql`md5(${snapshotId} || 'unit' || 0)::uuid`),
    );
  await db
    .insert(aiJobs)
    .values([review, job("explain", explained?.id ?? null)]);
  // A deep review: a child agent with a covered and a waived item, a finding
  // with a location and grounding evidence, and the run's turns, tool calls,
  // streamed chunks, stream lease and usage.
  const childJobId = randomUUID();
  const itemId = randomUUID();
  const findingId = randomUUID();
  const evidenceId = randomUUID();
  const blobId = randomUUID();
  await db.execute(sql`
    insert into open_review_duck_ai_job (id, "workspaceId", "pullRequestId", "snapshotId", "userId", kind, "parentJobId")
    values (${childJobId}, ${input.workspaceId}, ${pullRequestId}, ${snapshotId}, ${fixture.userId}, 'review_file', ${review.id})`);
  await db.execute(sql`
    insert into open_review_duck_ai_review_item (id, "parentJobId", "childJobId", "workspaceId", path, "changeType", fingerprint)
    values (${itemId}, ${review.id}, ${childJobId}, ${input.workspaceId}, 'src/file-1.ts', 'modified', 'f1'),
      (${randomUUID()}, ${review.id}, null, ${input.workspaceId}, 'src/file-2.ts', 'modified', 'f2')`);
  await db.execute(sql`
    insert into open_review_duck_ai_review_finding (id, "itemId", "jobId", "workspaceId", severity, category, "encryptedContent", "unitVersionId")
    values (${findingId}, ${itemId}, ${childJobId}, ${input.workspaceId}, 'high', 'bug', 'x', md5(${snapshotId} || 'unit' || 9)::uuid)`);
  await db.execute(sql`
    insert into open_review_duck_ai_review_finding_location ("findingId", position, path, "encryptedExistingCode")
    values (${findingId}, 0, 'src/file-1.ts', 'x')`);
  await db.execute(sql`
    insert into open_review_duck_source_blob (id, "workspaceId", digest, storage, "byteLength")
    values (${blobId}, ${input.workspaceId}, ${blobId}, 'local', 1)`);
  await db.execute(sql`
    insert into open_review_duck_ai_job_evidence (id, "jobId", "snapshotFileId", "sourceBlobId", path, digest, "startByte", "endByte", "startLine", "endLine")
    values (${evidenceId}, ${childJobId}, md5(${snapshotId} || 'file' || 1)::uuid, ${blobId}, 'src/file-1.ts', 'd', 0, 1, 1, 1)`);
  await db.execute(sql`
    insert into open_review_duck_ai_review_finding_evidence ("findingId", "evidenceId", "jobId")
    values (${findingId}, ${evidenceId}, ${childJobId})`);
  for (const jobId of [review.id, childJobId]) {
    await db.execute(sql`
      insert into open_review_duck_ai_job_turn ("jobId", sequence, role, "encryptedContent")
      select ${jobId}, g, 'assistant', 'x' from generate_series(0, 2) g`);
    await db.execute(sql`
      insert into open_review_duck_ai_job_chunk ("jobId", sequence, kind, "encryptedContent")
      select ${jobId}, g, 'text', 'x' from generate_series(0, 4) g`);
  }
  await db.execute(sql`
    insert into open_review_duck_ai_job_tool_call ("jobId", "turnSequence", "toolCallId", "toolName", "encryptedInput")
    values (${childJobId}, 0, 'call-0', 'read_file', 'x')`);
  await db.execute(sql`
    insert into open_review_duck_ai_stream_lease ("jobId", "userId", "expiresAt")
    values (${review.id}, ${fixture.userId}, now() + interval '1 hour')`);
  await db.execute(sql`
    insert into open_review_duck_ai_usage_ledger ("workspaceId", "jobId", month, kind, "microUsd", "providerReference")
    values (${input.workspaceId}, ${review.id}, '2026-12', 'review', 1, ${pullRequestId})`);
  await db.execute(sql`
    insert into open_review_duck_review_session ("pullRequestId", "userId", "snapshotId")
    values (${pullRequestId}, ${fixture.userId}, ${snapshotId})`);
  return { reviewJobId: review.id };
}

/** Seeds a pull request whose older snapshot the newer one's AI run still points into. */
async function seedPrunablePullRequest(
  number: number,
  repositoryId = fixture.historyRepositoryId,
) {
  const pullRequestId = randomUUID();
  await db
    .insert(pullRequests)
    .values(pullRequest(pullRequestId, number, repositoryId));
  const old = snapshot(pullRequestId, 1, daysAgo(2));
  const current = snapshot(pullRequestId, 2, daysAgo(1));
  await db.insert(reviewSnapshots).values([old, current]);
  const units = SNAPSHOT_DELETION_BATCH_SIZE * 2 + 500;
  await seedHeavySnapshot({
    workspaceId: fixture.workspaceId,
    pullRequestId,
    snapshotId: old.id,
    units,
    files: SNAPSHOT_DELETION_BATCH_SIZE + 100,
    concepts: SNAPSHOT_DELETION_BATCH_SIZE + 200,
  });
  const { reviewJobId } = await seedHeavySnapshot({
    workspaceId: fixture.workspaceId,
    pullRequestId,
    snapshotId: current.id,
    units: 40,
    files: 5,
    concepts: 4,
  });
  // The current snapshot's AI run quotes a file and anchors a finding in the
  // old snapshot, and a sync run produced the old snapshot.
  const blobId = randomUUID();
  await db.execute(sql`
    insert into open_review_duck_source_blob (id, "workspaceId", digest, storage, "byteLength")
    values (${blobId}, ${fixture.workspaceId}, ${blobId}, 'local', 1)`);
  await db.execute(sql`
    insert into open_review_duck_ai_job_evidence ("jobId", "snapshotFileId", "sourceBlobId", path, digest, "startByte", "endByte", "startLine", "endLine")
    values (${reviewJobId}, md5(${old.id} || 'file' || 4)::uuid, ${blobId}, 'src/file-4.ts', 'd', 0, 1, 1, 1)`);
  const itemId = randomUUID();
  const childJobId = randomUUID();
  await db.execute(sql`
    insert into open_review_duck_ai_job (id, "workspaceId", "pullRequestId", "snapshotId", "userId", kind, "parentJobId")
    values (${childJobId}, ${fixture.workspaceId}, ${pullRequestId}, ${current.id}, ${fixture.userId}, 'review_file', ${reviewJobId})`);
  await db.execute(sql`
    insert into open_review_duck_ai_review_item (id, "parentJobId", "childJobId", "workspaceId", path, "changeType", fingerprint)
    values (${itemId}, ${reviewJobId}, ${childJobId}, ${fixture.workspaceId}, 'src/file-4.ts', 'modified', 'f')`);
  await db.execute(sql`
    insert into open_review_duck_ai_review_finding (id, "itemId", "jobId", "workspaceId", severity, category, "encryptedContent", "unitVersionId")
    values (${randomUUID()}, ${itemId}, ${childJobId}, ${fixture.workspaceId}, 'high', 'bug', 'x', md5(${old.id} || 'unit' || 12)::uuid)`);
  await db.execute(sql`
    insert into open_review_duck_sync_run ("workspaceId", "repositoryId", "pullRequestNumber", "resultSnapshotId")
    values (${fixture.workspaceId}, ${repositoryId}, ${number}, ${old.id})`);
  return {
    pullRequestId,
    oldSnapshotId: old.id,
    currentSnapshotId: current.id,
  };
}

/**
 * Deletes a snapshot by its row alone, leaving its children to the foreign
 * keys' cascades, then collects the unit versions it alone listed.
 */
async function cascadeDelete(seeded: {
  pullRequestId: string;
  oldSnapshotId: string;
}) {
  await db
    .delete(reviewSnapshots)
    .where(eq(reviewSnapshots.id, seeded.oldSnapshotId));
  await collectUnlistedVersions(seeded.pullRequestId);
}

/** Counts every row of a pull request's snapshot graph, table by table. */
async function snapshotGraph(pullRequestId: string) {
  const { rows } = await db.execute<Record<string, string>>(sql`
    with s as (select id from open_review_duck_review_snapshot where "pullRequestId" = ${pullRequestId}),
      l as (select id from open_review_duck_review_concept_layout where "snapshotId" in (select id from s)),
      j as (select id from open_review_duck_ai_job where "pullRequestId" = ${pullRequestId})
    select
      (select count(*) from s) as snapshots,
      (select count(*) from open_review_duck_snapshot_file where "snapshotId" in (select id from s)) as files,
      (select count(*) from open_review_duck_review_unit_version where "pullRequestId" = ${pullRequestId}) as unit_versions,
      (select count(*) from l) as layouts,
      (select count(*) from open_review_duck_review_concept where "layoutId" in (select id from l)) as concepts,
      (select coalesce(sum(cardinality("memberUnitIds")), 0) from open_review_duck_review_concept where "layoutId" in (select id from l)) as members,
      (select count(*) from open_review_duck_review_concept_dependency where "layoutId" in (select id from l)) as concept_dependencies,
      (select count(*) from open_review_duck_sign_off where "pullRequestId" = ${pullRequestId}) as sign_offs,
      (select count(*) from open_review_duck_review_wait where "pullRequestId" = ${pullRequestId}) as waits,
      (select count(*) from open_review_duck_review_comment where "pullRequestId" = ${pullRequestId}) as comments,
      (select count(*) from open_review_duck_review_comment where "pullRequestId" = ${pullRequestId} and "unitVersionId" is null) as detached_comments,
      (select count(*) from j) as jobs,
      (select count(*) from open_review_duck_ai_job_evidence where "jobId" in (select id from j)) as evidence,
      (select count(*) from open_review_duck_ai_review_finding where "jobId" in (select id from j)) as findings,
      (select count(*) from open_review_duck_ai_review_finding where "jobId" in (select id from j) and "unitVersionId" is null) as unanchored_findings,
      (select count(*) from open_review_duck_ai_review_finding_location where "findingId" in (select id from open_review_duck_ai_review_finding where "jobId" in (select id from j))) as finding_locations,
      (select count(*) from open_review_duck_ai_review_finding_evidence where "jobId" in (select id from j)) as finding_evidence,
      (select count(*) from open_review_duck_ai_review_item where "parentJobId" in (select id from j)) as review_items,
      (select count(*) from open_review_duck_ai_job_turn where "jobId" in (select id from j)) as turns,
      (select count(*) from open_review_duck_ai_job_tool_call where "jobId" in (select id from j)) as tool_calls,
      (select count(*) from open_review_duck_ai_job_chunk where "jobId" in (select id from j)) as chunks,
      (select count(*) from open_review_duck_ai_stream_lease where "jobId" in (select id from j)) as stream_leases,
      (select count(*) from open_review_duck_ai_usage_ledger where "providerReference" = ${pullRequestId}) as usage,
      (select count(*) from open_review_duck_ai_usage_ledger where "providerReference" = ${pullRequestId} and "jobId" is null) as detached_usage,
      (select count(*) from open_review_duck_review_session where "pullRequestId" = ${pullRequestId}) as sessions,
      (select count(*) from open_review_duck_sync_run sr join open_review_duck_pull_request p on p."repositoryId" = sr."repositoryId" and p.number = sr."pullRequestNumber" where p.id = ${pullRequestId}) as sync_runs,
      (select count(*) from open_review_duck_sync_run sr join open_review_duck_pull_request p on p."repositoryId" = sr."repositoryId" and p.number = sr."pullRequestNumber" where p.id = ${pullRequestId} and sr."resultSnapshotId" is null) as detached_sync_runs`);
  return rows[0];
}

/** Reports whether a snapshot row is still stored, retired or not. */
async function snapshotStored(snapshotId: string) {
  return (
    (
      await db
        .select({ id: reviewSnapshots.id })
        .from(reviewSnapshots)
        .where(eq(reviewSnapshots.id, snapshotId))
    ).length === 1
  );
}

describe("deleteReviewSnapshot", () => {
  it("leaves exactly what the cascading delete leaves", async () => {
    const cascaded = await seedPrunablePullRequest(101);
    const bulk = await seedPrunablePullRequest(102);
    expect(await snapshotGraph(bulk.pullRequestId)).toEqual(
      await snapshotGraph(cascaded.pullRequestId),
    );

    await cascadeDelete(cascaded);
    let steps = 0;
    expect(
      await deleteReviewSnapshot((work) => {
        steps += 1;
        return db.transaction(work);
      }, bulk.oldSnapshotId),
    ).toBe(true);

    const remaining = await snapshotGraph(bulk.pullRequestId);
    expect(remaining).toEqual(await snapshotGraph(cascaded.pullRequestId));
    // Only the current snapshot's own rows survive: the old snapshot's unit
    // versions and AI runs went with every record they kept, the current run
    // lost the evidence quoting the old snapshot, its finding there lost its
    // anchor, and the old run's usage stays on the books without its job.
    // Review state names code by its pull request and keys, so it all stays,
    // and comments on the old versions lose only their anchor.
    expect(remaining).toMatchObject({
      snapshots: "1",
      unit_versions: "40",
      jobs: "4",
      evidence: "1",
      findings: "2",
      unanchored_findings: "1",
      finding_locations: "1",
      finding_evidence: "1",
      review_items: "3",
      turns: "6",
      tool_calls: "1",
      chunks: "10",
      stream_leases: "1",
      usage: "2",
      detached_usage: "1",
      sign_offs: "363",
      waits: "51",
      comments: "26",
      detached_comments: "25",
      sync_runs: "1",
      detached_sync_runs: "1",
    });
    // Versions, concepts and files each took several bounded batches.
    expect(steps).toBeGreaterThan(8);
  });

  it("removes every AI job itself instead of leaving one to a cascade", async () => {
    const pullRequestId = randomUUID();
    await db
      .insert(pullRequests)
      .values(pullRequest(pullRequestId, 105, fixture.historyRepositoryId));
    const old = snapshot(pullRequestId, 1, daysAgo(2));
    await db
      .insert(reviewSnapshots)
      .values([old, snapshot(pullRequestId, 2, daysAgo(1))]);
    // A review run with a child agent: the parent has no children left only
    // once a batch of childless jobs has gone.
    await seedHeavySnapshot({
      workspaceId: fixture.workspaceId,
      pullRequestId,
      snapshotId: old.id,
      units: 40,
      files: 5,
      concepts: 4,
    });
    // The snapshot row is deleted last; any job of it still there by then
    // would be left to the row's cascade.
    const name = `retention_test_${randomUUID().replaceAll("-", "")}`;
    await db.execute(
      sql.raw(`
        create function ${name}() returns trigger language plpgsql as $$
        begin
          if exists (select 1 from open_review_duck_ai_job where "snapshotId" = old.id) then
            raise exception 'AI jobs of snapshot % were left to a cascade', old.id;
          end if;
          return old;
        end $$`),
    );
    await db.execute(
      sql.raw(
        `create trigger ${name} before delete on open_review_duck_review_snapshot for each row when (old.id = '${old.id}') execute function ${name}()`,
      ),
    );
    try {
      expect(
        await deleteReviewSnapshot((work) => db.transaction(work), old.id),
      ).toBe(true);
    } finally {
      await db.execute(
        sql.raw(`drop trigger ${name} on open_review_duck_review_snapshot`),
      );
      await db.execute(sql.raw(`drop function ${name}()`));
    }
    expect(
      await db
        .select({ id: aiJobs.id })
        .from(aiJobs)
        .where(eq(aiJobs.pullRequestId, pullRequestId)),
    ).toEqual([]);
  });

  it("leaves nothing for the snapshot's referential actions to remove", async () => {
    const seeded = await seedPrunablePullRequest(106);
    await db.execute(sql`
      insert into open_review_duck_review_snapshot_dependency_graph ("snapshotId", "unitCount", "edgeCount", graph)
      values (${seeded.oldSnapshotId}, 1, 0, '\\x00'::bytea)`);
    const { rows: tables } = await db.execute<{ name: string }>(sql`
      select distinct conrelid::regclass::text as name from pg_constraint
      where contype = 'f'
        and confrelid = 'open_review_duck_review_snapshot'::regclass`);
    // A referential action runs inside the client's delete of the snapshot,
    // so a row of another table changed during that statement was left to
    // the action.
    const name = `retention_test_${randomUUID().replaceAll("-", "")}`;
    await db.execute(
      sql.raw(`
        create function ${name}() returns trigger language plpgsql as $$
        declare
          deleting text := substring(current_query() from '^[[:space:]]*delete from "?(open_review_duck_review_snapshot)"?[[:space:]]');
        begin
          if current_setting('retention_test.watch', true) = 'on'
            and deleting is not null and deleting <> TG_TABLE_NAME then
            raise exception '% rows were left to a cascade from %', TG_TABLE_NAME, deleting;
          end if;
          return null;
        end $$`),
    );
    for (const { name: table } of tables) {
      await db.execute(
        sql.raw(
          `create trigger ${name} after delete or update on ${table} for each row execute function ${name}()`,
        ),
      );
    }
    /** Runs each deletion step with the cascade watch turned on. */
    const watched: SnapshotDeletionStep = (work) =>
      db.transaction(async (tx) => {
        await tx.execute(
          sql`select set_config('retention_test.watch', 'on', true)`,
        );
        return work(tx);
      });
    try {
      // Deleting the current snapshot's row directly leaves its files and
      // sessions to the cascade, which the trigger reports.
      await expect(
        watched((tx) =>
          tx
            .delete(reviewSnapshots)
            .where(eq(reviewSnapshots.id, seeded.currentSnapshotId)),
        ),
      ).rejects.toThrow();

      expect(await deleteReviewSnapshot(watched, seeded.oldSnapshotId)).toBe(
        true,
      );
    } finally {
      for (const { name: table } of tables) {
        await db.execute(sql.raw(`drop trigger ${name} on ${table}`));
      }
      await db.execute(sql.raw(`drop function ${name}()`));
    }
  });

  it("can stop between any two steps and finish later", async () => {
    const cascaded = await seedPrunablePullRequest(103);
    const bulk = await seedPrunablePullRequest(104);
    await cascadeDelete(cascaded);

    for (let allowed = 1; ; allowed += 3) {
      let steps = 0;
      await deleteReviewSnapshot((work) => {
        steps += 1;
        if (steps > allowed) throw new Error("deadline");
        return db.transaction(work);
      }, bulk.oldSnapshotId).catch(() => false);
      // A half-deleted snapshot is never the newest or previous revision.
      const [latest] = await db
        .select({ id: reviewSnapshots.id })
        .from(reviewSnapshots)
        .where(eq(reviewSnapshots.pullRequestId, bulk.pullRequestId))
        .orderBy(sql`${reviewSnapshots.version} desc`)
        .limit(2);
      expect(latest?.id).toBe(bulk.currentSnapshotId);
      if (!(await snapshotStored(bulk.oldSnapshotId))) break;
    }
    // A deletion stopped after the snapshot row went leaves the versions it
    // alone listed to the sweep of unlisted versions.
    await collectUnlistedVersions(bulk.pullRequestId);
    expect(await snapshotGraph(bulk.pullRequestId)).toEqual(
      await snapshotGraph(cascaded.pullRequestId),
    );
  });
});

interface UnitSpec {
  key: string;
  semanticHash: string;
  requiresReReview?: boolean;
  signedOff?: boolean;
}

/**
 * The version each piece of code of a pull request is stored as, keyed by
 * pull request, stable key and semantic hash, so code published again lists
 * the same version, as publication does.
 */
const versionOfCode = new Map<string, string>();

/** Publishes one snapshot of a pull request with the given units. */
async function publish(
  pullRequestId: string,
  version: number,
  units: UnitSpec[],
) {
  const published = snapshot(pullRequestId, version, hoursAgo(10 - version));
  await db.insert(reviewSnapshots).values(published);
  const listed = await insertUnits(
    units.map((unit, reviewOrder) => {
      const code = `${pullRequestId}:${unit.key}:${unit.semanticHash}`;
      const id = versionOfCode.get(code) ?? randomUUID();
      versionOfCode.set(code, id);
      return {
        id,
        snapshotId: published.id,
        stableKey: unit.key,
        path: "src/history.ts",
        language: "typescript",
        kind: "function" as const,
        name: unit.key,
        startLine: reviewOrder * 10 + 1,
        endLine: reviewOrder * 10 + 5,
        contentHash: unit.semanticHash,
        semanticHash: unit.semanticHash,
        reviewOrder,
        requiresReReview: unit.requiresReReview ?? false,
      };
    }),
  );
  const idByKey = new Map(listed.map(({ id, stableKey }) => [stableKey, id]));
  // A reviewer holds one active sign-off on any code, so signing off code
  // signed off before keeps the sign-off there is.
  for (const unit of units.filter(({ signedOff }) => signedOff)) {
    const [active] = await db
      .select({ id: signOffs.id })
      .from(signOffs)
      .where(
        and(
          eq(signOffs.pullRequestId, pullRequestId),
          eq(signOffs.userId, fixture.userId),
          eq(signOffs.stableKey, unit.key),
          eq(signOffs.semanticHash, unit.semanticHash),
          isNull(signOffs.invalidatedAt),
        ),
      );
    if (active) continue;
    await insertSignOffs([
      {
        unitId: idByKey.get(unit.key) as string,
        userId: fixture.userId,
        signedOffAt: hoursAgo(10 - version),
      },
    ]);
  }
  return { snapshotId: published.id, idByKey };
}

/** Reads every review state the reader and the workspace derive from history. */
async function reviewStates(pullRequestId: string, snapshotId: string) {
  const workspace = await createCallerFactory(reviewRouter)({
    db,
    auth: { userId: fixture.userId, has: () => true },
    headers: new Headers(),
  }).workspace({ pullRequestId });
  return {
    index: await readerIndex(db, fixture.userId, pullRequestId),
    file: (
      await readerFile(db, fixture.userId, {
        pullRequestId,
        snapshotId,
        path: "src/history.ts",
      })
    ).units.map(
      ({
        name,
        status,
        signOffOrigin,
        revisionState,
        changedSinceSignOff,
      }) => ({
        name,
        status,
        signOffOrigin,
        revisionState,
        changedSinceSignOff,
      }),
    ),
    workspace: workspace.units.map(
      ({
        stableKey,
        status,
        signOffOrigin,
        revisionState,
        changedSinceSignOff,
      }) => ({
        stableKey,
        status,
        signOffOrigin,
        revisionState,
        changedSinceSignOff,
      }),
    ),
    previousSnapshotId: workspace.previousSnapshot?.id ?? null,
  };
}

describe("history-preserving retention", () => {
  it("plans a pull request with many large revisions from one snapshot at a time", {
    timeout: 60_000,
  }, async () => {
    const repositoryId = randomUUID();
    await db.insert(repositories).values(repository(repositoryId, 5));
    const pullRequestId = randomUUID();
    await db
      .insert(pullRequests)
      .values(pullRequest(pullRequestId, 151, repositoryId));
    const revisions = 150;
    const units = 300;
    await db.execute(sql`
      insert into open_review_duck_review_snapshot (id, "pullRequestId", "headSha", "baseSha", version, "createdAt", "unitStorage")
      select md5(${pullRequestId} || v)::uuid, ${pullRequestId}, repeat('a', 40), repeat('b', 40), v,
        now() - (${revisions} - v) * interval '10 minutes', ${PUBLISHED_UNIT_STORAGE}
      from generate_series(1, ${revisions}) v`);
    // Every revision lists the same large file of unchanged units.
    await db.execute(sql`
      insert into open_review_duck_review_unit_version (id, "pullRequestId", "payloadDigest", "analysisVersion", "stableKey", path, language, kind, name, "startLine", "endLine", "startByte", "endByte", "contentHash", "semanticHash", "changeType", complexity, "changedLineCount")
      select md5(${pullRequestId} || '-' || g)::uuid, ${pullRequestId}, decode(md5(${pullRequestId} || '-' || g), 'hex'), 1,
        'key-' || g, 'src/large.ts', 'typescript', 'function', 'unit' || g, 1, 2, 0, 1, md5(g::text), md5(g::text), 'modified', 1, 1
      from generate_series(0, ${units - 1}) g`);
    await db.execute(sql`
      insert into open_review_duck_snapshot_file ("snapshotId", path, language, "changeType", "unitIds", "unitReviewOrders", "unitDepths", "unitFlags")
      select md5(${pullRequestId} || v)::uuid, 'src/large.ts', 'typescript', 'modified',
        array(select md5(${pullRequestId} || '-' || g)::uuid from generate_series(0, ${units - 1}) g order by g),
        array(select g from generate_series(0, ${units - 1}) g order by g),
        array_fill(0, array[${units}::int]), array_fill(0::smallint, array[${units}::int])
      from generate_series(1, ${revisions}) v`);
    await db.execute(
      sql`analyze open_review_duck_review_unit_version, open_review_duck_snapshot_file`,
    );

    const transaction = db.transaction.bind(db);
    const durations: number[] = [];
    vi.spyOn(db, "transaction").mockImplementation((async (
      ...args: Parameters<typeof db.transaction>
    ) => {
      const started = performance.now();
      try {
        return await transaction(...args);
      } finally {
        durations.push(performance.now() - started);
      }
    }) as typeof db.transaction);
    const { deleted } = await pruneExpiredReviewSnapshots(
      db,
      repositoryId,
      Date.now() + 3_000,
    );

    expect(deleted).toBeGreaterThan(0);
    // The plan and the decision under the lock each read one revision.
    const [planned, retired] = durations;
    expect(planned).toBeLessThan(1_000);
    expect(retired).toBeLessThan(1_000);
    // Oldest first: the deadline may stop the next deletion half done.
    const versions = await survivingVersions(pullRequestId);
    expect(versions.map(Math.abs)[0]).toBe(deleted + 1);
    expect(versions.at(-1)).toBe(revisions);
  });

  it("keeps review states while deleting the snapshots they were written on", async () => {
    const pullRequestId = randomUUID();
    await db
      .insert(pullRequests)
      .values(pullRequest(pullRequestId, 201, fixture.historyRepositoryId));
    // alpha: signed on v1, changed on v2 and again on v5, so v5 asks whether
    //        it changed since the reviewer's sign-off.
    // beta:  signed on v2 and carried unchanged into the newest snapshot.
    // gamma: signed on v3, changed on v4, unchanged on v5; a later revision
    //        that changes it again still compares with the v3 sign-off.
    // delta: commented on v2 only.
    await publish(pullRequestId, 1, [
      { key: "alpha", semanticHash: "a1", signedOff: true },
      { key: "beta", semanticHash: "b1" },
      { key: "gamma", semanticHash: "g1" },
    ]);
    const v2 = await publish(pullRequestId, 2, [
      { key: "alpha", semanticHash: "a2", requiresReReview: true },
      { key: "beta", semanticHash: "b1", signedOff: true },
      { key: "gamma", semanticHash: "g1" },
      { key: "delta", semanticHash: "d1" },
    ]);
    await publish(pullRequestId, 3, [
      { key: "alpha", semanticHash: "a2" },
      { key: "beta", semanticHash: "b1", signedOff: true },
      { key: "gamma", semanticHash: "g1", signedOff: true },
    ]);
    const v4 = await publish(pullRequestId, 4, [
      { key: "alpha", semanticHash: "a2" },
      { key: "beta", semanticHash: "b1", signedOff: true },
      { key: "gamma", semanticHash: "g2", requiresReReview: true },
    ]);
    const v5 = await publish(pullRequestId, 5, [
      { key: "alpha", semanticHash: "a3", requiresReReview: true },
      { key: "beta", semanticHash: "b1", signedOff: true },
      { key: "gamma", semanticHash: "g2" },
      { key: "epsilon", semanticHash: "e1" },
    ]);
    await db.insert(reviewComments).values({
      pullRequestId,
      path: "src/history.ts",
      unitVersionId: v2.idByKey.get("delta") as string,
      userId: fixture.userId,
      source: "user",
      body: "Why?",
      line: 1,
    });
    const before = await reviewStates(pullRequestId, v5.snapshotId);
    expect(
      before.workspace.find(({ stableKey }) => stableKey === "alpha"),
    ).toMatchObject({ status: "changed", changedSinceSignOff: true });

    await prunedCount(db, fixture.historyRepositoryId);

    // Sign-offs and comments name code by its pull request and keys, so
    // only the previous snapshot is kept beside the newest.
    expect(await survivingVersions(pullRequestId)).toEqual([4, 5]);
    expect(await reviewStates(pullRequestId, v5.snapshotId)).toEqual(before);
    expect(before.previousSnapshotId).toBe(v4.snapshotId);
    expect(
      await db
        .select({ body: reviewComments.body })
        .from(reviewComments)
        .where(eq(reviewComments.pullRequestId, pullRequestId)),
    ).toEqual([{ body: "Why?" }]);

    // A later revision that changes gamma again still finds the sign-off
    // written on v3.
    const v6 = await publish(pullRequestId, 6, [
      { key: "alpha", semanticHash: "a3" },
      { key: "beta", semanticHash: "b1", signedOff: true },
      { key: "gamma", semanticHash: "g3", requiresReReview: true },
      { key: "epsilon", semanticHash: "e1" },
    ]);
    await prunedCount(db, fixture.historyRepositoryId);
    expect(await survivingVersions(pullRequestId)).toEqual([5, 6]);
    const after = await reviewStates(pullRequestId, v6.snapshotId);
    expect(
      after.workspace.find(({ stableKey }) => stableKey === "gamma"),
    ).toMatchObject({ status: "changed", changedSinceSignOff: true });
  });

  it("keeps a snapshot an AI run belongs to", async () => {
    const pullRequestId = randomUUID();
    await db
      .insert(pullRequests)
      .values(pullRequest(pullRequestId, 202, fixture.historyRepositoryId));
    const units = [{ key: "alpha", semanticHash: "a1" }];
    const v1 = await publish(pullRequestId, 1, units);
    const v2 = await publish(pullRequestId, 2, units);
    await publish(pullRequestId, 3, units);
    await publish(pullRequestId, 4, units);
    const root = await runAiOn(pullRequestId, v1.snapshotId);
    // A child agent of that run on v2 belongs to the run, not to v2.
    await db.insert(aiJobs).values({
      workspaceId: fixture.workspaceId,
      pullRequestId,
      snapshotId: v2.snapshotId,
      userId: fixture.userId,
      kind: "review_file",
      parentJobId: root,
    });

    await prunedCount(db, fixture.historyRepositoryId);

    expect(await survivingVersions(pullRequestId)).toEqual([1, 3, 4]);
  });

  it("looks for unneeded snapshots inside both limits only after a recent publication", async () => {
    const pullRequestId = randomUUID();
    await db
      .insert(pullRequests)
      .values(pullRequest(pullRequestId, 203, fixture.historyRepositoryId));
    const units = [{ key: "alpha", semanticHash: "a1" }];
    await publish(pullRequestId, 1, units);
    await publish(pullRequestId, 2, units);
    const v3 = await publish(pullRequestId, 3, units);
    await db
      .update(reviewSnapshots)
      .set({ createdAt: sql`${reviewSnapshots.createdAt} - interval '3 days'` })
      .where(eq(reviewSnapshots.pullRequestId, pullRequestId));

    // Every snapshot is inside both limits and nothing was published for
    // days, so the sweep does not plan this pull request at all.
    await prunedCount(db, fixture.historyRepositoryId);
    expect(await survivingVersions(pullRequestId)).toEqual([1, 2, 3]);

    await db
      .update(reviewSnapshots)
      .set({ createdAt: new Date() })
      .where(eq(reviewSnapshots.id, v3.snapshotId));
    await prunedCount(db, fixture.historyRepositoryId);
    expect(await survivingVersions(pullRequestId)).toEqual([2, 3]);
  });

  it("keeps a snapshot that gains review history while the sweep waits for the lock", async () => {
    const repositoryId = randomUUID();
    await db.insert(repositories).values(repository(repositoryId, 5));
    const pullRequestId = randomUUID();
    await db
      .insert(pullRequests)
      .values(pullRequest(pullRequestId, 204, repositoryId));
    const units = [{ key: "alpha", semanticHash: "a1" }];
    const v1 = await publish(pullRequestId, 1, units);
    await publish(pullRequestId, 2, units);
    await publish(pullRequestId, 3, units);
    await publish(pullRequestId, 4, units);

    let releaseLock!: () => void;
    const lockReleased = new Promise<void>((resolve) => {
      releaseLock = resolve;
    });
    let lockHeld!: () => void;
    const holding = new Promise<void>((resolve) => {
      lockHeld = resolve;
    });
    // A synchronization or sign-off holds the publication lock.
    const contender = db.transaction(async (tx) => {
      await tx.execute(
        sql`select pg_advisory_xact_lock(hashtext(${`${repositoryId}:204`}))`,
      );
      lockHeld();
      await lockReleased;
    });
    await holding;
    try {
      const sweep = prunedCount(db, repositoryId);
      // The sweep planned v1 without the lock and now waits to retire it.
      await expect
        .poll(async () => {
          const { rows } = await db.execute<{ waiting: number }>(
            sql`select count(*)::int as waiting from pg_locks where locktype = 'advisory' and not granted`,
          );
          return rows[0]?.waiting;
        })
        .toBeGreaterThan(0);
      await runAiOn(pullRequestId, v1.snapshotId);
      releaseLock();
      expect(await sweep).toBe(1);
    } finally {
      releaseLock();
      await contender;
    }
    // The AI run changed what v1 was judged on, so the sweep planned again
    // and deleted v2 instead.
    expect(await survivingVersions(pullRequestId)).toEqual([1, 3, 4]);
  });
});

/** Seeds a pull request of four snapshots in its own repository allowing five. */
async function seedLockedPullRequest(
  number: number,
  versions: (version: number) => UnitSpec[],
) {
  const repositoryId = randomUUID();
  await db.insert(repositories).values(repository(repositoryId, 5));
  const pullRequestId = randomUUID();
  await db
    .insert(pullRequests)
    .values(pullRequest(pullRequestId, number, repositoryId));
  const snapshots = [];
  for (const version of [1, 2, 3, 4]) {
    snapshots.push(await publish(pullRequestId, version, versions(version)));
  }
  return { repositoryId, pullRequestId, snapshots };
}

/** Holds a lock in its own transaction until released. */
async function holdLock(lock: (tx: Transaction) => Promise<unknown>) {
  let release!: () => void;
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  let held!: () => void;
  const holding = new Promise<void>((resolve) => {
    held = resolve;
  });
  const transaction = db.transaction(async (tx) => {
    await lock(tx);
    held();
    await released;
  });
  await holding;
  return {
    release: async () => {
      release();
      await transaction;
    },
  };
}

/** Waits until some session waits for a lock another one holds. */
async function someoneWaits() {
  await expect
    .poll(async () => {
      const { rows } = await db.execute<{ waiting: number }>(
        sql`select count(*)::int as waiting from pg_locks where not granted`,
      );
      return rows[0]?.waiting;
    })
    .toBeGreaterThan(0);
}

describe("concurrent retention", () => {
  it("keeps a snapshot an AI run starts on while the sweep retires it", async () => {
    const { repositoryId, pullRequestId, snapshots } =
      await seedLockedPullRequest(205, () => [
        { key: "alpha", semanticHash: "a1" },
      ]);
    const snapshotId = snapshots[0]?.snapshotId as string;
    // An AI run holds v1 published and has not been written yet when the
    // sweep, which planned v1 without any lock, tries to retire it.
    let release!: () => void;
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    let held!: () => void;
    const holding = new Promise<void>((resolve) => {
      held = resolve;
    });
    const run = db.transaction(async (tx) => {
      await holdPublishedSnapshots(tx, [snapshotId]);
      held();
      await released;
      await runAiOn(pullRequestId, snapshotId, tx);
    });
    await holding;
    const sweep = prunedCount(db, repositoryId);
    await someoneWaits();
    release();
    await run;

    expect(await sweep).toBe(1);
    expect(await survivingVersions(pullRequestId)).toEqual([1, 3, 4]);
    expect(
      await db
        .select({ id: aiJobs.id })
        .from(aiJobs)
        .where(eq(aiJobs.snapshotId, snapshotId)),
    ).toHaveLength(1);
  });

  it("deletes a snapshot that became unnecessary while it deleted another", async () => {
    // An AI run on v2 keeps it when the sweep plans, so only v1 can go.
    const { repositoryId, pullRequestId, snapshots } =
      await seedLockedPullRequest(209, () => [
        { key: "alpha", semanticHash: "a1" },
      ]);
    const runOnV2 = await runAiOn(
      pullRequestId,
      snapshots[1]?.snapshotId as string,
    );
    const transaction = db.transaction.bind(db);
    let calls = 0;
    vi.spyOn(db, "transaction").mockImplementation((async (
      ...args: Parameters<typeof db.transaction>
    ) => {
      calls += 1;
      // After v1 is planned and retired, its first deletion step runs. The
      // run on v2 is removed before it, so v2 is no longer needed.
      if (calls === 3) {
        await db.delete(aiJobs).where(eq(aiJobs.id, runOnV2));
      }
      return transaction(...args);
    }) as typeof db.transaction);

    expect(await pruneExpiredReviewSnapshots(db, repositoryId)).toEqual({
      deleted: 2,
      more: false,
    });
    expect(await survivingVersions(pullRequestId)).toEqual([3, 4]);
  });

  it("leaves a snapshot to the sweep already deleting it", async () => {
    const { repositoryId, pullRequestId, snapshots } =
      await seedLockedPullRequest(207, () => [
        { key: "alpha", semanticHash: "a1" },
      ]);
    const [first] = snapshots;
    if (!first) throw new Error("The fixture snapshot is missing");
    await db.transaction((tx) => retireSnapshot(tx, first.snapshotId));
    const other = await holdLock((tx) =>
      tx.execute(
        sql`select pg_advisory_xact_lock(hashtext(${`snapshot-deletion:${first.snapshotId}`}))`,
      ),
    );
    try {
      expect(await prunedCount(db, repositoryId)).toBe(0);
      expect(await survivingVersions(pullRequestId)).toEqual([-1, 2, 3, 4]);
    } finally {
      await other.release();
    }
    expect(await prunedCount(db, repositoryId)).toBe(2);
    expect(await survivingVersions(pullRequestId)).toEqual([3, 4]);
  });

  it("stops cleanly at the statement limit well before the client gives up", {
    timeout: 40_000,
  }, async () => {
    const { repositoryId, pullRequestId } = await seedLockedPullRequest(
      208,
      () => [{ key: "alpha", semanticHash: "a1" }],
    );
    const publication = await holdLock((tx) =>
      tx.execute(
        sql`select pg_advisory_xact_lock(hashtext(${`${repositoryId}:208`}))`,
      ),
    );
    try {
      const started = Date.now();
      expect(await prunedCount(db, repositoryId, Date.now() + 60_000)).toBe(0);
      // The lock wait is cancelled at the statement limit, not by the
      // client's twenty-second query timeout or the minute-long deadline.
      expect(Date.now() - started).toBeLessThan(19_000);
    } finally {
      await publication.release();
    }
    expect(await survivingVersions(pullRequestId)).toEqual([1, 2, 3, 4]);
  });

  it("has the indexes job deletion reaches findings and items through", async () => {
    const { rows } = await db.execute<{ indexname: string }>(
      sql`select indexname from pg_indexes where indexname in ('ai_review_item_child_job_idx', 'ai_review_finding_merged_idx') order by indexname`,
    );
    expect(rows.map(({ indexname }) => indexname)).toEqual([
      "ai_review_finding_merged_idx",
      "ai_review_item_child_job_idx",
    ]);
  });
});

/**
 * Makes every delete from a table fail as a statement timeout once it removes
 * more than `limit` rows matching `matching`, a condition on the deleted row
 * `o`. Returns a function that removes the trigger again.
 */
async function timeOutLargeDeletes(
  table: string,
  matching: string,
  limit: number,
) {
  const name = `retention_test_${randomUUID().replaceAll("-", "")}`;
  await db.execute(
    sql.raw(`
      create function ${name}() returns trigger language plpgsql as $$
      begin
        if (select count(*) from old_rows o where ${matching}) > ${limit} then
          raise exception 'canceling statement due to statement timeout'
            using errcode = '57014';
        end if;
        return null;
      end $$`),
  );
  await db.execute(
    sql.raw(
      `create trigger ${name} after delete on ${table} referencing old table as old_rows for each statement execute function ${name}()`,
    ),
  );
  return async () => {
    await db.execute(sql.raw(`drop trigger ${name} on ${table}`));
    await db.execute(sql.raw(`drop function ${name}()`));
  };
}

/**
 * Makes every delete from a table take `milliseconds` per removed row
 * matching `matching`, a condition on the deleted row `o`. Returns a function
 * that removes the trigger again.
 */
async function slowDeletes(
  table: string,
  matching: string,
  milliseconds: number,
) {
  const name = `retention_test_${randomUUID().replaceAll("-", "")}`;
  await db.execute(
    sql.raw(`
      create function ${name}() returns trigger language plpgsql as $$
      begin
        perform pg_sleep((select count(*) from old_rows o where ${matching}) * ${milliseconds} / 1000.0);
        return null;
      end $$`),
  );
  await db.execute(
    sql.raw(
      `create trigger ${name} after delete on ${table} referencing old table as old_rows for each statement execute function ${name}()`,
    ),
  );
  return async () => {
    await db.execute(sql.raw(`drop trigger ${name} on ${table}`));
    await db.execute(sql.raw(`drop function ${name}()`));
  };
}

/** Seeds a heavy retired snapshot and a twin deleted by cascade to compare with. */
async function seedRetiredTwins(numbers: [number, number]) {
  const repositoryId = randomUUID();
  await db.insert(repositories).values(repository(repositoryId, 5));
  const cascaded = await seedPrunablePullRequest(numbers[0], repositoryId);
  const bulk = await seedPrunablePullRequest(numbers[1], repositoryId);
  await cascadeDelete(cascaded);
  await db.transaction((tx) => retireSnapshot(tx, bulk.oldSnapshotId));
  return { repositoryId, cascaded, bulk };
}

/** A condition on a deleted concept row `o` that it belongs to a snapshot. */
const conceptOfSnapshot = (snapshotId: string) =>
  `o."layoutId" in (select id from open_review_duck_review_concept_layout where "snapshotId" = '${snapshotId}')`;

describe("adaptive deletion batches", () => {
  it("halves a step that times out and still finishes the snapshot", {
    timeout: 120_000,
  }, async () => {
    const { repositoryId, cascaded, bulk } = await seedRetiredTwins([301, 302]);
    const restore = [
      await timeOutLargeDeletes(
        "open_review_duck_review_concept",
        conceptOfSnapshot(bulk.oldSnapshotId),
        40,
      ),
      await timeOutLargeDeletes(
        "open_review_duck_review_concept_dependency",
        conceptOfSnapshot(bulk.oldSnapshotId),
        200,
      ),
      await timeOutLargeDeletes(
        "open_review_duck_snapshot_file",
        `o."snapshotId" = '${bulk.oldSnapshotId}'`,
        30,
      ),
      await timeOutLargeDeletes(
        "open_review_duck_review_unit_version",
        `o."pullRequestId" = '${bulk.pullRequestId}'`,
        300,
      ),
    ];
    try {
      expect(await prunedCount(db, repositoryId, Date.now() + 100_000)).toBe(1);
    } finally {
      for (const remove of restore) await remove();
    }

    expect(snapshotDeletionBatchSize("concepts")).toBeLessThanOrEqual(40);
    expect(snapshotDeletionBatchSize("conceptEdges")).toBeLessThanOrEqual(200);
    expect(snapshotDeletionBatchSize("files")).toBeLessThanOrEqual(30);
    expect(snapshotDeletionBatchSize("unitVersions")).toBeLessThanOrEqual(300);
    expect(await snapshotGraph(bulk.pullRequestId)).toEqual(
      await snapshotGraph(cascaded.pullRequestId),
    );
  });

  it("moves on to other pull requests when a step times out at its smallest batch", async () => {
    const repositoryId = randomUUID();
    await db.insert(repositories).values(repository(repositoryId, 5));
    const stuck = randomUUID();
    const other = randomUUID();
    await db
      .insert(pullRequests)
      .values([
        pullRequest(stuck, 311, repositoryId),
        pullRequest(other, 312, repositoryId),
      ]);
    const units = [{ key: "alpha", semanticHash: "a1" }];
    const [stuckOld] = [
      await publish(stuck, 1, units),
      await publish(stuck, 2, units),
    ];
    const [otherOld] = [
      await publish(other, 1, units),
      await publish(other, 2, units),
    ];
    if (!stuckOld || !otherOld) throw new Error("The fixture is missing");
    // The stuck pull request published last, so its turn comes first.
    await db
      .update(reviewSnapshots)
      .set({ createdAt: hoursAgo(1) })
      .where(
        and(
          eq(reviewSnapshots.pullRequestId, stuck),
          eq(reviewSnapshots.version, 2),
        ),
      );
    for (const { snapshotId } of [stuckOld, otherOld]) {
      await db.transaction((tx) => retireSnapshot(tx, snapshotId));
    }
    const restore = await timeOutLargeDeletes(
      "open_review_duck_snapshot_file",
      `o."snapshotId" = '${stuckOld.snapshotId}'`,
      0,
    );
    try {
      const started = Date.now();
      expect(await prunedCount(db, repositoryId, Date.now() + 60_000)).toBe(1);
      expect(Date.now() - started).toBeLessThan(10_000);
      expect(await survivingVersions(stuck)).toEqual([-1, 2]);
      expect(await survivingVersions(other)).toEqual([2]);
    } finally {
      await restore();
    }
    expect(await prunedCount(db, repositoryId)).toBe(1);
    expect(await survivingVersions(stuck)).toEqual([2]);
  });

  it("leaves unit versions to a later sweep while their pull request publishes", async () => {
    const repositoryId = randomUUID();
    await db.insert(repositories).values(repository(repositoryId, 5));
    const publishing = pullRequest(randomUUID(), 321, repositoryId);
    await db.insert(pullRequests).values(publishing);
    // The newer snapshot changes the unit, so only the old one lists the
    // version it had.
    const old = await publish(publishing.id, 1, [
      { key: "alpha", semanticHash: "a1" },
    ]);
    await publish(publishing.id, 2, [{ key: "alpha", semanticHash: "a2" }]);
    const versionId = old.idByKey.get("alpha") as string;
    await db.transaction((tx) => retireSnapshot(tx, old.snapshotId));
    /** Reports whether the version is still stored. */
    const versionKept = async () =>
      (
        await db
          .select({ id: reviewUnitVersions.id })
          .from(reviewUnitVersions)
          .where(eq(reviewUnitVersions.id, versionId))
      ).length === 1;

    // A publication of the pull request holds its lock throughout.
    const released = Promise.withResolvers<void>();
    const held = Promise.withResolvers<void>();
    const publication = db.transaction(async (tx) => {
      await lockSnapshotPublication(tx, snapshotPublicationLockKey(publishing));
      held.resolve();
      await released.promise;
    });
    await held.promise;
    const warn = vi.spyOn(console, "warn");
    try {
      const started = Date.now();
      expect(
        await pruneExpiredReviewSnapshots(
          db,
          repositoryId,
          Date.now() + 60_000,
          { deletionStatementMilliseconds: 2_000 },
        ),
      ).toEqual({ deleted: 1, more: true });
      // The step neither waited for the lock nor counted as a slow batch.
      expect(Date.now() - started).toBeLessThan(2_000);
      expect(snapshotDeletionBatchSize("unitVersions")).toBe(1_000);
      expect(warn).not.toHaveBeenCalled();
      expect(await survivingVersions(publishing.id)).toEqual([2]);
      expect(await versionKept()).toBe(true);

      // The sweep of unlisted versions leaves the pull request too.
      await db
        .update(reviewUnitVersions)
        .set({ createdAt: daysAgo(2) })
        .where(eq(reviewUnitVersions.id, versionId));
      const sweep = await pruneUnlistedUnitVersions(db, Date.now() + 60_000);
      expect(sweep.more).toBe(true);
      expect(await versionKept()).toBe(true);
      expect(warn).not.toHaveBeenCalled();
    } finally {
      released.resolve();
      await publication;
    }
    await pruneUnlistedUnitVersions(db, Date.now() + 60_000);
    expect(await versionKept()).toBe(false);
  });

  it("counts a snapshot whose row it removed when the deadline stops it before the unit versions", async () => {
    const repositoryId = randomUUID();
    await db.insert(repositories).values(repository(repositoryId, 5));
    const pullRequestId = randomUUID();
    await db
      .insert(pullRequests)
      .values(pullRequest(pullRequestId, 341, repositoryId));
    const old = await publish(pullRequestId, 1, [
      { key: "alpha", semanticHash: "a1" },
    ]);
    await publish(pullRequestId, 2, [{ key: "alpha", semanticHash: "a2" }]);
    await db.transaction((tx) => retireSnapshot(tx, old.snapshotId));

    // The deadline passes as soon as a step has removed the snapshot row.
    const now = Date.now.bind(Date);
    let late = false;
    const transaction = db.transaction.bind(db);
    vi.spyOn(db, "transaction").mockImplementation((async (
      ...args: Parameters<typeof db.transaction>
    ) => {
      const result = await transaction(...args);
      if (!(await snapshotStored(old.snapshotId))) late = true;
      return result;
    }) as typeof db.transaction);
    vi.spyOn(Date, "now").mockImplementation(
      () => now() + (late ? 3_600_000 : 0),
    );

    const sweep = await pruneExpiredReviewSnapshots(
      db,
      repositoryId,
      now() + 60_000,
    );
    vi.restoreAllMocks();

    expect(await survivingVersions(pullRequestId)).toEqual([2]);
    expect(sweep).toEqual({ deleted: 1, more: true });
  });

  it("keeps the longer limit for steps that cannot shrink", async () => {
    const repositoryId = randomUUID();
    await db.insert(repositories).values(repository(repositoryId, 5));
    const pullRequestId = randomUUID();
    await db
      .insert(pullRequests)
      .values(pullRequest(pullRequestId, 331, repositoryId));
    const units = [{ key: "alpha", semanticHash: "a1" }];
    const old = await publish(pullRequestId, 1, units);
    await publish(pullRequestId, 2, units);
    await db.transaction((tx) => retireSnapshot(tx, old.snapshotId));
    // Deleting the snapshot row is one statement however the batches shrink,
    // and here it takes longer than the batched steps' limit.
    const restore = await slowDeletes(
      "open_review_duck_review_snapshot",
      `o.id = '${old.snapshotId}'`,
      300,
    );
    try {
      expect(
        await prunedCount(db, repositoryId, Date.now() + 60_000, {
          deletionStatementMilliseconds: 100,
        }),
      ).toBe(1);
    } finally {
      await restore();
    }
    expect(await survivingVersions(pullRequestId)).toEqual([2]);
  });

  it("deletes a large snapshot under a low statement limit", {
    timeout: 120_000,
  }, async () => {
    const { repositoryId, cascaded, bulk } = await seedRetiredTwins([321, 322]);
    // Every concept or file deleted costs time, so a statement deleting more
    // than about 80 concepts or 120 files runs into the 250 ms limit, which
    // the batches reach as they grow.
    const restore = [
      await slowDeletes(
        "open_review_duck_review_concept",
        conceptOfSnapshot(bulk.oldSnapshotId),
        3,
      ),
      await slowDeletes(
        "open_review_duck_snapshot_file",
        `o."snapshotId" = '${bulk.oldSnapshotId}'`,
        2,
      ),
    ];
    try {
      expect(
        await prunedCount(db, repositoryId, Date.now() + 100_000, {
          deletionStatementMilliseconds: 250,
        }),
      ).toBe(1);
    } finally {
      for (const remove of restore) await remove();
    }

    expect(snapshotDeletionBatchSize("concepts")).toBeLessThanOrEqual(100);
    expect(snapshotDeletionBatchSize("files")).toBeLessThanOrEqual(100);
    expect(await snapshotGraph(bulk.pullRequestId)).toEqual(
      await snapshotGraph(cascaded.pullRequestId),
    );
  });
});

describe("retired snapshots", () => {
  it("are skipped by every read of an older revision and refuse new review state", async () => {
    const pullRequestId = randomUUID();
    await db
      .insert(pullRequests)
      .values(pullRequest(pullRequestId, 301, fixture.historyRepositoryId));
    const v1 = await publish(pullRequestId, 1, [
      { key: "alpha", semanticHash: "a1" },
    ]);
    const v2 = await publish(pullRequestId, 2, [
      { key: "alpha", semanticHash: "a2", requiresReReview: true },
    ]);
    const v3 = await publish(pullRequestId, 3, [
      { key: "alpha", semanticHash: "a3", requiresReReview: true },
    ]);
    await db.transaction((tx) => retireSnapshot(tx, v2.snapshotId));

    const states = await reviewStates(pullRequestId, v3.snapshotId);
    expect(states.previousSnapshotId).toBe(v1.snapshotId);
    expect(states.index.snapshot?.id).toBe(v3.snapshotId);

    // A reviewer whose page still shows v2 cannot sign off its units, and
    // nothing can hold v2 published for a new write.
    const caller = createCallerFactory(reviewRouter)({
      db,
      auth: { userId: fixture.userId, has: () => true },
      headers: new Headers(),
    });
    const retiredUnitId = v2.idByKey.get("alpha") as string;
    await expect(
      caller.signOff({ unitId: retiredUnitId, durationSeconds: 5 }),
    ).rejects.toMatchObject({
      code: "CONFLICT",
      message: RETIRED_SNAPSHOT_MESSAGE,
    });
    await expect(
      db.transaction((tx) => holdPublishedSnapshots(tx, [v2.snapshotId])),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    await expect(
      db.transaction((tx) => holdPublishedSnapshots(tx, [v3.snapshotId])),
    ).resolves.toBeUndefined();
    expect(
      await db
        .select({ id: signOffs.id })
        .from(signOffs)
        .where(eq(signOffs.unitVersionId, retiredUnitId)),
    ).toEqual([]);
  });
});
