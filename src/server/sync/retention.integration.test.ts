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
  reviewUnits,
  reviewUnitVersions,
  signOffs,
  snapshotFiles,
  users,
  workspaceMembers,
  workspaces,
} from "@/drizzle/schema";
import { reviewRouter } from "~/server/api/routers/review";
import { createCallerFactory } from "~/server/api/trpc";
import { db } from "~/server/db";

type Transaction = Parameters<Parameters<(typeof db)["transaction"]>[0]>[0];

import {
  holdPublishedUnits,
  RETIRED_SNAPSHOT_MESSAGE,
} from "~/server/review/published-snapshots";
import { readerFile, readerIndex } from "~/server/review/reader";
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

/** Seeds one heavy snapshot: files, units, edges, concepts and every per-unit record. */
async function seedHeavySnapshot(input: {
  workspaceId: string;
  pullRequestId: string;
  snapshotId: string;
  units: number;
  files: number;
  concepts: number;
}) {
  const { snapshotId, units, files, concepts } = input;
  await db.execute(sql`
    insert into open_review_duck_snapshot_file (id, "snapshotId", path, language, "changeType")
    select md5(${snapshotId} || 'file' || g)::uuid, ${snapshotId}, 'src/file-' || g || '.ts', 'typescript', 'modified'
    from generate_series(0, ${files - 1}) g`);
  await db.execute(sql`
    insert into open_review_duck_review_unit (id, "snapshotId", "snapshotFileId", "stableKey", path, language, kind, name, "startLine", "endLine", "contentHash", "semanticHash", "reviewOrder")
    select md5(${snapshotId} || 'unit' || g)::uuid, ${snapshotId}, md5(${snapshotId} || 'file' || (g % ${files}))::uuid,
      'key-' || g, 'src/file-' || (g % ${files}) || '.ts', 'typescript',
      (case when g % 8 = 0 then 'file' else 'function' end)::symbol_kind, 'unit' || g, 1, 2, md5(g::text), md5(g::text), g / 3
    from generate_series(0, ${units - 1}) g`);
  // Each unit depends on units in far-away batches, so edges cross every
  // batch boundary in both directions.
  await db.execute(sql`
    insert into open_review_duck_review_unit_dependency ("unitId", "dependencyId")
    select distinct md5(${snapshotId} || 'unit' || g)::uuid, md5(${snapshotId} || 'unit' || ((g * 7 + j * 1013) % ${units}))::uuid
    from generate_series(0, ${units - 1}) g cross join generate_series(1, 5) j
    where g <> (g * 7 + j * 1013) % ${units}`);
  for (const [layout, userId] of [
    ["baseline", null],
    ["personal", fixture.userId],
  ] as const) {
    await db.execute(sql`
      insert into open_review_duck_review_concept_layout (id, "snapshotId", "userId", source)
      values (md5(${snapshotId} || ${layout})::uuid, ${snapshotId}, ${userId}, 'deterministic')`);
    await db.execute(sql`
      insert into open_review_duck_review_concept (id, "layoutId", "stableKey", title, "reviewOrder", "changedLineCount", "fileCount")
      select md5(${snapshotId} || ${layout} || g)::uuid, md5(${snapshotId} || ${layout})::uuid, 'concept-' || g, 'Concept', g, 1, 1
      from generate_series(0, ${concepts - 1}) g`);
    await db.execute(sql`
      insert into open_review_duck_review_concept_member ("layoutId", "conceptId", "unitId", "snapshotId", "memberOrder")
      select md5(${snapshotId} || ${layout})::uuid, md5(${snapshotId} || ${layout} || (g % ${concepts}))::uuid, md5(${snapshotId} || 'unit' || g)::uuid, ${snapshotId}, g
      from generate_series(0, ${units - 1}) g where g % 8 <> 0`);
    await db.execute(sql`
      insert into open_review_duck_review_concept_dependency ("layoutId", "conceptId", "dependencyId")
      select distinct md5(${snapshotId} || ${layout})::uuid, md5(${snapshotId} || ${layout} || g)::uuid, md5(${snapshotId} || ${layout} || ((g * 31 + j * 977) % ${concepts}))::uuid
      from generate_series(0, ${concepts - 1}) g cross join generate_series(1, 2) j
      where g <> (g * 31 + j * 977) % ${concepts}`);
  }
  await db.execute(sql`
    insert into open_review_duck_sign_off ("unitId", "userId", "semanticHash", "pullRequestId", "stableKey")
    select unit.id, ${fixture.userId}, md5(${snapshotId} || g), snapshot."pullRequestId", unit."stableKey"
    from generate_series(1, ${units - 1}, 7) g
    join open_review_duck_review_unit unit on unit.id = md5(${snapshotId} || 'unit' || g)::uuid
    join open_review_duck_review_snapshot snapshot on snapshot.id = unit."snapshotId"`);
  await db.execute(sql`
    insert into open_review_duck_review_wait ("unitId", "userId", "pullRequestId", "stableKey", "contentHash")
    select unit.id, ${fixture.userId}, snapshot."pullRequestId", unit."stableKey", md5(${snapshotId} || g)
    from generate_series(2, ${units - 1}, 50) g
    join open_review_duck_review_unit unit on unit.id = md5(${snapshotId} || 'unit' || g)::uuid
    join open_review_duck_review_snapshot snapshot on snapshot.id = unit."snapshotId"`);
  await db.execute(sql`
    insert into open_review_duck_review_comment ("unitId", "userId", source, body, line)
    select md5(${snapshotId} || 'unit' || g)::uuid, ${fixture.userId}, 'user', 'Comment', 1
    from generate_series(3, ${units - 1}, 100) g`);
  /** Builds a top-level AI job on this snapshot. */
  const job = (kind: "review" | "explain", unitId: string | null) => ({
    id: randomUUID(),
    workspaceId: input.workspaceId,
    pullRequestId: input.pullRequestId,
    snapshotId,
    unitId,
    userId: fixture.userId,
    kind,
  });
  const review = job("review", null);
  const [explained] = await db
    .select({ id: reviewUnits.id })
    .from(reviewUnits)
    .where(eq(reviewUnits.snapshotId, snapshotId))
    .orderBy(asc(reviewUnits.reviewOrder))
    .limit(1);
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
    values (${childJobId}, ${input.workspaceId}, ${input.pullRequestId}, ${snapshotId}, ${fixture.userId}, 'review_file', ${review.id})`);
  await db.execute(sql`
    insert into open_review_duck_ai_review_item (id, "parentJobId", "childJobId", "workspaceId", path, "changeType", fingerprint)
    values (${itemId}, ${review.id}, ${childJobId}, ${input.workspaceId}, 'src/file-1.ts', 'modified', 'f1'),
      (${randomUUID()}, ${review.id}, null, ${input.workspaceId}, 'src/file-2.ts', 'modified', 'f2')`);
  await db.execute(sql`
    insert into open_review_duck_ai_review_finding (id, "itemId", "jobId", "workspaceId", severity, category, "encryptedContent", "unitId")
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
    values (${input.workspaceId}, ${review.id}, '2026-12', 'review', 1, ${input.pullRequestId})`);
  await db.execute(sql`
    insert into open_review_duck_review_session ("pullRequestId", "userId", "snapshotId")
    values (${input.pullRequestId}, ${fixture.userId}, ${snapshotId})`);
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
    insert into open_review_duck_ai_review_finding (id, "itemId", "jobId", "workspaceId", severity, category, "encryptedContent", "unitId")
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

/** Counts every row of a pull request's snapshot graph, table by table. */
async function snapshotGraph(pullRequestId: string) {
  const { rows } = await db.execute<Record<string, string>>(sql`
    with s as (select id from open_review_duck_review_snapshot where "pullRequestId" = ${pullRequestId}),
      u as (select id from open_review_duck_review_unit where "snapshotId" in (select id from s)),
      l as (select id from open_review_duck_review_concept_layout where "snapshotId" in (select id from s)),
      j as (select id from open_review_duck_ai_job where "pullRequestId" = ${pullRequestId})
    select
      (select count(*) from s) as snapshots,
      (select count(*) from open_review_duck_snapshot_file where "snapshotId" in (select id from s)) as files,
      (select count(*) from u) as units,
      (select count(*) from open_review_duck_review_unit_dependency where "unitId" in (select id from u) or "dependencyId" in (select id from u)) as dependencies,
      (select count(*) from l) as layouts,
      (select count(*) from open_review_duck_review_concept where "layoutId" in (select id from l)) as concepts,
      (select count(*) from open_review_duck_review_concept_member where "layoutId" in (select id from l)) as members,
      (select count(*) from open_review_duck_review_concept_dependency where "layoutId" in (select id from l)) as concept_dependencies,
      (select count(*) from open_review_duck_sign_off where "unitId" in (select id from u)) as sign_offs,
      (select count(*) from open_review_duck_review_wait where "unitId" in (select id from u)) as waits,
      (select count(*) from open_review_duck_review_comment where "unitId" in (select id from u)) as comments,
      (select count(*) from j) as jobs,
      (select count(*) from open_review_duck_ai_job_evidence where "jobId" in (select id from j)) as evidence,
      (select count(*) from open_review_duck_ai_review_finding where "jobId" in (select id from j)) as findings,
      (select count(*) from open_review_duck_ai_review_finding where "jobId" in (select id from j) and "unitId" is null) as unanchored_findings,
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

describe("deleteReviewSnapshot", () => {
  it("leaves exactly what the cascading delete leaves", async () => {
    const cascaded = await seedPrunablePullRequest(101);
    const bulk = await seedPrunablePullRequest(102);
    expect(await snapshotGraph(bulk.pullRequestId)).toEqual(
      await snapshotGraph(cascaded.pullRequestId),
    );

    await db
      .delete(reviewSnapshots)
      .where(eq(reviewSnapshots.id, cascaded.oldSnapshotId));
    let steps = 0;
    expect(
      await deleteReviewSnapshot((work) => {
        steps += 1;
        return db.transaction(work);
      }, bulk.oldSnapshotId),
    ).toBe(true);

    const remaining = await snapshotGraph(bulk.pullRequestId);
    expect(remaining).toEqual(await snapshotGraph(cascaded.pullRequestId));
    // Only the current snapshot's own rows survive: the old snapshot's AI
    // runs went with every record they kept, the current run lost the
    // evidence quoting the old snapshot, its finding there lost its anchor,
    // and the old run's usage stays on the books without its job.
    expect(remaining).toMatchObject({
      snapshots: "1",
      units: "40",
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
      sync_runs: "1",
      detached_sync_runs: "1",
    });
    // Units, concepts and files each took several bounded batches.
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

  it("leaves nothing for a unit's or the snapshot's referential actions to remove", async () => {
    const seeded = await seedPrunablePullRequest(106);
    await db.execute(sql`
      insert into open_review_duck_review_snapshot_dependency_graph ("snapshotId", "unitCount", "edgeCount", graph)
      values (${seeded.oldSnapshotId}, 1, 0, '\\x00'::bytea)`);
    const { rows: tables } = await db.execute<{ name: string }>(sql`
      select distinct conrelid::regclass::text as name from pg_constraint
      where contype = 'f' and confrelid in (
        'open_review_duck_review_unit'::regclass,
        'open_review_duck_review_snapshot'::regclass
      )`);
    // A referential action runs inside the client's delete of the unit or
    // snapshot, so a row of another table changed during that statement
    // was left to the action.
    const name = `retention_test_${randomUUID().replaceAll("-", "")}`;
    await db.execute(
      sql.raw(`
        create function ${name}() returns trigger language plpgsql as $$
        declare
          deleting text := substring(current_query() from '^[[:space:]]*delete from "?(open_review_duck_review_(?:unit|snapshot))"?[[:space:]]');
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
      const [signed] = await db
        .select({ unitId: signOffs.unitId })
        .from(signOffs)
        .innerJoin(reviewUnits, eq(reviewUnits.id, signOffs.unitId))
        .where(eq(reviewUnits.snapshotId, seeded.currentSnapshotId))
        .limit(1);
      if (!signed?.unitId) throw new Error("The fixture sign-off is missing");
      const signedUnitId = signed.unitId;
      // Deleting a signed-off unit directly leaves its sign-off to the
      // cascade, which the trigger reports.
      await expect(
        watched((tx) =>
          tx.delete(reviewUnits).where(eq(reviewUnits.id, signedUnitId)),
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
    await db
      .delete(reviewSnapshots)
      .where(eq(reviewSnapshots.id, cascaded.oldSnapshotId));

    for (let allowed = 1; ; allowed += 3) {
      let steps = 0;
      const removed = await deleteReviewSnapshot((work) => {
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
      if (removed) break;
    }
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

/** Publishes one snapshot of the history pull request with the given units. */
async function publish(
  pullRequestId: string,
  version: number,
  units: UnitSpec[],
) {
  const published = snapshot(pullRequestId, version, hoursAgo(10 - version));
  await db.insert(reviewSnapshots).values(published);
  const rows = await db
    .insert(reviewUnits)
    .values(
      units.map((unit, reviewOrder) => ({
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
      })),
    )
    .returning({ id: reviewUnits.id, stableKey: reviewUnits.stableKey });
  const idByKey = new Map(rows.map(({ id, stableKey }) => [stableKey, id]));
  const signed = units.filter(({ signedOff }) => signedOff);
  // A reviewer holds one active sign-off on any code, on the newest row
  // that has it: a sign-off on unchanged code moves onto the new row.
  for (const unit of signed) {
    const unitId = idByKey.get(unit.key) as string;
    const moved = await db
      .update(signOffs)
      .set({ unitId })
      .where(
        and(
          eq(signOffs.pullRequestId, pullRequestId),
          eq(signOffs.userId, fixture.userId),
          eq(signOffs.stableKey, unit.key),
          eq(signOffs.semanticHash, unit.semanticHash),
          isNull(signOffs.invalidatedAt),
        ),
      )
      .returning({ id: signOffs.id });
    if (moved.length > 0) continue;
    await db.insert(signOffs).values({
      unitId,
      pullRequestId,
      stableKey: unit.key,
      userId: fixture.userId,
      semanticHash: unit.semanticHash,
      signedOffAt: hoursAgo(10 - version),
    });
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
      insert into open_review_duck_review_snapshot (id, "pullRequestId", "headSha", "baseSha", version, "createdAt")
      select md5(${pullRequestId} || v)::uuid, ${pullRequestId}, repeat('a', 40), repeat('b', 40), v,
        now() - (${revisions} - v) * interval '10 minutes'
      from generate_series(1, ${revisions}) v`);
    await db.execute(sql`
      insert into open_review_duck_review_unit (id, "snapshotId", "stableKey", path, language, kind, name, "startLine", "endLine", "contentHash", "semanticHash", "reviewOrder")
      select md5(${pullRequestId} || v || '-' || g)::uuid, md5(${pullRequestId} || v)::uuid, 'key-' || g, 'src/large.ts', 'typescript', 'function', 'unit' || g, 1, 2, md5(g::text), md5(g::text), g
      from generate_series(1, ${revisions}) v cross join generate_series(0, ${units - 1}) g`);
    // Most units are signed off on every revision, each time on other code.
    await db.execute(sql`
      insert into open_review_duck_sign_off ("unitId", "userId", "semanticHash", "pullRequestId", "stableKey")
      select md5(${pullRequestId} || v || '-' || g)::uuid, ${fixture.userId}, md5(v || '-' || g), ${pullRequestId}, 'key-' || g
      from generate_series(1, ${revisions}) v cross join generate_series(0, ${units - 1}) g
      where g % 4 <> 0`);
    await db.execute(
      sql`analyze open_review_duck_review_unit, open_review_duck_sign_off`,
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

  it("keeps exactly the snapshots that review states read", async () => {
    const pullRequestId = randomUUID();
    await db
      .insert(pullRequests)
      .values(pullRequest(pullRequestId, 201, fixture.historyRepositoryId));
    // alpha: signed on v1, changed on v2 and again on v5, so v5 asks whether
    //        it changed since the reviewer's sign-off, which only v1 holds.
    // beta:  signed on v2 and carried unchanged into the newest snapshot.
    // gamma: signed on v3, changed on v4, unchanged on v5; only v3 can tell
    //        a later revision that changes it again.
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
      unitId: v2.idByKey.get("delta") as string,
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

    // v1 and v3 hold the only sign-offs on alpha and gamma, v2 a comment and
    // v4 is the previous snapshot; with the comment gone v2 would go too.
    expect(await survivingVersions(pullRequestId)).toEqual([1, 2, 3, 4, 5]);
    await db
      .delete(reviewComments)
      .where(eq(reviewComments.unitId, v2.idByKey.get("delta") as string));
    await prunedCount(db, fixture.historyRepositoryId);
    expect(await survivingVersions(pullRequestId)).toEqual([1, 3, 4, 5]);
    expect(await reviewStates(pullRequestId, v5.snapshotId)).toEqual(before);
    expect(before.previousSnapshotId).toBe(v4.snapshotId);

    // A later revision that changes gamma again still finds the sign-off v3
    // holds, and v1 stays for alpha while v4, now older than the previous
    // snapshot, holds nothing the newest does not repeat.
    const v6 = await publish(pullRequestId, 6, [
      { key: "alpha", semanticHash: "a3" },
      { key: "beta", semanticHash: "b1", signedOff: true },
      { key: "gamma", semanticHash: "g3", requiresReReview: true },
      { key: "epsilon", semanticHash: "e1" },
    ]);
    await prunedCount(db, fixture.historyRepositoryId);
    expect(await survivingVersions(pullRequestId)).toEqual([1, 3, 5, 6]);
    const after = await reviewStates(pullRequestId, v6.snapshotId);
    expect(
      after.workspace.find(({ stableKey }) => stableKey === "gamma"),
    ).toMatchObject({ status: "changed", changedSinceSignOff: true });
  });

  it("keeps no snapshot for its sign-offs once the newest has no rows", async () => {
    const pullRequestId = randomUUID();
    await db
      .insert(pullRequests)
      .values(pullRequest(pullRequestId, 260, fixture.historyRepositoryId));
    // alpha: signed on v1 and changed on v2, so v1 holds the only sign-off
    //        a reader of the newest snapshot's rows can find.
    await publish(pullRequestId, 1, [
      { key: "alpha", semanticHash: "a1", signedOff: true },
    ]);
    await publish(pullRequestId, 2, [
      { key: "alpha", semanticHash: "a2", requiresReReview: true },
    ]);
    await publish(pullRequestId, 3, [{ key: "alpha", semanticHash: "a2" }]);
    await prunedCount(db, fixture.historyRepositoryId);
    expect(await survivingVersions(pullRequestId)).toEqual([1, 2, 3]);

    // A newest snapshot stored as versions alone is read by code in every
    // mode, which finds the sign-off once retention detaches it.
    await db
      .insert(reviewSnapshots)
      .values({ ...snapshot(pullRequestId, 4, hoursAgo(6)), unitStorage: 3 });
    await prunedCount(db, fixture.historyRepositoryId);
    expect(await survivingVersions(pullRequestId)).toEqual([3, 4]);
    expect(
      await db
        .select({ unitId: signOffs.unitId })
        .from(signOffs)
        .where(
          and(
            eq(signOffs.pullRequestId, pullRequestId),
            isNull(signOffs.invalidatedAt),
          ),
        ),
    ).toEqual([{ unitId: null }]);
  });

  it("keeps a snapshot an AI run belongs to", async () => {
    const pullRequestId = randomUUID();
    await db
      .insert(pullRequests)
      .values(pullRequest(pullRequestId, 202, fixture.historyRepositoryId));
    const units = [{ key: "alpha", semanticHash: "a1" }];
    const v1 = await publish(pullRequestId, 1, units);
    await publish(pullRequestId, 2, units);
    await publish(pullRequestId, 3, units);
    await publish(pullRequestId, 4, units);
    await db.insert(aiJobs).values({
      workspaceId: fixture.workspaceId,
      pullRequestId,
      snapshotId: v1.snapshotId,
      userId: fixture.userId,
      kind: "review",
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
      await db.insert(reviewComments).values({
        unitId: v1.idByKey.get("alpha") as string,
        userId: fixture.userId,
        source: "user",
        body: "Still relevant",
        line: 1,
      });
      releaseLock();
      expect(await sweep).toBe(1);
    } finally {
      releaseLock();
      await contender;
    }
    // The comment changed what v1 was judged on, so the sweep planned again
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
  it("keeps a snapshot a comment holds while the sweep retires it", async () => {
    const { repositoryId, pullRequestId, snapshots } =
      await seedLockedPullRequest(205, () => [
        { key: "alpha", semanticHash: "a1" },
      ]);
    const unitId = snapshots[0]?.idByKey.get("alpha") as string;
    // A reviewer's comment holds v1 published and has not been written yet
    // when the sweep, which planned v1 without any lock, tries to retire it.
    let release!: () => void;
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    let held!: () => void;
    const holding = new Promise<void>((resolve) => {
      held = resolve;
    });
    const comment = db.transaction(async (tx) => {
      await holdPublishedUnits(tx, [unitId]);
      held();
      await released;
      await tx.insert(reviewComments).values({
        unitId,
        userId: fixture.userId,
        source: "user",
        body: "Written while the sweep waited",
        line: 1,
      });
    });
    await holding;
    const sweep = prunedCount(db, repositoryId);
    await someoneWaits();
    release();
    await comment;

    expect(await sweep).toBe(1);
    expect(await survivingVersions(pullRequestId)).toEqual([1, 3, 4]);
    expect(
      await db
        .select({ id: reviewComments.id })
        .from(reviewComments)
        .where(eq(reviewComments.unitId, unitId)),
    ).toHaveLength(1);
  });

  it("keeps a snapshot when a newer sign-off it depended on is withdrawn meanwhile", async () => {
    // alpha is signed on v1, changes and is signed again on v2, and changes
    // on v3, so v2 holds the sign-off the reader needs and v1 is not needed.
    const { repositoryId, pullRequestId, snapshots } =
      await seedLockedPullRequest(206, (version) => [
        version <= 2
          ? { key: "alpha", semanticHash: `a${version}`, signedOff: true }
          : {
              key: "alpha",
              semanticHash: `a${version}`,
              requiresReReview: true,
            },
      ]);
    const publication = await holdLock((tx) =>
      tx.execute(
        sql`select pg_advisory_xact_lock(hashtext(${`${repositoryId}:206`}))`,
      ),
    );
    let sweep: Promise<number>;
    try {
      sweep = prunedCount(db, repositoryId);
      await someoneWaits();
      // v2's sign-off is withdrawn while the sweep waits, so v1 now holds
      // the only active one; v1's own sign-offs did not change.
      await db
        .update(signOffs)
        .set({ invalidatedAt: new Date() })
        .where(
          eq(signOffs.unitId, snapshots[1]?.idByKey.get("alpha") as string),
        );
    } finally {
      await publication.release();
    }
    expect(await sweep).toBe(1);
    expect(await survivingVersions(pullRequestId)).toEqual([1, 3, 4]);
  });

  it("deletes a snapshot that became unnecessary while it deleted another", async () => {
    // alpha is signed on v1, changes and is signed again on v2, and changes
    // on v3, so v2 holds the sign-off the reader needs and only v1 can go
    // when the sweep plans.
    const { repositoryId, pullRequestId, snapshots } =
      await seedLockedPullRequest(209, (version) => [
        version <= 2
          ? { key: "alpha", semanticHash: `a${version}`, signedOff: true }
          : {
              key: "alpha",
              semanticHash: `a${version}`,
              requiresReReview: true,
            },
      ]);
    const signedOnV2 = snapshots[1]?.idByKey.get("alpha") as string;
    const transaction = db.transaction.bind(db);
    let calls = 0;
    vi.spyOn(db, "transaction").mockImplementation((async (
      ...args: Parameters<typeof db.transaction>
    ) => {
      calls += 1;
      // After v1 is planned and retired, its first deletion step runs. The
      // v2 sign-off is withdrawn before it, so v2 is no longer needed.
      if (calls === 3) {
        await db
          .update(signOffs)
          .set({ invalidatedAt: new Date() })
          .where(eq(signOffs.unitId, signedOnV2));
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
  await db
    .delete(reviewSnapshots)
    .where(eq(reviewSnapshots.id, cascaded.oldSnapshotId));
  await db.transaction((tx) => retireSnapshot(tx, bulk.oldSnapshotId));
  return { repositoryId, cascaded, bulk };
}

describe("adaptive deletion batches", () => {
  it("halves a step that times out and still finishes the snapshot", {
    timeout: 120_000,
  }, async () => {
    const { repositoryId, cascaded, bulk } = await seedRetiredTwins([301, 302]);
    const snapshotId = `'${bulk.oldSnapshotId}'`;
    const restore = [
      await timeOutLargeDeletes(
        "open_review_duck_review_unit",
        `o."snapshotId" = ${snapshotId}`,
        40,
      ),
      await timeOutLargeDeletes(
        "open_review_duck_review_unit_dependency",
        `exists (select 1 from open_review_duck_review_unit u where u.id = o."unitId" and u."snapshotId" = ${snapshotId})`,
        300,
      ),
      await timeOutLargeDeletes(
        "open_review_duck_review_concept_dependency",
        `o."layoutId" in (select id from open_review_duck_review_concept_layout where "snapshotId" = ${snapshotId})`,
        200,
      ),
      await timeOutLargeDeletes(
        "open_review_duck_snapshot_file",
        `o."snapshotId" = ${snapshotId}`,
        30,
      ),
    ];
    try {
      expect(await prunedCount(db, repositoryId, Date.now() + 100_000)).toBe(1);
    } finally {
      for (const remove of restore) await remove();
    }

    expect(snapshotDeletionBatchSize("units")).toBeLessThanOrEqual(40);
    expect(snapshotDeletionBatchSize("unitEdges")).toBeLessThanOrEqual(300);
    expect(snapshotDeletionBatchSize("conceptEdges")).toBeLessThanOrEqual(200);
    expect(snapshotDeletionBatchSize("files")).toBeLessThanOrEqual(30);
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
      "open_review_duck_review_unit",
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
    const units = [{ key: "alpha", semanticHash: "a1" }];
    const old = await publish(publishing.id, 1, units);
    await publish(publishing.id, 2, units);
    const [version] = await db
      .insert(reviewUnitVersions)
      .values({
        pullRequestId: publishing.id,
        payloadDigest: Buffer.from(randomUUID().replaceAll("-", ""), "hex"),
        analysisVersion: 1,
        stableKey: "alpha",
        path: "src/history.ts",
        language: "typescript",
        kind: "function",
        name: "alpha",
        startLine: 1,
        endLine: 5,
        startByte: 0,
        endByte: 40,
        contentHash: "a1",
        semanticHash: "a1",
        changeType: "modified",
        complexity: 1,
        changedLineCount: 1,
      })
      .returning({ id: reviewUnitVersions.id });
    if (!version) throw new Error("The fixture is missing");
    await db.insert(snapshotFiles).values({
      snapshotId: old.snapshotId,
      path: "src/history.ts",
      language: "typescript",
      changeType: "modified",
      unitIds: [version.id],
      unitReviewOrders: [0],
      unitDepths: [0],
      unitFlags: [0],
    });
    await db.transaction((tx) => retireSnapshot(tx, old.snapshotId));
    /** Reports whether the version is still stored. */
    const versionKept = async () =>
      (
        await db
          .select({ id: reviewUnitVersions.id })
          .from(reviewUnitVersions)
          .where(eq(reviewUnitVersions.id, version.id))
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
        .where(eq(reviewUnitVersions.id, version.id));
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
    const snapshotId = `'${bulk.oldSnapshotId}'`;
    // Every unit or edge deleted costs time, so a statement deleting more
    // than about 120 units or 2,400 edges runs into the 250 ms limit, which
    // the batches reach as they grow.
    const restore = [
      await slowDeletes(
        "open_review_duck_review_unit",
        `o."snapshotId" = ${snapshotId}`,
        2,
      ),
      await slowDeletes(
        "open_review_duck_review_unit_dependency",
        `exists (select 1 from open_review_duck_review_unit u where u.id = o."unitId" and u."snapshotId" = ${snapshotId})`,
        0.1,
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

    expect(snapshotDeletionBatchSize("units")).toBeLessThanOrEqual(100);
    expect(snapshotDeletionBatchSize("unitEdges")).toBeLessThanOrEqual(2_000);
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

    // A reviewer whose page still shows v2 cannot sign off, wait on or
    // comment on its units.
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
      db.transaction((tx) => holdPublishedUnits(tx, [retiredUnitId])),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    await expect(
      db.transaction((tx) =>
        holdPublishedUnits(tx, [v3.idByKey.get("alpha") as string]),
      ),
    ).resolves.toBeUndefined();
    expect(
      await db
        .select({ id: signOffs.id })
        .from(signOffs)
        .where(eq(signOffs.unitId, retiredUnitId)),
    ).toEqual([]);
  });
});
