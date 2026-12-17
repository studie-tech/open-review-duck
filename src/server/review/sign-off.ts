import "server-only";

import { TRPCError } from "@trpc/server";
import {
  and,
  eq,
  exists,
  gt,
  inArray,
  isNull,
  lte,
  notExists,
  or,
  sql,
} from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import {
  providerConnections,
  pullRequests,
  repositories,
  reviewComments,
  reviewConceptDependencies,
  reviewConceptLayouts,
  reviewConceptMembers,
  reviewConcepts,
  reviewSessions,
  reviewSnapshots,
  reviewUnits,
  reviewWaits,
  signOffs,
  snapshotFiles,
  workspaceMembers,
} from "@/drizzle/schema";
import type { db as database } from "~/server/db";
import { providerForConnection } from "~/server/providers/credentials";
import { providerSyncErrorMessage } from "~/server/sync/error";
import {
  type PublishedSubject,
  snapshotPublicationLockKey,
} from "~/server/sync/publication-lock";
import type { SignOffInput, UnreviewInput } from "~/validators/review";
import { reviewCompletionCounts } from "./completion";
import {
  recordSignOffChanges,
  reviewExperience,
  reviewStatsTransaction,
} from "./experience";
import {
  holdPublishedSnapshots,
  holdPublishedUnits,
  RETIRED_SNAPSHOT_MESSAGE,
} from "./published-snapshots";
import {
  activeSignOffsByCode,
  activeSignOffsOnCode,
  activeSignOffsOnUnits,
  activeSignOffsWithUnits,
  conceptMemberUnits,
  invalidateSignOffsByCode,
  type LatestMember,
  latestMembersByStableKey,
  latestVersionsOf,
  loadSnapshotUnits,
  publishedPullRequestComments,
  pullRequestsOfUnits,
  requireLegacyUnitRows,
  resolveUnitsForMember,
  resolveUnitsWithProviderForMember,
  reviewKeysOfUnits,
  reviewKeysOfVersions,
  reviewWaitsOnCodes,
  type SignedCode,
  signedCodeKey,
  signOffTarget,
  unitRowIdsOf,
  unitsWithStableKeys,
  unitVersionsOfUnits,
  type WaitedCode,
  type WritableVersion,
  waitingUnits,
  writableVersionsForMember,
} from "./snapshot-units";
import { readsUnitVersions } from "./unit-storage-mode";
import {
  assignProviderThreadsToUnits,
  providerActivityForUnit,
} from "./waiting";

type ReviewTransaction = Parameters<
  Parameters<(typeof database)["transaction"]>[0]
>[0];

/** Refuses a sign-off while the reviewer waits on the code's newest unit. */
const LATEST_UNIT_WAITING_MESSAGE =
  "The latest review unit is waiting for a provider response and cannot be signed off yet.";

/** Loads one current-revision snapshot file the caller is allowed to act on. */
export async function currentSnapshotFileForMember(
  tx: ReviewTransaction,
  userId: string,
  snapshotFileId: string,
  options?: { allowHistorical?: boolean },
) {
  const [file] = await tx
    .select({
      id: snapshotFiles.id,
      snapshotId: snapshotFiles.snapshotId,
      unitStorage: reviewSnapshots.unitStorage,
      pullRequestId: pullRequests.id,
      repositoryId: pullRequests.repositoryId,
      number: pullRequests.number,
      externalId: pullRequests.externalId,
    })
    .from(snapshotFiles)
    .innerJoin(
      reviewSnapshots,
      eq(snapshotFiles.snapshotId, reviewSnapshots.id),
    )
    .innerJoin(pullRequests, eq(reviewSnapshots.pullRequestId, pullRequests.id))
    .innerJoin(repositories, eq(pullRequests.repositoryId, repositories.id))
    .innerJoin(
      workspaceMembers,
      eq(repositories.workspaceId, workspaceMembers.workspaceId),
    )
    .where(
      and(
        eq(snapshotFiles.id, snapshotFileId),
        options?.allowHistorical
          ? undefined
          : eq(reviewSnapshots.headSha, pullRequests.headSha),
        options?.allowHistorical
          ? undefined
          : eq(reviewSnapshots.baseSha, pullRequests.baseSha),
        eq(workspaceMembers.userId, userId),
      ),
    )
    .limit(1);
  return file;
}

export interface PersistedSignOff {
  added: boolean;
  /**
   * The unit the sign-off counts for: its version when the unit is read from
   * versions, otherwise its `review_unit` row, which read from versions can
   * be another revision's row that holds the same code.
   */
  unitId: string;
  experience: number;
  input: SignOffInput;
  pullRequestId: string;
  signOff: typeof signOffs.$inferSelect;
  snapshotId: string;
}

type SignOffOutcome =
  | { ok: true; write: PersistedSignOff }
  | { code: "CONFLICT" | "NOT_FOUND"; message?: string; ok: false };

/** Builds a lookup key from an identifier and the revision it belongs to. */
function revisionKey(owner: string, revision: string) {
  return `${owner}:${revision}`;
}

/**
 * Serializes every personal-layout writer for one reviewer on one snapshot.
 * Sign-off can create a personal layout over a shared baseline, so it has to
 * take the same key that replacePersonalConceptLayout does or the two can race
 * onto the (snapshotId, userId) unique index.
 */
export async function lockConceptLayoutScope(
  tx: ReviewTransaction,
  userId: string,
  snapshotId: string,
) {
  await tx.execute(
    sql`select pg_advisory_xact_lock(hashtext(${`review-concept-layout:${snapshotId}:${userId}`}))`,
  );
}

/** Resolves the snapshot behind one layout before its scope is locked. */
export async function conceptLayoutSnapshotId(
  tx: ReviewTransaction,
  layoutId: string,
) {
  const [layout] = await tx
    .select({ snapshotId: reviewConceptLayouts.snapshotId })
    .from(reviewConceptLayouts)
    .where(eq(reviewConceptLayouts.id, layoutId))
    .limit(1);
  if (!layout) throw new TRPCError({ code: "NOT_FOUND" });
  return layout.snapshotId;
}

/**
 * Rejects a snapshot the pull request has already moved past.
 *
 * Resolving a concept silently requires the same revision, so asking first
 * turns the "no such concept" that a stale workspace would otherwise get into
 * the one instruction that resolves it.
 */
export async function assertSnapshotIsCurrent(
  tx: ReviewTransaction,
  snapshotId: string,
  message: string,
) {
  const [revision] = await tx
    .select({
      snapshotHeadSha: reviewSnapshots.headSha,
      snapshotBaseSha: reviewSnapshots.baseSha,
      headSha: pullRequests.headSha,
      baseSha: pullRequests.baseSha,
    })
    .from(reviewSnapshots)
    .innerJoin(pullRequests, eq(reviewSnapshots.pullRequestId, pullRequests.id))
    .where(eq(reviewSnapshots.id, snapshotId))
    .limit(1);
  if (!revision) throw new TRPCError({ code: "NOT_FOUND" });
  if (
    revision.snapshotHeadSha !== revision.headSha ||
    revision.snapshotBaseSha !== revision.baseSha
  ) {
    throw new TRPCError({ code: "CONFLICT", message });
  }
}

/**
 * Joins a layout to the concepts it shows: its own, or those of the layout it
 * is based on.
 */
function showsConcept() {
  return eq(
    reviewConcepts.layoutId,
    sql`coalesce(${reviewConceptLayouts.baseLayoutId}, ${reviewConceptLayouts.id})`,
  );
}

/** Resolves one concept only when it belongs to the reviewer's active layout. */
export async function conceptMembersForMutation(
  tx: ReviewTransaction,
  userId: string,
  input: { conceptId: string; layoutId: string; layoutVersion: number },
  options?: { allowHistorical?: boolean },
) {
  const [candidate] = await tx
    .select({
      conceptId: reviewConcepts.id,
      stableKey: reviewConcepts.stableKey,
      layoutId: reviewConceptLayouts.id,
      layoutVersion: reviewConceptLayouts.version,
      layoutUserId: reviewConceptLayouts.userId,
      layoutSource: reviewConceptLayouts.source,
      lockedAt: reviewConceptLayouts.lockedAt,
      snapshotId: reviewConceptLayouts.snapshotId,
      unitStorage: reviewSnapshots.unitStorage,
      pullRequestId: pullRequests.id,
    })
    .from(reviewConcepts)
    .innerJoin(reviewConceptLayouts, showsConcept())
    .innerJoin(
      reviewSnapshots,
      eq(reviewConceptLayouts.snapshotId, reviewSnapshots.id),
    )
    .innerJoin(pullRequests, eq(reviewSnapshots.pullRequestId, pullRequests.id))
    .innerJoin(repositories, eq(pullRequests.repositoryId, repositories.id))
    .innerJoin(
      workspaceMembers,
      eq(repositories.workspaceId, workspaceMembers.workspaceId),
    )
    .where(
      and(
        eq(reviewConcepts.id, input.conceptId),
        eq(reviewConceptLayouts.id, input.layoutId),
        eq(workspaceMembers.userId, userId),
        options?.allowHistorical
          ? undefined
          : eq(reviewSnapshots.headSha, pullRequests.headSha),
        options?.allowHistorical
          ? undefined
          : eq(reviewSnapshots.baseSha, pullRequests.baseSha),
      ),
    )
    .limit(1);
  if (!candidate) throw new TRPCError({ code: "NOT_FOUND" });
  if (candidate.layoutVersion !== input.layoutVersion) {
    throw new TRPCError({
      code: "CONFLICT",
      message: "The review concept layout changed. Reload before continuing.",
    });
  }
  const activeLayouts = await tx
    .select({
      id: reviewConceptLayouts.id,
      userId: reviewConceptLayouts.userId,
    })
    .from(reviewConceptLayouts)
    .where(
      and(
        eq(reviewConceptLayouts.snapshotId, candidate.snapshotId),
        or(
          eq(reviewConceptLayouts.userId, userId),
          isNull(reviewConceptLayouts.userId),
        ),
      ),
    );
  const active =
    activeLayouts.find((layout) => layout.userId === userId) ??
    activeLayouts.find((layout) => layout.userId === null);
  let resolved = candidate;
  if (active?.id !== candidate.layoutId) {
    // The first sign-off gives the reviewer a personal layout. One that copies
    // the shared baseline names its concepts by new ids, so the same concept
    // is re-resolved by stable key and a sign-off issued before the client
    // refresh lands still succeeds.
    const [personal] =
      active && candidate.layoutUserId === null
        ? await tx
            .select({
              conceptId: reviewConcepts.id,
              stableKey: reviewConcepts.stableKey,
              layoutId: reviewConceptLayouts.id,
              layoutVersion: reviewConceptLayouts.version,
              layoutUserId: reviewConceptLayouts.userId,
              layoutSource: reviewConceptLayouts.source,
              lockedAt: reviewConceptLayouts.lockedAt,
              snapshotId: reviewConceptLayouts.snapshotId,
            })
            .from(reviewConcepts)
            .innerJoin(reviewConceptLayouts, showsConcept())
            .where(
              and(
                eq(reviewConceptLayouts.id, active.id),
                eq(reviewConceptLayouts.userId, userId),
                eq(reviewConcepts.stableKey, candidate.stableKey),
              ),
            )
            .limit(1)
        : [];
    if (!personal) {
      throw new TRPCError({
        code: "CONFLICT",
        message:
          "A newer personal review concept layout is active. Reload before continuing.",
      });
    }
    resolved = {
      ...personal,
      unitStorage: candidate.unitStorage,
      pullRequestId: candidate.pullRequestId,
    };
  }
  const members = await conceptMemberUnits(tx, resolved.conceptId);
  if (members.length === 0) {
    throw new TRPCError({
      code: "CONFLICT",
      message: "This review concept no longer has any members.",
    });
  }
  return { ...resolved, members };
}

/**
 * Rows one statement copying a layout writes. Copying a branch's baseline
 * writes tens of thousands of members, and a single statement would pass
 * PostgreSQL's 65,535 bind parameters.
 */
const LAYOUT_COPY_BATCH_SIZE = 1_000;

/** Splits the rows a layout copy writes into statements of bounded size. */
function* layoutCopyBatches<Row>(rows: readonly Row[]) {
  for (let offset = 0; offset < rows.length; offset += LAYOUT_COPY_BATCH_SIZE) {
    yield rows.slice(offset, offset + LAYOUT_COPY_BATCH_SIZE);
  }
}

/** Permanently locks a reviewer's active layout at their first new sign-off. */
export async function lockConceptLayoutForReviewer(
  tx: ReviewTransaction,
  userId: string,
  concept: Awaited<ReturnType<typeof conceptMembersForMutation>>,
) {
  const lockedAt = new Date();
  if (concept.layoutUserId === userId) {
    if (!concept.lockedAt) {
      await tx
        .update(reviewConceptLayouts)
        .set({ lockedAt })
        .where(eq(reviewConceptLayouts.id, concept.layoutId));
    }
    return;
  }

  // A shared baseline cannot carry per-reviewer lock state, so the reviewer
  // gets a personal layout that holds it, and undoing a sign-off never makes
  // grouping editable again for this reviewer. For a snapshot read from
  // versions, that layout only locks the baseline and shows its concepts;
  // for one read from rows, it is a copy of the baseline.
  if (readsUnitVersions(concept)) {
    await tx.insert(reviewConceptLayouts).values({
      snapshotId: concept.snapshotId,
      userId,
      source: concept.layoutSource,
      version: concept.layoutVersion,
      baseLayoutId: concept.layoutId,
      lockedAt,
    });
    return;
  }
  const baselineConcepts = await tx.query.reviewConcepts.findMany({
    where: eq(reviewConcepts.layoutId, concept.layoutId),
    orderBy: [reviewConcepts.reviewOrder],
  });
  const [baselineMembers, baselineDependencies] = baselineConcepts.length
    ? await Promise.all([
        tx
          .select()
          .from(reviewConceptMembers)
          .where(eq(reviewConceptMembers.layoutId, concept.layoutId)),
        tx
          .select()
          .from(reviewConceptDependencies)
          .where(eq(reviewConceptDependencies.layoutId, concept.layoutId)),
      ])
    : [[], []];
  const [personal] = await tx
    .insert(reviewConceptLayouts)
    .values({
      snapshotId: concept.snapshotId,
      userId,
      source: concept.layoutSource,
      version: concept.layoutVersion,
      lockedAt,
    })
    .returning({ id: reviewConceptLayouts.id });
  if (!personal)
    throw new Error("The review concept layout could not be locked");
  const copiedConcepts: { id: string; stableKey: string }[] = [];
  for (const batch of layoutCopyBatches(baselineConcepts)) {
    copiedConcepts.push(
      ...(await tx
        .insert(reviewConcepts)
        .values(
          batch.map((item) => ({
            layoutId: personal.id,
            stableKey: item.stableKey,
            title: item.title,
            rationale: item.rationale,
            reviewOrder: item.reviewOrder,
            changedLineCount: item.changedLineCount,
            fileCount: item.fileCount,
            oversized: item.oversized,
            memberUnitIds: item.memberUnitIds,
          })),
        )
        .returning({
          id: reviewConcepts.id,
          stableKey: reviewConcepts.stableKey,
        })),
    );
  }
  const copiedIdByStableKey = new Map(
    copiedConcepts.map((item) => [item.stableKey, item.id]),
  );
  const baselineById = new Map(baselineConcepts.map((item) => [item.id, item]));
  const copiedIdByBaselineId = new Map(
    baselineConcepts.flatMap((item) => {
      const copiedId = copiedIdByStableKey.get(item.stableKey);
      return copiedId ? [[item.id, copiedId] as const] : [];
    }),
  );
  const copiedMembers = baselineMembers.flatMap((member) => {
    const conceptId = copiedIdByBaselineId.get(member.conceptId);
    return conceptId
      ? [
          {
            layoutId: personal.id,
            conceptId,
            unitId: member.unitId,
            snapshotId: concept.snapshotId,
            memberOrder: member.memberOrder,
          },
        ]
      : [];
  });
  for (const batch of layoutCopyBatches(copiedMembers)) {
    await tx.insert(reviewConceptMembers).values(batch);
  }
  const copiedDependencies = baselineDependencies.flatMap((dependency) => {
    const conceptId = copiedIdByBaselineId.get(dependency.conceptId);
    const dependencyId = copiedIdByBaselineId.get(dependency.dependencyId);
    return conceptId && dependencyId
      ? [{ layoutId: personal.id, conceptId, dependencyId }]
      : [];
  });
  for (const batch of layoutCopyBatches(copiedDependencies)) {
    await tx.insert(reviewConceptDependencies).values(batch);
  }
  // Retain this check as an internal invariant and keep the copied map useful
  // when a malformed baseline is encountered inside the transaction.
  if (baselineById.size !== copiedIdByBaselineId.size) {
    throw new Error("The review concept layout could not be copied completely");
  }
}

/**
 * Waits for, and then holds off, snapshot publication of these pull requests
 * and monitored branches.
 *
 * A write resolves the units it names against the newest published snapshot,
 * and publication copies review state onto a snapshot with rows, or ends the
 * waits on code it changes on one stored as versions alone, so a write that
 * ran beside it could sign off code that just changed, have an undone review
 * copied as active, or start a wait that publication would have ended.
 * Retention takes the same lock before it
 * retires a snapshot, so a write never lands on a snapshot being deleted.
 * This coordinates with the publication step only, not with a sync's
 * downloads or analysis. Callers take it after their pull-request sign-off
 * locks.
 */
export async function holdSnapshotPublication(
  tx: ReviewTransaction,
  pullRequests: ReadonlyArray<PublishedSubject>,
) {
  const keys = [
    ...new Set(pullRequests.map(snapshotPublicationLockKey)),
  ].sort();
  for (const key of keys) {
    await tx.execute(
      sql`select pg_advisory_xact_lock_shared(hashtext(${key}))`,
    );
  }
}

/**
 * Takes the per-reviewer sign-off lock of each pull request, in one order for
 * every caller so two writes that overlap on two pull requests cannot
 * deadlock, and then holds snapshot publication of them off.
 *
 * Taking a lock this transaction already holds again is harmless, so a write
 * that keys some units by code and some by row takes them all here first.
 */
async function lockReviewerSignOffs(
  tx: ReviewTransaction,
  userId: string,
  subjects: ReadonlyArray<PublishedSubject & { pullRequestId: string }>,
) {
  for (const pullRequestId of [
    ...new Set(subjects.map(({ pullRequestId }) => pullRequestId)),
  ].sort()) {
    await tx.execute(
      sql`select pg_advisory_xact_lock(hashtext(${`review-signoffs:${pullRequestId}:${userId}`}))`,
    );
  }
  await holdSnapshotPublication(tx, subjects);
}

/** A sign-off taken back, named by the unit it was active on. */
export interface WithdrawnSignOff {
  id: string;
  unitId: string;
  signedOffAt: Date;
  durationSeconds: number;
  complexity: number;
  pullRequestId: string;
  stableKey: string;
}

/**
 * Withdraws the reviewer's active sign-offs on these units together with the
 * copies of the same reviews on the pull request's other snapshots.
 *
 * A unit read from versions, named by its version or by a row of a snapshot
 * read from versions, is signed off by a review of its code, its
 * `(pullRequestId, stableKey, semanticHash)`, wherever that review was
 * written, so every active sign-off with that key is withdrawn. A unit read
 * from rows is signed off by a sign-off on its row, and a copy is a sign-off
 * on a unit with the same stable key in the same pull request, with the same
 * semantic hash and sign-off time, as synchronization wrote one for every
 * review it carried onto a snapshot with rows. Leaving a copy active would
 * keep the review
 * counted after it was taken back. Returns the sign-offs that were active on
 * the named units, each named by the unit it was active on.
 */
export async function withdrawSignOffs(
  tx: ReviewTransaction,
  userId: string,
  unitIds: readonly string[],
): Promise<WithdrawnSignOff[]> {
  if (unitIds.length === 0) return [];
  const versions = await reviewKeysOfVersions(tx, unitIds);
  const named = new Set(versions.map(({ id }) => id));
  const units = unitIds.filter((id) => !named.has(id));
  await lockReviewerSignOffs(tx, userId, [
    ...(units.length > 0 ? await pullRequestsOfUnits(tx, units) : []),
    ...versions,
  ]);
  const versioned = [
    ...versions,
    ...(units.length > 0
      ? (await reviewKeysOfUnits(tx, units)).filter(readsUnitVersions)
      : []),
  ];
  const byCode = new Set(versioned.map(({ id }) => id));
  const rowIds = unitIds.filter((id) => !byCode.has(id));
  return [
    ...(await withdrawSignOffsByCode(tx, userId, versioned)),
    ...(rowIds.length > 0
      ? await withdrawSignOffsOnRows(tx, userId, rowIds)
      : []),
  ];
}

/**
 * Withdraws the reviewer's active sign-offs on the code of these versions,
 * as {@link withdrawSignOffs} does for units read from versions.
 */
export async function withdrawSignOffsOfVersions(
  tx: ReviewTransaction,
  userId: string,
  versions: readonly WritableVersion[],
): Promise<WithdrawnSignOff[]> {
  if (versions.length === 0) return [];
  await lockReviewerSignOffs(tx, userId, versions);
  return withdrawSignOffsByCode(tx, userId, versions);
}

/**
 * Withdraws every active sign-off on the code of these units and returns the
 * newest one of each unit. The caller holds the sign-off locks.
 */
async function withdrawSignOffsByCode(
  tx: ReviewTransaction,
  userId: string,
  units: ReadonlyArray<SignedCode & { id: string; complexity: number }>,
): Promise<WithdrawnSignOff[]> {
  if (units.length === 0) return [];
  const newest = new Map<string, typeof signOffs.$inferSelect>();
  for (const signOff of await activeSignOffsByCode(tx, userId, units)) {
    const key = signedCodeKey({
      pullRequestId: signOff.pullRequestId ?? "",
      stableKey: signOff.stableKey ?? "",
      semanticHash: signOff.semanticHash,
    });
    if (!newest.has(key)) newest.set(key, signOff);
  }
  const active = units.flatMap((unit) => {
    const signOff = newest.get(signedCodeKey(unit));
    return signOff
      ? [
          {
            id: signOff.id,
            unitId: unit.id,
            signedOffAt: signOff.signedOffAt,
            durationSeconds: signOff.durationSeconds,
            complexity: unit.complexity,
            pullRequestId: unit.pullRequestId,
            stableKey: unit.stableKey,
          },
        ]
      : [];
  });
  if (active.length === 0) return [];
  const withdrawn = await invalidateSignOffsByCode(
    tx,
    userId,
    units.filter((unit) => newest.has(signedCodeKey(unit))),
  );
  recordSignOffChanges(tx, { removed: withdrawn.map(({ id }) => id) });
  return active;
}

/**
 * Withdraws the active sign-offs on these `review_unit` rows and their
 * copies. The caller holds the sign-off locks.
 */
async function withdrawSignOffsOnRows(
  tx: ReviewTransaction,
  userId: string,
  unitIds: readonly string[],
): Promise<WithdrawnSignOff[]> {
  const active = await activeSignOffsWithUnits(tx, userId, unitIds);
  if (active.length === 0) return [];
  const lineage = await unitsWithStableKeys(
    tx,
    active.map(({ pullRequestId, stableKey }) => ({
      pullRequestId,
      stableKeys: [stableKey],
    })),
  );
  const activeIds = active.map(({ id }) => id);
  const original = alias(signOffs, "withdrawn_sign_off");
  const withdrawn = await tx
    .update(signOffs)
    .set({ invalidatedAt: new Date() })
    .where(
      and(
        eq(signOffs.userId, userId),
        isNull(signOffs.invalidatedAt),
        inArray(signOffs.unitId, [
          ...new Set([...unitIds, ...lineage.map(({ id }) => id)]),
        ]),
        or(
          inArray(signOffs.id, activeIds),
          // Compare the timestamps inside PostgreSQL: reading one through a
          // JavaScript Date discards its microsecond precision.
          exists(
            tx
              .select({ id: original.id })
              .from(original)
              .where(
                and(
                  inArray(original.id, activeIds),
                  eq(original.semanticHash, signOffs.semanticHash),
                  eq(original.signedOffAt, signOffs.signedOffAt),
                ),
              ),
          ),
        ),
      ),
    )
    .returning({ id: signOffs.id });
  recordSignOffChanges(tx, { removed: withdrawn.map(({ id }) => id) });
  return active;
}

/**
 * Persists authorized sign-offs in set-at-a-time steps so a batch or concept
 * holds its advisory locks for a fixed number of round trips.
 *
 * Inputs name units as clients do, and the outcomes stay keyed by those ids;
 * `rows` says an input that names no version names a `review_unit` row. A unit read from
 * versions is signed off by its code (see {@link persistSignOffsOnVersions});
 * any other unit by its row. A version is signed off on the snapshot the
 * request came from: the named row's, else `snapshotId`, else the snapshot
 * of the input's review session, when that snapshot lists it.
 */
export async function persistSignOffs(
  tx: ReviewTransaction,
  userId: string,
  inputs: SignOffInput[],
  options: { rows?: boolean; snapshotId?: string } = {},
): Promise<Map<string, SignOffOutcome>> {
  const outcomes = new Map<string, SignOffOutcome>();
  if (inputs.length === 0) return outcomes;
  const sessionIds = [
    ...new Set(inputs.flatMap(({ sessionId }) => sessionId ?? [])),
  ];
  const sessionSnapshotOf = new Map(
    options.snapshotId || sessionIds.length === 0
      ? []
      : (
          await tx
            .select({
              id: reviewSessions.id,
              snapshotId: reviewSessions.snapshotId,
            })
            .from(reviewSessions)
            .where(
              and(
                inArray(reviewSessions.id, sessionIds),
                eq(reviewSessions.userId, userId),
              ),
            )
        ).map(({ id, snapshotId }) => [id, snapshotId]),
  );
  const requestedIn = new Map<string, string>();
  for (const { unitId, sessionId } of inputs) {
    const snapshotId =
      options.snapshotId ??
      (sessionId ? sessionSnapshotOf.get(sessionId) : undefined);
    if (snapshotId && !requestedIn.has(unitId)) {
      requestedIn.set(unitId, snapshotId);
    }
  }
  const { versions, rest } = await writableVersionsForMember(
    tx,
    userId,
    inputs.map(({ unitId }) => unitId),
    requestedIn,
  );
  const versionOf = new Map(
    versions.map((version) => [version.requestedId, version]),
  );
  const rowOf = options.rows
    ? new Map(inputs.map(({ unitId }) => [unitId, unitId]))
    : await unitRowIdsOf(tx, rest);
  const onVersions: Array<{ input: SignOffInput; target: WritableVersion }> =
    [];
  const onRows: SignOffInput[] = [];
  for (const input of inputs) {
    const target = versionOf.get(input.unitId);
    if (target) {
      onVersions.push({ input, target });
      continue;
    }
    const unitId = rowOf.get(input.unitId);
    if (unitId) onRows.push({ ...input, unitId });
  }
  if (onVersions.length > 0 && onRows.length > 0) {
    await lockReviewerSignOffs(tx, userId, [
      ...onVersions
        .filter(({ target }) => target.authorized)
        .map(({ target }) => target),
      ...(await pullRequestsOfUnits(
        tx,
        onRows.map(({ unitId }) => unitId),
      )),
    ]);
  }
  for (const [unitId, outcome] of await persistSignOffsOnVersions(
    tx,
    userId,
    onVersions,
  )) {
    outcomes.set(unitId, outcome);
  }
  const byRow = await persistSignOffRows(tx, userId, onRows);
  for (const input of inputs) {
    if (versionOf.has(input.unitId)) continue;
    const unitId = rowOf.get(input.unitId);
    const outcome = unitId ? byRow.get(unitId) : undefined;
    if (!outcome) continue;
    outcomes.set(
      input.unitId,
      outcome.ok ? { ok: true, write: { ...outcome.write, input } } : outcome,
    );
  }
  return outcomes;
}

/**
 * Persists sign-offs on units read from versions, keyed by the code each
 * names: `(pullRequestId, userId, stableKey, semanticHash)`.
 *
 * A code the reviewer already holds an active sign-off on, wherever it was
 * written, adds nothing. Otherwise one sign-off is written per code, on the
 * newest member with the unit's stable key when that member is an unchanged
 * successor (see {@link signOffTarget}), else on the version the reviewer
 * named. It fills `unitId` with the `review_unit` row that holds the version
 * in the snapshot it is written on, or null when that snapshot has no rows.
 * Outcomes are keyed by the ids the inputs name.
 */
async function persistSignOffsOnVersions(
  tx: ReviewTransaction,
  userId: string,
  entries: ReadonlyArray<{ input: SignOffInput; target: WritableVersion }>,
): Promise<Map<string, SignOffOutcome>> {
  const outcomes = new Map<string, SignOffOutcome>();
  for (const { input, target } of entries) {
    if (!target.authorized) {
      outcomes.set(input.unitId, { code: "NOT_FOUND", ok: false });
    }
  }
  const authorized = entries.filter(({ target }) => target.authorized);
  if (authorized.length === 0) return outcomes;
  await lockReviewerSignOffs(
    tx,
    userId,
    authorized.map(({ target }) => target),
  );

  // Resolve against the latest published snapshot, even while a newer head
  // is preparing.
  const latestByStableKey = new Map(
    (
      await latestVersionsOf(
        tx,
        authorized.map(({ target }) => target),
      )
    ).map((unit) => [revisionKey(unit.pullRequestId, unit.stableKey), unit]),
  );
  const resolved = authorized.map(({ input, target }) => ({
    input,
    target,
    unit: signOffTarget(
      {
        id: target.id,
        semanticHash: target.semanticHash,
        contentHash: target.contentHash,
        complexity: target.complexity,
        snapshotId: target.snapshotId,
      },
      latestByStableKey.get(
        revisionKey(target.pullRequestId, target.stableKey),
      ),
    ),
  }));

  // A version only retired snapshots still list would be signed off on a
  // revision retention is deleting, so the reviewer is asked to refresh.
  // Retirement takes the publication lock held above, so this cannot race it.
  const retiredSnapshotIds = new Set(
    (
      await tx
        .select({ id: reviewSnapshots.id })
        .from(reviewSnapshots)
        .where(
          and(
            inArray(reviewSnapshots.id, [
              ...new Set(resolved.map(({ unit }) => unit.snapshotId)),
            ]),
            lte(reviewSnapshots.version, 0),
          ),
        )
    ).map(({ id }) => id),
  );
  const live = resolved.filter(({ input, unit }) => {
    if (!retiredSnapshotIds.has(unit.snapshotId)) return true;
    outcomes.set(input.unitId, {
      code: "CONFLICT",
      message: RETIRED_SNAPSHOT_MESSAGE,
      ok: false,
    });
    return false;
  });
  if (live.length === 0) return outcomes;

  // Historical callers checked waits on the code they displayed. Revalidate a
  // successor's code under the same locks before signing it off.
  const successors = live.filter(({ target, unit }) => target.id !== unit.id);
  if (
    successors.length > 0 &&
    (
      await waitingUnits(
        tx,
        userId,
        successors.map(({ target, unit }) => ({
          id: unit.id,
          pullRequestId: target.pullRequestId,
          stableKey: target.stableKey,
          contentHash: unit.contentHash,
          unitStorage: target.unitStorage,
        })),
        { limit: 1 },
      )
    ).length > 0
  ) {
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message:
        "The latest review unit is waiting for a provider response and cannot be signed off yet.",
    });
  }

  /** The code one resolved sign-off names. */
  const codeOf = ({ target, unit }: (typeof live)[number]) => ({
    pullRequestId: target.pullRequestId,
    stableKey: target.stableKey,
    semanticHash: unit.semanticHash,
  });
  const activeByCode = new Map<string, typeof signOffs.$inferSelect>();
  for (const signOff of await activeSignOffsByCode(
    tx,
    userId,
    live.map(codeOf),
  )) {
    const key = signedCodeKey({
      pullRequestId: signOff.pullRequestId ?? "",
      stableKey: signOff.stableKey ?? "",
      semanticHash: signOff.semanticHash,
    });
    if (!activeByCode.has(key)) activeByCode.set(key, signOff);
  }

  // One insert per code, credited to the first request that reached it, so a
  // set naming two revisions of one unit behaves as it did one at a time.
  const claimants = new Map<string, SignOffInput>();
  const pendingInserts: typeof live = [];
  for (const entry of live) {
    const key = signedCodeKey(codeOf(entry));
    if (activeByCode.has(key) || claimants.has(key)) continue;
    claimants.set(key, entry.input);
    pendingInserts.push(entry);
  }
  const insertedByCode = new Map<string, typeof signOffs.$inferSelect>();
  if (pendingInserts.length > 0) {
    const rowOf = await requireLegacyUnitRows(
      tx,
      pendingInserts.map(({ target, unit }) => ({
        snapshotId: unit.snapshotId,
        stableKey: target.stableKey,
      })),
    );
    const written = await tx
      .insert(signOffs)
      .values(
        pendingInserts.map(({ input, target, unit }) => {
          return {
            unitId: rowOf({
              snapshotId: unit.snapshotId,
              stableKey: target.stableKey,
            }),
            userId,
            semanticHash: unit.semanticHash,
            pullRequestId: target.pullRequestId,
            stableKey: target.stableKey,
            unitVersionId: unit.id,
            note: input.note,
            durationSeconds: input.durationSeconds,
          };
        }),
      )
      .returning();
    for (const signOff of written) {
      insertedByCode.set(
        signedCodeKey({
          pullRequestId: signOff.pullRequestId ?? "",
          stableKey: signOff.stableKey ?? "",
          semanticHash: signOff.semanticHash,
        }),
        signOff,
      );
    }
    recordSignOffChanges(tx, { added: written.map(({ id }) => id) });
  }

  for (const entry of live) {
    const key = signedCodeKey(codeOf(entry));
    const existing = activeByCode.get(key);
    const signOff = existing ?? insertedByCode.get(key);
    if (!signOff) {
      throw new TRPCError({
        code: "INTERNAL_SERVER_ERROR",
        message: "The sign-off could not be saved",
      });
    }
    outcomes.set(entry.input.unitId, {
      ok: true,
      write: {
        added: !existing && claimants.get(key) === entry.input,
        unitId: entry.unit.id,
        experience: reviewExperience(
          entry.unit.complexity,
          entry.input.durationSeconds,
        ),
        input: entry.input,
        pullRequestId: entry.target.pullRequestId,
        signOff,
        snapshotId: entry.unit.snapshotId,
      },
    });
  }
  return outcomes;
}

/** Persists sign-offs on `review_unit` rows; see {@link persistSignOffs}. */
async function persistSignOffRows(
  tx: ReviewTransaction,
  userId: string,
  inputs: SignOffInput[],
): Promise<Map<string, SignOffOutcome>> {
  const outcomes = new Map<string, SignOffOutcome>();
  if (inputs.length === 0) return outcomes;
  const requestedUnits = await resolveUnitsForMember(
    tx,
    userId,
    inputs.map(({ unitId }) => unitId),
    ({ unit, pullRequest }) => ({
      id: unit.id,
      stableKey: unit.stableKey,
      semanticHash: unit.semanticHash,
      contentHash: unit.contentHash,
      pullRequestId: pullRequest.id,
      complexity: unit.complexity,
      snapshotId: unit.snapshotId,
      // How the snapshot is read, not the row-backed view of it.
      unitStorage: reviewSnapshots.unitStorage,
      repositoryId: pullRequest.repositoryId,
      number: pullRequest.number,
      externalId: pullRequest.externalId,
    }),
    { readFrom: "rows" },
  );
  const requestedById = new Map(requestedUnits.map((unit) => [unit.id, unit]));

  const revisionScopes = new Map<string, Set<string>>();
  for (const unit of requestedUnits) {
    const keys = revisionScopes.get(unit.pullRequestId) ?? new Set<string>();
    keys.add(unit.stableKey);
    revisionScopes.set(unit.pullRequestId, keys);
  }
  // Serialize this reviewer's sign-off writes per pull request. Sorting the
  // keys gives every caller the same acquisition order, so two batches that
  // overlap on two pull requests cannot deadlock against each other.
  for (const pullRequestId of [...revisionScopes.keys()].sort()) {
    await tx.execute(
      sql`select pg_advisory_xact_lock(hashtext(${`review-signoffs:${pullRequestId}:${userId}`}))`,
    );
  }

  // A publication in progress finishes before the successor is resolved.
  await holdSnapshotPublication(tx, requestedUnits);

  // Resolve against the latest published snapshot, even while a newer head
  // is preparing.
  const latestRevisions = await latestMembersByStableKey(tx, revisionScopes);
  const latestByStableKey = new Map(
    latestRevisions.map((unit) => [
      revisionKey(unit.pullRequestId, unit.stableKey),
      unit,
    ]),
  );

  interface ResolvedSignOff {
    input: SignOffInput;
    pullRequestId: string;
    stableKey: string;
    unit: Pick<
      LatestMember,
      | "id"
      | "semanticHash"
      | "contentHash"
      | "complexity"
      | "snapshotId"
      | "unitStorage"
    >;
  }
  const resolved: ResolvedSignOff[] = [];
  for (const input of inputs) {
    const requested = requestedById.get(input.unitId);
    if (!requested) {
      outcomes.set(input.unitId, { code: "NOT_FOUND", ok: false });
      continue;
    }
    const latest = latestByStableKey.get(
      revisionKey(requested.pullRequestId, requested.stableKey),
    );
    const unit = signOffTarget<ResolvedSignOff["unit"]>(requested, latest);
    resolved.push({
      input,
      pullRequestId: requested.pullRequestId,
      stableKey: requested.stableKey,
      unit,
    });
  }
  // A reviewer may still sign off a unit of an older snapshot, which
  // retention can retire while the page is open. Such a sign-off would be
  // deleted with the snapshot, so the reviewer is asked to refresh instead.
  // Retirement takes the publication lock held above, so this cannot race it.
  const snapshotVersions = new Map(
    (
      await tx
        .select({ id: reviewSnapshots.id, version: reviewSnapshots.version })
        .from(reviewSnapshots)
        .where(
          inArray(reviewSnapshots.id, [
            ...new Set(resolved.map(({ unit }) => unit.snapshotId)),
          ]),
        )
    ).map(({ id, version }) => [id, version]),
  );
  const retiredSnapshotIds = new Set(
    [...snapshotVersions]
      .filter(([, version]) => version <= 0)
      .map(([id]) => id),
  );
  if (retiredSnapshotIds.size > 0) {
    for (const { input, unit } of resolved) {
      if (retiredSnapshotIds.has(unit.snapshotId)) {
        outcomes.set(input.unitId, {
          code: "CONFLICT",
          message: RETIRED_SNAPSHOT_MESSAGE,
          ok: false,
        });
      }
    }
    resolved.splice(
      0,
      resolved.length,
      ...resolved.filter(
        ({ unit }) => !retiredSnapshotIds.has(unit.snapshotId),
      ),
    );
  }
  if (resolved.length === 0) return outcomes;

  const targetUnitIds = [...new Set(resolved.map(({ unit }) => unit.id))];
  // Every writer of these rows takes the pull-request lock above first, so no
  // other transaction can hold one of these unit locks in a conflicting order.
  await tx.execute(
    sql`select pg_advisory_xact_lock(hashtext(key)) from unnest(array[${sql.join(
      targetUnitIds.map((unitId) => sql`${`${unitId}:${userId}`}`),
      sql`, `,
    )}]::text[]) as locks(key)`,
  );
  // Historical callers checked waits on their displayed IDs. Revalidate any
  // carried targets under the same locks before writing to a newer snapshot.
  const successors = resolved
    .filter(({ input, unit }) => input.unitId !== unit.id)
    .map(({ pullRequestId, stableKey, unit }) => ({
      id: unit.id,
      pullRequestId,
      stableKey,
      contentHash: unit.contentHash,
      unitStorage: unit.unitStorage,
    }));
  if (successors.length > 0) {
    const waiting = await waitingUnits(tx, userId, successors, {
      limit: 1,
    });
    if (waiting.length > 0) {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: LATEST_UNIT_WAITING_MESSAGE,
      });
    }
  }
  // A newer snapshot stored as versions alone has no row to be a successor,
  // and a wait on its code names no row or the row of another snapshot, so
  // neither the caller's check on rows nor a successor finds it. A reviewer
  // waits on any code at most once, so the wait is found by that code.
  const rowTargets = resolved.filter(({ unit }) => !readsUnitVersions(unit));
  if (rowTargets.length > 0) {
    const [waitOnCode] = await tx
      .select({ id: reviewWaits.id })
      .from(reviewWaits)
      .where(
        and(
          eq(reviewWaits.userId, userId),
          reviewWaitsOnCodes(
            rowTargets.map(({ pullRequestId, stableKey, unit }) => ({
              pullRequestId,
              stableKey,
              contentHash: unit.contentHash,
            })),
          ),
        ),
      )
      .limit(1);
    if (waitOnCode) {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: LATEST_UNIT_WAITING_MESSAGE,
      });
    }
  }
  const activeSignOffs = await activeSignOffsOnUnits(tx, userId, targetUnitIds);
  const activeByRevision = new Map<string, typeof signOffs.$inferSelect>();
  for (const signOff of activeSignOffs) {
    const key = revisionKey(signOff.unitId, signOff.semanticHash);
    if (!activeByRevision.has(key)) activeByRevision.set(key, signOff);
  }
  // Read from versions, a unit is already signed off when a review of its
  // code sits on another revision's row, so signing it again adds nothing.
  for (const { unitId, signOff } of await activeSignOffsOnCode(
    tx,
    userId,
    resolved
      .filter(
        ({ unit }) =>
          !activeByRevision.has(revisionKey(unit.id, unit.semanticHash)),
      )
      .map(({ pullRequestId, stableKey, unit }) => ({
        id: unit.id,
        pullRequestId,
        stableKey,
        semanticHash: unit.semanticHash,
        unitStorage: unit.unitStorage,
      })),
  )) {
    const key = revisionKey(unitId, signOff.semanticHash);
    if (!activeByRevision.has(key)) activeByRevision.set(key, signOff);
  }
  /** The version of the snapshot one resolved entry is written on. */
  const versionOf = (entry: ResolvedSignOff) =>
    snapshotVersions.get(entry.unit.snapshotId) ?? 0;
  await moveSignOffsOntoRows(
    tx,
    userId,
    resolved.map((entry) => ({ ...entry, snapshotVersion: versionOf(entry) })),
    activeByRevision,
  );

  // One insert per code, credited to the first request that reached it, so a
  // set naming two revisions of one unit behaves as it did one at a time. It
  // is written on the newest snapshot's row any of them names, which a read
  // of the current revision's rows finds.
  const claimants = new Map<string, SignOffInput>();
  const insertTargets = new Map<string, ResolvedSignOff>();
  for (const entry of resolved) {
    const key = revisionKey(entry.unit.id, entry.unit.semanticHash);
    const code = signedCodeKey({
      pullRequestId: entry.pullRequestId,
      stableKey: entry.stableKey,
      semanticHash: entry.unit.semanticHash,
    });
    if (activeByRevision.has(key)) continue;
    if (!claimants.has(code)) claimants.set(code, entry.input);
    const target = insertTargets.get(code);
    if (!target || versionOf(entry) > versionOf(target)) {
      insertTargets.set(code, entry);
    }
  }
  const pendingInserts = [...insertTargets.values()];
  /** The sign-off one resolved entry's code holds after the insert. */
  const codeOf = (entry: ResolvedSignOff) =>
    signedCodeKey({
      pullRequestId: entry.pullRequestId,
      stableKey: entry.stableKey,
      semanticHash: entry.unit.semanticHash,
    });
  const insertedByCode = new Map<string, typeof signOffs.$inferSelect>();
  if (pendingInserts.length > 0) {
    const replaced = await tx
      .update(signOffs)
      .set({ invalidatedAt: new Date() })
      .where(
        and(
          inArray(
            signOffs.unitId,
            pendingInserts.map(({ unit }) => unit.id),
          ),
          eq(signOffs.userId, userId),
          isNull(signOffs.invalidatedAt),
        ),
      )
      .returning({ id: signOffs.id });
    const versions = unitVersionsOfUnits(
      tx,
      pendingInserts.map(({ unit }) => unit.id),
    );
    const written = await tx
      .with(versions.cte)
      .insert(signOffs)
      .values(
        pendingInserts.map(({ input, pullRequestId, stableKey, unit }) => ({
          unitId: unit.id,
          userId,
          semanticHash: unit.semanticHash,
          pullRequestId,
          stableKey,
          unitVersionId: versions.of(unit.id),
          note: input.note,
          durationSeconds: input.durationSeconds,
        })),
      )
      .returning();
    for (const signOff of written) {
      insertedByCode.set(
        signedCodeKey({
          pullRequestId: signOff.pullRequestId ?? "",
          stableKey: signOff.stableKey ?? "",
          semanticHash: signOff.semanticHash,
        }),
        signOff,
      );
    }
    recordSignOffChanges(tx, {
      added: written.map(({ id }) => id),
      removed: replaced.map(({ id }) => id),
    });
  }

  for (const entry of resolved) {
    const existing = activeByRevision.get(
      revisionKey(entry.unit.id, entry.unit.semanticHash),
    );
    const signOff = existing ?? insertedByCode.get(codeOf(entry));
    if (!signOff) {
      throw new TRPCError({
        code: "INTERNAL_SERVER_ERROR",
        message: "The sign-off could not be saved",
      });
    }
    outcomes.set(entry.input.unitId, {
      ok: true,
      write: {
        added: !existing && claimants.get(codeOf(entry)) === entry.input,
        unitId: entry.unit.id,
        experience: reviewExperience(
          entry.unit.complexity,
          entry.input.durationSeconds,
        ),
        input: entry.input,
        pullRequestId: entry.pullRequestId,
        signOff,
        snapshotId: entry.unit.snapshotId,
      },
    });
  }
  return outcomes;
}

/**
 * Moves the reviewer's active sign-off on the code of each of these units
 * onto the unit's `review_unit` row when it sits on an older revision's row
 * or on no row, and records it in `activeByRevision`.
 *
 * A reviewer holds one active sign-off on any code, so a unit whose code is
 * already signed off is not signed off again; moving the sign-off lets a read
 * of the unit's rows find it. A sign-off on a newer revision's row stays
 * there, so signing off an older revision never takes it from the rows the
 * current revision is read from. The caller holds the sign-off locks.
 */
async function moveSignOffsOntoRows(
  tx: ReviewTransaction,
  userId: string,
  units: ReadonlyArray<{
    pullRequestId: string;
    stableKey: string;
    /** The version of the snapshot the unit's row belongs to. */
    snapshotVersion: number;
    unit: { id: string; semanticHash: string };
  }>,
  activeByRevision: Map<string, typeof signOffs.$inferSelect>,
) {
  const unsigned = units.filter(
    ({ unit }) =>
      !activeByRevision.has(revisionKey(unit.id, unit.semanticHash)),
  );
  if (unsigned.length === 0) return;
  const elsewhere = new Map<string, typeof signOffs.$inferSelect>();
  for (const signOff of await activeSignOffsByCode(
    tx,
    userId,
    unsigned.map(({ pullRequestId, stableKey, unit }) => ({
      pullRequestId,
      stableKey,
      semanticHash: unit.semanticHash,
    })),
  )) {
    const code = signedCodeKey({
      pullRequestId: signOff.pullRequestId ?? "",
      stableKey: signOff.stableKey ?? "",
      semanticHash: signOff.semanticHash,
    });
    if (!elsewhere.has(code)) elsewhere.set(code, signOff);
  }
  const heldRows = [
    ...new Set(
      [...elsewhere.values()].flatMap(({ unitId }) => (unitId ? [unitId] : [])),
    ),
  ];
  const heldVersions = new Map(
    heldRows.length === 0
      ? []
      : (
          await tx
            .select({ id: reviewUnits.id, version: reviewSnapshots.version })
            .from(reviewUnits)
            .innerJoin(
              reviewSnapshots,
              eq(reviewSnapshots.id, reviewUnits.snapshotId),
            )
            .where(inArray(reviewUnits.id, heldRows))
        ).map(({ id, version }) => [id, version]),
  );
  for (const { pullRequestId, stableKey, snapshotVersion, unit } of unsigned) {
    const key = revisionKey(unit.id, unit.semanticHash);
    const code = signedCodeKey({
      pullRequestId,
      stableKey,
      semanticHash: unit.semanticHash,
    });
    const signOff = elsewhere.get(code);
    if (!signOff || activeByRevision.has(key)) continue;
    const heldVersion = signOff.unitId
      ? heldVersions.get(signOff.unitId)
      : undefined;
    if (heldVersion !== undefined && heldVersion > snapshotVersion) {
      activeByRevision.set(key, signOff);
      continue;
    }
    const [moved] = await tx
      .update(signOffs)
      .set({ unitId: unit.id })
      .where(eq(signOffs.id, signOff.id))
      .returning();
    const kept = moved ?? signOff;
    elsewhere.set(code, kept);
    activeByRevision.set(key, kept);
  }
}

/** Reports one rejected sign-off exactly as the single-unit mutation always has. */
export function signOffFailure(outcome: SignOffOutcome & { ok: false }) {
  return new TRPCError({ code: outcome.code, message: outcome.message });
}

/** Applies aggregate user and review-session updates once per sign-off request. */
export async function finalizeSignOffs(
  tx: ReviewTransaction,
  userId: string,
  writes: PersistedSignOff[],
) {
  const added = writes.filter((write) => write.added);
  if (added.length === 0) return;

  const sessionGroups = new Map<string, PersistedSignOff[]>();
  for (const write of added) {
    if (!write.input.sessionId) continue;
    const key = `${write.input.sessionId}:${write.snapshotId}:${write.pullRequestId}`;
    const existing = sessionGroups.get(key);
    if (existing) existing.push(write);
    else sessionGroups.set(key, [write]);
  }
  for (const writesForSession of sessionGroups.values()) {
    const first = writesForSession[0];
    if (!first?.input.sessionId) continue;
    const [updatedSession] = await tx
      .update(reviewSessions)
      .set({
        reviewedUnits: sql`${reviewSessions.reviewedUnits} + ${writesForSession.length}`,
        experienceAwarded: sql`${reviewSessions.experienceAwarded} + ${writesForSession.reduce((total, write) => total + write.experience, 0)}`,
      })
      .where(
        and(
          eq(reviewSessions.id, first.input.sessionId),
          eq(reviewSessions.userId, userId),
          eq(reviewSessions.snapshotId, first.snapshotId),
          eq(reviewSessions.pullRequestId, first.pullRequestId),
        ),
      )
      .returning({ id: reviewSessions.id });
    if (!updatedSession) continue;
    const completion = await reviewCompletionCounts(
      tx,
      first.snapshotId,
      userId,
    );
    if (completion.total > 0 && completion.signed >= completion.total) {
      await tx
        .update(reviewSessions)
        .set({ completedAt: new Date() })
        .where(eq(reviewSessions.id, updatedSession.id));
    }
  }
}

export interface PersistedUnreview {
  input: UnreviewInput;
  signOff: typeof signOffs.$inferSelect;
  unit: {
    complexity: number;
    id: string;
    pullRequestId: string;
    snapshotId: string;
    stableKey: string;
    unitStorage: number;
  };
}

export type UnreviewOutcome =
  | { ok: true; unreviewed: false; unitId: string }
  | { ok: true; unreviewed: true; unitId: string; write: PersistedUnreview }
  | { code: "NOT_FOUND"; message: string; ok: false; unitId: string };

/**
 * Invalidates several current sign-offs under one ordered lock scope.
 *
 * The result remains keyed by the unit the client named, even when a carried
 * sign-off also has lineage rows on an older snapshot. This lets an
 * optimistic queue restore only rejected units while the successful members
 * of the same HTTP batch remain undone.
 */
export async function persistUnreviews(
  tx: ReviewTransaction,
  userId: string,
  inputs: UnreviewInput[],
): Promise<Map<string, UnreviewOutcome>> {
  const outcomes = new Map<string, UnreviewOutcome>();
  if (inputs.length === 0) return outcomes;
  const { versions, rest } = await writableVersionsForMember(
    tx,
    userId,
    inputs.map(({ unitId }) => unitId),
  );
  const versionOf = new Map(
    versions.map((version) => [version.requestedId, version]),
  );
  const rowOf = await unitRowIdsOf(tx, rest);
  const onVersions: Array<{ input: UnreviewInput; target: WritableVersion }> =
    [];
  const onRows: UnreviewInput[] = [];
  for (const input of inputs) {
    const target = versionOf.get(input.unitId);
    if (target) {
      onVersions.push({ input, target });
      continue;
    }
    const unitId = rowOf.get(input.unitId);
    if (unitId) onRows.push({ ...input, unitId });
  }
  if (onVersions.length > 0 && onRows.length > 0) {
    await lockReviewerSignOffs(tx, userId, [
      ...onVersions
        .filter(({ target }) => target.authorized && target.current)
        .map(({ target }) => target),
      ...(await pullRequestsOfUnits(
        tx,
        onRows.map(({ unitId }) => unitId),
      )),
    ]);
  }
  for (const [unitId, outcome] of await persistUnreviewsOnVersions(
    tx,
    userId,
    onVersions,
  )) {
    outcomes.set(unitId, outcome);
  }
  const byRow = await persistUnreviewRows(tx, userId, onRows);
  for (const input of inputs) {
    if (versionOf.has(input.unitId)) continue;
    const unitId = rowOf.get(input.unitId);
    const outcome = unitId ? byRow.get(unitId) : undefined;
    if (!outcome) continue;
    outcomes.set(
      input.unitId,
      outcome.ok && outcome.unreviewed
        ? {
            ...outcome,
            unitId: input.unitId,
            write: { ...outcome.write, input },
          }
        : { ...outcome, unitId: input.unitId },
    );
  }
  return outcomes;
}

/**
 * Takes back sign-offs on units read from versions by the code each names,
 * `(pullRequestId, userId, stableKey, semanticHash)`: every active sign-off
 * on that code, wherever it was written, is withdrawn. Only a unit of the
 * revision the pull request is at can be taken back.
 */
async function persistUnreviewsOnVersions(
  tx: ReviewTransaction,
  userId: string,
  entries: ReadonlyArray<{ input: UnreviewInput; target: WritableVersion }>,
): Promise<Map<string, UnreviewOutcome>> {
  const outcomes = new Map<string, UnreviewOutcome>();
  const live = entries.filter(({ input, target }) => {
    if (target.authorized && target.current) return true;
    outcomes.set(input.unitId, {
      code: "NOT_FOUND",
      message: "The review unit could not be returned",
      ok: false,
      unitId: input.unitId,
    });
    return false;
  });
  if (live.length === 0) return outcomes;
  await lockReviewerSignOffs(
    tx,
    userId,
    live.map(({ target }) => target),
  );
  const newest = new Map<string, typeof signOffs.$inferSelect>();
  for (const signOff of await activeSignOffsByCode(
    tx,
    userId,
    live.map(({ target }) => target),
  )) {
    const key = signedCodeKey({
      pullRequestId: signOff.pullRequestId ?? "",
      stableKey: signOff.stableKey ?? "",
      semanticHash: signOff.semanticHash,
    });
    if (!newest.has(key)) newest.set(key, signOff);
  }
  const withdrawnCodes: WritableVersion[] = [];
  for (const { input, target } of live) {
    const signOff = newest.get(signedCodeKey(target));
    if (!signOff) {
      outcomes.set(input.unitId, {
        ok: true,
        unreviewed: false,
        unitId: input.unitId,
      });
      continue;
    }
    withdrawnCodes.push(target);
    outcomes.set(input.unitId, {
      ok: true,
      unreviewed: true,
      unitId: input.unitId,
      write: {
        input,
        signOff,
        unit: {
          complexity: target.complexity,
          id: target.id,
          pullRequestId: target.pullRequestId,
          snapshotId: target.snapshotId,
          stableKey: target.stableKey,
          unitStorage: target.unitStorage,
        },
      },
    });
  }
  const invalidated = await invalidateSignOffsByCode(
    tx,
    userId,
    withdrawnCodes,
  );
  recordSignOffChanges(tx, { removed: invalidated.map(({ id }) => id) });
  return outcomes;
}

/** Withdraws sign-offs on `review_unit` rows; see {@link persistUnreviews}. */
async function persistUnreviewRows(
  tx: ReviewTransaction,
  userId: string,
  inputs: UnreviewInput[],
): Promise<Map<string, UnreviewOutcome>> {
  const outcomes = new Map<string, UnreviewOutcome>();
  if (inputs.length === 0) return outcomes;
  const requestedIds = [...new Set(inputs.map(({ unitId }) => unitId))];
  const requestedUnits = await resolveUnitsForMember(
    tx,
    userId,
    requestedIds,
    ({ unit, pullRequest }) => ({
      complexity: unit.complexity,
      id: unit.id,
      pullRequestId: pullRequest.id,
      repositoryId: pullRequest.repositoryId,
      number: pullRequest.number,
      externalId: pullRequest.externalId,
      semanticHash: unit.semanticHash,
      snapshotId: unit.snapshotId,
      stableKey: unit.stableKey,
      // How the snapshot is read, not the row-backed view of it.
      unitStorage: reviewSnapshots.unitStorage,
    }),
    { currentRevision: true, readFrom: "rows" },
  );
  const requestedById = new Map(requestedUnits.map((unit) => [unit.id, unit]));
  for (const input of inputs) {
    if (!requestedById.has(input.unitId)) {
      outcomes.set(input.unitId, {
        code: "NOT_FOUND",
        message: "The review unit could not be returned",
        ok: false,
        unitId: input.unitId,
      });
    }
  }
  if (requestedUnits.length === 0) return outcomes;

  await lockReviewerSignOffs(tx, userId, requestedUnits);
  const lockKeys = requestedUnits
    .map(({ id }) => `${id}:${userId}`)
    .sort()
    .map((key) => sql`${key}`);
  await tx.execute(
    sql`select pg_advisory_xact_lock(hashtext(key)) from unnest(array[${sql.join(
      lockKeys,
      sql`, `,
    )}]::text[]) as locks(key)`,
  );

  const activeSignOffs = await activeSignOffsOnUnits(
    tx,
    userId,
    requestedUnits.map(({ id }) => id),
    { newestFirst: true },
  );
  const activeByUnitId = new Map<string, (typeof activeSignOffs)[number]>();
  for (const signOff of activeSignOffs) {
    if (!activeByUnitId.has(signOff.unitId)) {
      activeByUnitId.set(signOff.unitId, signOff);
    }
  }

  const writes: PersistedUnreview[] = [];
  for (const input of inputs) {
    const unit = requestedById.get(input.unitId);
    if (!unit) continue;
    const signOff = activeByUnitId.get(unit.id);
    if (!signOff || signOff.semanticHash !== unit.semanticHash) {
      outcomes.set(input.unitId, {
        ok: true,
        unreviewed: false,
        unitId: input.unitId,
      });
      continue;
    }
    const write = { input, signOff, unit };
    writes.push(write);
    outcomes.set(input.unitId, {
      ok: true,
      unreviewed: true,
      unitId: input.unitId,
      write,
    });
  }
  if (writes.length === 0) return outcomes;

  const lineageScopes = new Map<string, Set<string>>();
  for (const { unit } of writes) {
    const stableKeys = lineageScopes.get(unit.pullRequestId) ?? new Set();
    stableKeys.add(unit.stableKey);
    lineageScopes.set(unit.pullRequestId, stableKeys);
  }
  const lineageUnits = await unitsWithStableKeys(
    tx,
    [...lineageScopes].map(([pullRequestId, stableKeys]) => ({
      pullRequestId,
      stableKeys: [...stableKeys],
    })),
  );
  const lineageIds = new Map<string, string[]>();
  for (const unit of lineageUnits) {
    const key = revisionKey(unit.pullRequestId, unit.stableKey);
    lineageIds.set(key, [...(lineageIds.get(key) ?? []), unit.id]);
  }
  const invalidated = await tx
    .update(signOffs)
    .set({ invalidatedAt: new Date() })
    .where(
      and(
        eq(signOffs.userId, userId),
        isNull(signOffs.invalidatedAt),
        or(
          ...writes.map(({ signOff, unit }) =>
            and(
              inArray(
                signOffs.unitId,
                lineageIds.get(
                  revisionKey(unit.pullRequestId, unit.stableKey),
                ) ?? [unit.id],
              ),
              eq(signOffs.semanticHash, signOff.semanticHash),
              // Compare the event timestamps inside PostgreSQL: reading one
              // through a JavaScript Date discards its microsecond precision.
              eq(
                signOffs.signedOffAt,
                tx
                  .select({ signedOffAt: signOffs.signedOffAt })
                  .from(signOffs)
                  .where(eq(signOffs.id, signOff.id)),
              ),
            ),
          ),
        ),
      ),
    )
    .returning({ id: signOffs.id });
  recordSignOffChanges(tx, { removed: invalidated.map(({ id }) => id) });
  return outcomes;
}

/** Applies review-session and aggregate updates once for an undo batch. */
export async function finalizeUnreviews(
  tx: ReviewTransaction,
  userId: string,
  writes: PersistedUnreview[],
) {
  if (writes.length === 0) return;
  const sessionGroups = new Map<string, PersistedUnreview[]>();
  for (const write of writes) {
    if (!write.input.sessionId) continue;
    const key = `${write.input.sessionId}:${write.unit.snapshotId}`;
    sessionGroups.set(key, [...(sessionGroups.get(key) ?? []), write]);
  }
  for (const writesForSession of sessionGroups.values()) {
    const first = writesForSession[0];
    if (!first?.input.sessionId) continue;
    const session = await tx.query.reviewSessions.findFirst({
      where: and(
        eq(reviewSessions.id, first.input.sessionId),
        eq(reviewSessions.userId, userId),
        eq(reviewSessions.snapshotId, first.unit.snapshotId),
      ),
    });
    if (!session) continue;
    const inSession = writesForSession.filter(
      ({ signOff }) => signOff.signedOffAt >= session.startedAt,
    );
    if (inSession.length === 0) continue;
    const experience = inSession.reduce(
      (total, { signOff, unit }) =>
        total + reviewExperience(unit.complexity, signOff.durationSeconds),
      0,
    );
    await tx
      .update(reviewSessions)
      .set({
        reviewedUnits: sql`greatest(${reviewSessions.reviewedUnits} - ${inSession.length}, 0)`,
        experienceAwarded: sql`greatest(${reviewSessions.experienceAwarded} - ${experience}, 0)`,
        completedAt: null,
      })
      .where(eq(reviewSessions.id, session.id));
  }
}

/**
 * Records one reviewer's wait on every named unit of a single snapshot.
 *
 * Each wait watches that unit's own conversation. A unit with no thread of
 * its own cannot be paused, because there is nothing for a later poll to
 * notice having moved.
 */
export async function beginReviewWaits(
  db: typeof database,
  userId: string,
  requested: string[],
) {
  const { versions, rest } = await writableVersionsForMember(
    db,
    userId,
    requested,
  );
  if (versions.length > 0 && rest.length === 0) {
    return beginReviewWaitsOnVersions(db, userId, versions);
  }
  const rowOf = await unitRowIdsOf(db, requested);
  const unitIds = [...new Set(requested.map((id) => rowOf.get(id) ?? id))];
  const clientIdOf = new Map(
    requested.map((id) => [rowOf.get(id) ?? id, id] as const),
  );
  const waits = await beginReviewWaitsOnRows(db, userId, unitIds);
  return waits.map((wait) => ({
    ...wait,
    unitId: clientIdOf.get(wait.unitId) ?? wait.unitId,
  }));
}

/** Pauses review of `review_unit` rows; see {@link beginReviewWaits}. */
async function beginReviewWaitsOnRows(
  db: typeof database,
  userId: string,
  unitIds: string[],
) {
  const scopes = await resolveUnitsWithProviderForMember(
    db,
    userId,
    unitIds,
    ({ unit, snapshot, pullRequest, repository, connection }) => ({
      unitId: unit.id,
      path: unit.path,
      startLine: unit.startLine,
      endLine: unit.endLine,
      stableKey: unit.stableKey,
      contentHash: unit.contentHash,
      snapshotId: unit.snapshotId,
      pullRequestId: pullRequest.id,
      snapshotHeadSha: snapshot.headSha,
      snapshotBaseSha: snapshot.baseSha,
      pullRequestNumber: pullRequest.number,
      headSha: pullRequest.headSha,
      baseSha: pullRequest.baseSha,
      repositoryExternalId: repository.externalId,
      connection,
    }),
    { readFrom: "rows" },
  );
  const units = [
    ...new Map(scopes.map((scope) => [scope.unitId, scope])).values(),
  ];
  const [scope] = units;
  if (!scope || units.length !== unitIds.length) {
    throw new TRPCError({ code: "NOT_FOUND" });
  }
  if (
    scope.snapshotHeadSha !== scope.headSha ||
    scope.snapshotBaseSha !== scope.baseSha
  ) {
    throw new TRPCError({
      code: "CONFLICT",
      message: "Synchronize the pull request before waiting for a response",
    });
  }
  if (!scope.connection) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "Local comments do not have provider response threads",
    });
  }
  const provider = await providerForConnection(db, scope.connection);
  let threads: Awaited<ReturnType<typeof provider.listInlineCommentThreads>>;
  try {
    threads = await provider.listInlineCommentThreads(
      scope.repositoryExternalId,
      scope.pullRequestNumber,
    );
  } catch (cause) {
    throw new TRPCError({
      code: "BAD_GATEWAY",
      message: providerSyncErrorMessage(scope.connection.provider, cause),
      cause,
    });
  }
  const allSnapshotUnits = await loadSnapshotUnits(
    db,
    { snapshotId: scope.snapshotId },
    {
      columns: {
        id: true,
        path: true,
        kind: true,
        startLine: true,
        endLine: true,
      },
      order: "none",
      readFrom: "rows",
    },
  );
  const snapshotUnits = allSnapshotUnits.filter(({ kind }) => kind !== "file");
  const localComments = await db
    .select({
      // The filter keeps only comments on one of these rows.
      unitId: sql<string>`${reviewComments.unitId}`,
      providerExternalId: reviewComments.providerExternalId,
    })
    .from(reviewComments)
    .where(
      and(
        eq(reviewComments.status, "published"),
        inArray(
          reviewComments.unitId,
          snapshotUnits.map(({ id }) => id),
        ),
      ),
    );
  const explicitlyAssignedUnitByThreadId = new Map(
    localComments.flatMap((comment) =>
      comment.providerExternalId
        ? [[comment.providerExternalId, comment.unitId] as const]
        : [],
    ),
  );
  const assignedThreads = assignProviderThreadsToUnits(
    threads,
    snapshotUnits,
    explicitlyAssignedUnitByThreadId,
  );
  const waited = units.map((unit) => ({
    unit,
    activity: providerActivityForUnit(
      assignedThreads.filter((thread) => thread.unitId === unit.unitId),
      unit,
    ),
  }));
  if (waited.every(({ activity }) => activity.providerThreadIds.length === 0)) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message:
        "This unit needs a live provider conversation before it can await a response",
    });
  }

  return reviewStatsTransaction(db, userId, async (tx) => {
    await lockWaitedCodes(tx, userId, units);
    // Waiting on a response takes the review back as an undo does, including
    // the copies that earlier snapshots still hold.
    await withdrawSignOffs(
      tx,
      userId,
      units.map(({ unitId }) => unitId),
    );
    // Withdrawing took the publication lock, which retirement needs, so a
    // retired snapshot is refused here instead of gaining a wait.
    await holdPublishedUnits(
      tx,
      units.map(({ unitId }) => unitId),
    );
    await requireCurrentSnapshots(
      tx,
      units.map(({ snapshotId }) => snapshotId),
    );
    const waitingSince = new Date();
    const written: (typeof reviewWaits.$inferSelect & { unitId: string })[] =
      [];
    for (const { unit, activity } of waited) {
      const wait = await restartReviewWait(tx, userId, unit.unitId, unit, {
        providerThreadIds: activity.providerThreadIds,
        observedCommentIds: activity.observedCommentIds,
        waitingSince,
      });
      written.push({ ...wait, unitId: unit.unitId });
    }
    return written;
  });
}

/**
 * Refuses a wait on a snapshot that is no longer the pull request's newest,
 * or whose head the pull request moved past, while the provider was asked
 * for its conversations, as the check before asking does: the wait would
 * watch code the pull request no longer shows. A snapshot can be replaced at
 * the same head, by a newer analysis. Publication moves the head and adds
 * snapshots under the publication lock the caller holds, so none can follow
 * this check before the wait is written.
 */
async function requireCurrentSnapshots(
  tx: ReviewTransaction,
  snapshotIds: readonly string[],
) {
  const unique = [...new Set(snapshotIds)];
  const newer = alias(reviewSnapshots, "newer_snapshot");
  const current = await tx
    .select({ id: reviewSnapshots.id })
    .from(reviewSnapshots)
    .innerJoin(pullRequests, eq(pullRequests.id, reviewSnapshots.pullRequestId))
    .where(
      and(
        inArray(reviewSnapshots.id, unique),
        eq(reviewSnapshots.headSha, pullRequests.headSha),
        eq(reviewSnapshots.baseSha, pullRequests.baseSha),
        notExists(
          tx
            .select({ id: newer.id })
            .from(newer)
            .where(
              and(
                eq(newer.pullRequestId, reviewSnapshots.pullRequestId),
                gt(newer.version, reviewSnapshots.version),
              ),
            ),
        ),
      ),
    );
  if (current.length !== unique.length) {
    throw new TRPCError({
      code: "CONFLICT",
      message: "Synchronize the pull request before waiting for a response",
    });
  }
}

/**
 * Takes the lock of each code a reviewer starts waiting on, sorted, because
 * two reviewers pausing overlapping sets would otherwise take the same locks
 * in opposite orders and deadlock.
 */
async function lockWaitedCodes(
  tx: ReviewTransaction,
  userId: string,
  codes: readonly WaitedCode[],
) {
  for (const key of [
    ...new Set(
      codes.map(
        ({ pullRequestId, stableKey, contentHash }) =>
          `review-wait:${pullRequestId}:${stableKey}:${contentHash}:${userId}`,
      ),
    ),
  ].sort()) {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${key}))`);
  }
}

/** What starting to wait on a code records. */
interface WaitState {
  providerThreadIds: string[];
  observedCommentIds: string[];
  waitingSince: Date;
}

/**
 * Starts a reviewer's wait on one code over, or begins one, under the lock
 * {@link lockWaitedCodes} took for it.
 *
 * A reviewer waits on any code once, wherever the wait was written, so a
 * wait already on the code starts over with the conversations found now.
 * When `unitId` names the `review_unit` row of the snapshot the reviewer
 * waits in, the wait moves onto it, so a read of that snapshot's rows finds
 * it; a snapshot without rows leaves the wait where it is. Otherwise a new
 * wait is written, on `unitId`.
 */
async function restartReviewWait(
  tx: ReviewTransaction,
  userId: string,
  unitId: string | null,
  code: WaitedCode,
  state: WaitState,
) {
  const restarted = await tx
    .update(reviewWaits)
    .set(state)
    .where(and(eq(reviewWaits.userId, userId), reviewWaitsOnCodes([code])))
    .returning();
  const kept = restarted.find((wait) => wait.unitId === unitId) ?? restarted[0];
  if (kept) {
    if (!unitId || kept.unitId === unitId) return kept;
    const [moved] = await tx
      .update(reviewWaits)
      .set({ unitId })
      .where(eq(reviewWaits.id, kept.id))
      .returning();
    if (moved) return moved;
  }
  // A wait written before waits had review keys still sits on its row, and a
  // reviewer waits on a row once, so that wait starts over with the keys.
  const [wait] = await tx
    .insert(reviewWaits)
    .values({
      unitId,
      userId,
      pullRequestId: code.pullRequestId,
      stableKey: code.stableKey,
      contentHash: code.contentHash,
      ...state,
    })
    .onConflictDoUpdate({
      target: [reviewWaits.unitId, reviewWaits.userId],
      set: {
        pullRequestId: code.pullRequestId,
        stableKey: code.stableKey,
        contentHash: code.contentHash,
        ...state,
      },
    })
    .returning();
  if (!wait) {
    throw new TRPCError({
      code: "INTERNAL_SERVER_ERROR",
      message: "The waiting state could not be saved",
    });
  }
  return wait;
}

/**
 * Pauses review of units read from versions; see {@link beginReviewWaits}.
 *
 * A wait is keyed by the code it watches, `(pullRequestId, userId,
 * stableKey, contentHash)`, and starts over wherever it was written; see
 * {@link restartReviewWait}.
 */
async function beginReviewWaitsOnVersions(
  db: typeof database,
  userId: string,
  versions: readonly WritableVersion[],
) {
  const [scope] = versions;
  if (!scope || versions.some(({ authorized }) => !authorized)) {
    throw new TRPCError({ code: "NOT_FOUND" });
  }
  if (
    versions.some(
      ({ current, snapshotId }) => !current || snapshotId !== scope.snapshotId,
    )
  ) {
    throw new TRPCError({
      code: "CONFLICT",
      message: "Synchronize the pull request before waiting for a response",
    });
  }
  const [subject] = await db
    .select({
      pullRequestNumber: pullRequests.number,
      repositoryExternalId: repositories.externalId,
      connection: providerConnections,
    })
    .from(pullRequests)
    .innerJoin(repositories, eq(pullRequests.repositoryId, repositories.id))
    .leftJoin(
      providerConnections,
      eq(repositories.connectionId, providerConnections.id),
    )
    .where(eq(pullRequests.id, scope.pullRequestId))
    .limit(1);
  if (!subject) throw new TRPCError({ code: "NOT_FOUND" });
  const connection = subject.connection;
  if (!connection) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "Local comments do not have provider response threads",
    });
  }
  const provider = await providerForConnection(db, connection);
  let threads: Awaited<ReturnType<typeof provider.listInlineCommentThreads>>;
  try {
    threads = await provider.listInlineCommentThreads(
      subject.repositoryExternalId,
      subject.pullRequestNumber,
    );
  } catch (cause) {
    throw new TRPCError({
      code: "BAD_GATEWAY",
      message: providerSyncErrorMessage(connection.provider, cause),
      cause,
    });
  }
  const [allSnapshotUnits, ledger] = await Promise.all([
    loadSnapshotUnits(
      db,
      { snapshotId: scope.snapshotId, unitStorage: scope.unitStorage },
      {
        columns: {
          id: true,
          path: true,
          kind: true,
          startLine: true,
          endLine: true,
        },
        order: "none",
      },
    ),
    publishedPullRequestComments(db, scope.pullRequestId),
  ]);
  const snapshotUnits = allSnapshotUnits.filter(({ kind }) => kind !== "file");
  const unitById = new Map(snapshotUnits.map((unit) => [unit.id, unit]));
  const explicitlyAssignedUnitByThreadId = new Map(
    ledger.flatMap((comment) =>
      comment.providerExternalId && unitById.has(comment.unitId)
        ? [[comment.providerExternalId, comment.unitId] as const]
        : [],
    ),
  );
  const assignedThreads = assignProviderThreadsToUnits(
    threads,
    snapshotUnits,
    explicitlyAssignedUnitByThreadId,
  );
  const waited = versions.map((version) => {
    const unit = unitById.get(version.id);
    if (!unit) throw new TRPCError({ code: "NOT_FOUND" });
    return {
      version,
      activity: providerActivityForUnit(
        assignedThreads.filter((thread) => thread.unitId === version.id),
        unit,
      ),
    };
  });
  if (waited.every(({ activity }) => activity.providerThreadIds.length === 0)) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message:
        "This unit needs a live provider conversation before it can await a response",
    });
  }

  return reviewStatsTransaction(db, userId, async (tx) => {
    await lockWaitedCodes(tx, userId, versions);
    // Waiting on a response takes the review of the code back, wherever it
    // was written.
    await withdrawSignOffsOfVersions(tx, userId, versions);
    // Withdrawing took the publication lock, which retirement needs, so a
    // retired snapshot is refused here instead of gaining a wait.
    await holdPublishedSnapshots(tx, [scope.snapshotId]);
    await requireCurrentSnapshots(tx, [scope.snapshotId]);
    const rowOf = await requireLegacyUnitRows(tx, versions);
    const waitingSince = new Date();
    const written: (typeof reviewWaits.$inferSelect & { unitId: string })[] =
      [];
    for (const { version, activity } of waited) {
      const wait = await restartReviewWait(
        tx,
        userId,
        rowOf(version),
        version,
        {
          providerThreadIds: activity.providerThreadIds,
          observedCommentIds: activity.observedCommentIds,
          waitingSince,
        },
      );
      written.push({ ...wait, unitId: version.requestedId });
    }
    return written;
  });
}
