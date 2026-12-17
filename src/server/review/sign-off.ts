import "server-only";

import { TRPCError } from "@trpc/server";
import { and, eq, exists, inArray, isNull, lte, or, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import {
  pullRequests,
  repositories,
  reviewComments,
  reviewConceptDependencies,
  reviewConceptLayouts,
  reviewConceptMembers,
  reviewConcepts,
  reviewSessions,
  reviewSnapshots,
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
  holdPublishedUnits,
  RETIRED_SNAPSHOT_MESSAGE,
} from "./published-snapshots";
import {
  activeSignOffsOnCode,
  activeSignOffsOnUnits,
  activeSignOffsWithUnits,
  conceptMemberUnits,
  type LatestMember,
  latestMembersByStableKey,
  loadSnapshotUnits,
  pullRequestsOfUnits,
  resolveUnitsForMember,
  resolveUnitsWithProviderForMember,
  reviewKeysOfUnits,
  signOffTarget,
  unitRowIdsOf,
  unitsWithStableKeys,
  unitVersionsOfUnits,
  waitingUnits,
} from "./snapshot-units";
import { readsUnitVersions, reviewUnitStorageMode } from "./unit-storage-mode";
import {
  assignProviderThreadsToUnits,
  providerActivityForUnit,
} from "./waiting";

type ReviewTransaction = Parameters<
  Parameters<(typeof database)["transaction"]>[0]
>[0];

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
   * The `review_unit` row the sign-off counts for. Read from versions, the
   * sign-off can sit on another revision's row that holds the same code.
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
    resolved = { ...personal, pullRequestId: candidate.pullRequestId };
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
  // grouping editable again for this reviewer. Read from versions, that layout
  // only locks the baseline and shows its concepts; read from rows, it is a
  // copy of the baseline.
  if (reviewUnitStorageMode() === "versioned") {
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
  const baselineConceptIds = baselineConcepts.map(({ id }) => id);
  const [baselineMembers, baselineDependencies] = baselineConceptIds.length
    ? await Promise.all([
        tx
          .select()
          .from(reviewConceptMembers)
          .where(inArray(reviewConceptMembers.conceptId, baselineConceptIds)),
        tx
          .select()
          .from(reviewConceptDependencies)
          .where(
            inArray(reviewConceptDependencies.conceptId, baselineConceptIds),
          ),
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
 * Publication copies each active sign-off onto the new snapshot, so a sign-off
 * write that ran beside it could be copied in its old state: an undone review
 * would come back active on the new snapshot. This coordinates with the
 * publication step only, not with a sync's downloads or analysis. Callers
 * take it after their pull-request sign-off locks.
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
 * Withdraws the reviewer's active sign-offs on these units together with the
 * copies of the same reviews on the pull request's other snapshots.
 *
 * A copy is a sign-off on a unit with the same stable key in the same pull
 * request, with the same semantic hash and sign-off time; synchronization
 * makes one for every review it carries onto a new snapshot. Leaving a copy
 * active would keep the review counted after it was taken back. Read from
 * versions, a unit also shows as signed off by a review of its code that
 * another revision's row holds, as after the code returned to what was
 * signed, so that review and every copy of it on the same code are withdrawn
 * too. Returns the sign-offs that were active on the named units, each named
 * by the unit it was active on.
 */
export async function withdrawSignOffs(
  tx: ReviewTransaction,
  userId: string,
  unitIds: readonly string[],
) {
  if (unitIds.length === 0) return [];
  const scopes = await pullRequestsOfUnits(tx, unitIds);
  for (const pullRequestId of scopes
    .map(({ pullRequestId }) => pullRequestId)
    .sort()) {
    await tx.execute(
      sql`select pg_advisory_xact_lock(hashtext(${`review-signoffs:${pullRequestId}:${userId}`}))`,
    );
  }
  await holdSnapshotPublication(tx, scopes);
  const active = await activeSignOffsWithUnits(tx, userId, unitIds);
  const byCode = reviewUnitStorageMode() === "versioned";
  const codes = byCode ? await reviewKeysOfUnits(tx, unitIds) : [];
  const signedUnits = new Set(active.map(({ unitId }) => unitId));
  const codeOf = new Map(codes.map((unit) => [unit.id, unit]));
  for (const { unitId, signOff } of await activeSignOffsOnCode(
    tx,
    userId,
    codes.filter(({ id }) => !signedUnits.has(id)),
  )) {
    const unit = codeOf.get(unitId);
    if (!unit || signedUnits.has(unitId)) continue;
    signedUnits.add(unitId);
    active.push({
      id: signOff.id,
      unitId,
      signedOffAt: signOff.signedOffAt,
      durationSeconds: signOff.durationSeconds,
      complexity: unit.complexity,
      pullRequestId: unit.pullRequestId,
      stableKey: unit.stableKey,
    });
  }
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
        or(
          and(
            inArray(signOffs.unitId, [
              ...new Set([...unitIds, ...lineage.map(({ id }) => id)]),
            ]),
            or(
              inArray(signOffs.id, activeIds),
              // Compare the timestamps inside PostgreSQL: reading one through
              // a JavaScript Date discards its microsecond precision.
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
          // Every review of a signed unit's code, wherever written, for a
          // unit whose snapshot shows review state by code.
          ...codes
            .filter(
              (unit) => signedUnits.has(unit.id) && readsUnitVersions(unit),
            )
            .map((unit) =>
              and(
                eq(signOffs.pullRequestId, unit.pullRequestId),
                eq(signOffs.stableKey, unit.stableKey),
                eq(signOffs.semanticHash, unit.semanticHash),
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
 * `rows` says the inputs already name `review_unit` rows.
 */
export async function persistSignOffs(
  tx: ReviewTransaction,
  userId: string,
  inputs: SignOffInput[],
  options: { rows?: boolean } = {},
): Promise<Map<string, SignOffOutcome>> {
  if (options.rows) return persistSignOffRows(tx, userId, inputs);
  const rowOf = await unitRowIdsOf(
    tx,
    inputs.map(({ unitId }) => unitId),
  );
  const byRow = await persistSignOffRows(
    tx,
    userId,
    inputs.flatMap((input) => {
      const unitId = rowOf.get(input.unitId);
      return unitId ? [{ ...input, unitId }] : [];
    }),
  );
  const outcomes = new Map<string, SignOffOutcome>();
  for (const input of inputs) {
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

  // A sync must either carry this sign-off or finish before we resolve its
  // successor.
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
        message:
          "The latest review unit is waiting for a provider response and cannot be signed off yet.",
      });
    }
  }
  const activeSignOffs = await activeSignOffsOnUnits(tx, userId, targetUnitIds);
  const activeByRevision = new Map<string, (typeof activeSignOffs)[number]>();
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

  // One insert per unit, credited to the first request that reached it, so a
  // set naming two revisions of one unit behaves as it did one at a time.
  const claimants = new Map<string, SignOffInput>();
  const pendingInserts: ResolvedSignOff[] = [];
  for (const entry of resolved) {
    const key = revisionKey(entry.unit.id, entry.unit.semanticHash);
    if (activeByRevision.has(key) || claimants.has(entry.unit.id)) continue;
    claimants.set(entry.unit.id, entry.input);
    pendingInserts.push(entry);
  }
  const insertedByUnit = new Map<string, (typeof activeSignOffs)[number]>();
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
    for (const signOff of written) insertedByUnit.set(signOff.unitId, signOff);
    recordSignOffChanges(tx, {
      added: written.map(({ id }) => id),
      removed: replaced.map(({ id }) => id),
    });
  }

  for (const entry of resolved) {
    const existing = activeByRevision.get(
      revisionKey(entry.unit.id, entry.unit.semanticHash),
    );
    const signOff = existing ?? insertedByUnit.get(entry.unit.id);
    if (!signOff) {
      throw new TRPCError({
        code: "INTERNAL_SERVER_ERROR",
        message: "The sign-off could not be saved",
      });
    }
    outcomes.set(entry.input.unitId, {
      ok: true,
      write: {
        added: !existing && claimants.get(entry.unit.id) === entry.input,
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
  const rowOf = await unitRowIdsOf(
    tx,
    inputs.map(({ unitId }) => unitId),
  );
  const byRow = await persistUnreviewRows(
    tx,
    userId,
    inputs.flatMap((input) => {
      const unitId = rowOf.get(input.unitId);
      return unitId ? [{ ...input, unitId }] : [];
    }),
  );
  const outcomes = new Map<string, UnreviewOutcome>();
  for (const input of inputs) {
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

  for (const pullRequestId of [
    ...new Set(requestedUnits.map(({ pullRequestId }) => pullRequestId)),
  ].sort()) {
    await tx.execute(
      sql`select pg_advisory_xact_lock(hashtext(${`review-signoffs:${pullRequestId}:${userId}`}))`,
    );
  }
  await holdSnapshotPublication(tx, requestedUnits);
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
  // Read from versions, a unit shows as signed off by a sign-off on its code
  // that an earlier revision's row holds, and taking it back withdraws that.
  const onCode = new Set<string>();
  for (const { unitId, signOff } of await activeSignOffsOnCode(
    tx,
    userId,
    requestedUnits.filter(
      ({ id, semanticHash }) =>
        activeByUnitId.get(id)?.semanticHash !== semanticHash,
    ),
  )) {
    if (onCode.has(unitId)) continue;
    onCode.add(unitId);
    activeByUnitId.set(unitId, signOff);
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
          // Every copy of the review on the same code, wherever written, for
          // a unit whose snapshot shows review state by code.
          ...writes
            .filter(({ unit }) => readsUnitVersions(unit))
            .map(({ signOff, unit }) =>
              and(
                eq(signOffs.pullRequestId, unit.pullRequestId),
                eq(signOffs.stableKey, unit.stableKey),
                eq(signOffs.semanticHash, signOff.semanticHash),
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
      unitId: reviewComments.unitId,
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
    // Sorted, because two reviewers pausing overlapping sets would otherwise
    // take the same per-unit locks in opposite orders and deadlock.
    for (const unitId of [...unitIds].sort()) {
      await tx.execute(
        sql`select pg_advisory_xact_lock(hashtext(${`${unitId}:${userId}:wait`}))`,
      );
    }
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
    const waitingSince = new Date();
    const written: (typeof reviewWaits.$inferSelect)[] = [];
    for (const { unit, activity } of waited) {
      const [wait] = await tx
        .insert(reviewWaits)
        .values({
          unitId: unit.unitId,
          userId,
          pullRequestId: unit.pullRequestId,
          stableKey: unit.stableKey,
          contentHash: unit.contentHash,
          providerThreadIds: activity.providerThreadIds,
          observedCommentIds: activity.observedCommentIds,
          waitingSince,
        })
        .onConflictDoUpdate({
          target: [reviewWaits.unitId, reviewWaits.userId],
          set: {
            pullRequestId: unit.pullRequestId,
            stableKey: unit.stableKey,
            contentHash: unit.contentHash,
            providerThreadIds: activity.providerThreadIds,
            observedCommentIds: activity.observedCommentIds,
            waitingSince,
          },
        })
        .returning();
      if (!wait) {
        throw new TRPCError({
          code: "INTERNAL_SERVER_ERROR",
          message: "The waiting state could not be saved",
        });
      }
      written.push(wait);
    }
    return written;
  });
}
