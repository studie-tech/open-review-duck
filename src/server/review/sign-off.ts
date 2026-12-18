import "server-only";

import { TRPCError } from "@trpc/server";
import {
  and,
  eq,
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
  reviewConceptLayouts,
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
  holdPublishedSnapshots,
  RETIRED_SNAPSHOT_MESSAGE,
} from "./published-snapshots";
import {
  activeSignOffsByCode,
  conceptMemberUnits,
  invalidateSignOffsByCode,
  latestVersionsOf,
  loadSnapshotUnits,
  publishedPullRequestComments,
  reviewKeysOfVersions,
  reviewWaitsOnCodes,
  type SignedCode,
  signedCodeKey,
  signOffTarget,
  type WaitedCode,
  type WritableVersion,
  waitingUnits,
  writableVersionsForMember,
} from "./snapshot-units";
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
  /** The unit version the sign-off counts for. */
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
  // grouping editable again for this reviewer. That layout only locks the
  // baseline and shows its concepts.
  await tx.insert(reviewConceptLayouts).values({
    snapshotId: concept.snapshotId,
    userId,
    source: concept.layoutSource,
    version: concept.layoutVersion,
    baseLayoutId: concept.layoutId,
    lockedAt,
  });
}

/**
 * Waits for, and then holds off, snapshot publication of these pull requests
 * and monitored branches.
 *
 * A write resolves the units it names against the newest published snapshot,
 * and publication ends the waits on code it changes, so a write that ran
 * beside it could sign off code that just changed or start a wait that
 * publication would have ended. Retention takes the same lock before it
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
 * Withdraws the reviewer's active sign-offs on the code of these units.
 *
 * A unit is signed off by a review of its code, its `(pullRequestId,
 * stableKey, semanticHash)`, wherever that review was written, so every
 * active sign-off with that key is withdrawn; leaving one active would keep
 * the review counted after it was taken back. Returns the sign-offs that were
 * active on the named units, each named by the unit it was active on.
 */
export async function withdrawSignOffs(
  tx: ReviewTransaction,
  userId: string,
  unitIds: readonly string[],
): Promise<WithdrawnSignOff[]> {
  if (unitIds.length === 0) return [];
  const versions = await reviewKeysOfVersions(tx, unitIds);
  await lockReviewerSignOffs(tx, userId, versions);
  return withdrawSignOffsByCode(tx, userId, versions);
}

/**
 * Withdraws the reviewer's active sign-offs on the code of these versions,
 * as {@link withdrawSignOffs} does.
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
 * Persists authorized sign-offs in set-at-a-time steps so a batch or concept
 * holds its advisory locks for a fixed number of round trips.
 *
 * Inputs name units by their versions, and the outcomes stay keyed by those
 * ids; an input that names no version gets no outcome. A unit is signed off
 * by its code (see {@link persistSignOffsOnVersions}), on the snapshot the
 * request came from: `snapshotId`, else the snapshot of the input's review
 * session, when that snapshot lists it.
 */
export async function persistSignOffs(
  tx: ReviewTransaction,
  userId: string,
  inputs: SignOffInput[],
  options: { snapshotId?: string } = {},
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
  const { versions } = await writableVersionsForMember(
    tx,
    userId,
    inputs.map(({ unitId }) => unitId),
    requestedIn,
  );
  const versionOf = new Map(
    versions.map((version) => [version.requestedId, version]),
  );
  return persistSignOffsOnVersions(
    tx,
    userId,
    inputs.flatMap((input) => {
      const target = versionOf.get(input.unitId);
      return target ? [{ input, target }] : [];
    }),
  );
}

/**
 * Persists sign-offs keyed by the code each names: `(pullRequestId, userId,
 * stableKey, semanticHash)`.
 *
 * A code the reviewer already holds an active sign-off on, wherever it was
 * written, adds nothing. Otherwise one sign-off is written per code, on the
 * newest member with the unit's stable key when that member is an unchanged
 * successor (see {@link signOffTarget}), else on the version the reviewer
 * named. Outcomes are keyed by the ids the inputs name.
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

  // Code the reviewer waits on a provider response for is not signed off,
  // whether it is the code they named or the successor it moves to.
  if (
    (
      await waitingUnits(
        tx,
        userId,
        live.flatMap(({ target, unit }) => [
          {
            id: target.id,
            pullRequestId: target.pullRequestId,
            stableKey: target.stableKey,
            contentHash: target.contentHash,
          },
          {
            id: unit.id,
            pullRequestId: target.pullRequestId,
            stableKey: target.stableKey,
            contentHash: unit.contentHash,
          },
        ]),
        { limit: 1 },
      )
    ).length > 0
  ) {
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message: LATEST_UNIT_WAITING_MESSAGE,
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
    const written = await tx
      .insert(signOffs)
      .values(
        pendingInserts.map(({ input, target, unit }) => {
          return {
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
  };
}

export type UnreviewOutcome =
  | { ok: true; unreviewed: false; unitId: string }
  | { ok: true; unreviewed: true; unitId: string; write: PersistedUnreview }
  | { code: "NOT_FOUND"; message: string; ok: false; unitId: string };

/**
 * Invalidates several current sign-offs under one ordered lock scope.
 *
 * The result remains keyed by the unit the client named, even when the
 * sign-off it takes back was written on an older snapshot. This lets an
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
  const { versions } = await writableVersionsForMember(
    tx,
    userId,
    inputs.map(({ unitId }) => unitId),
  );
  const versionOf = new Map(
    versions.map((version) => [version.requestedId, version]),
  );
  return persistUnreviewsOnVersions(
    tx,
    userId,
    inputs.flatMap((input) => {
      const target = versionOf.get(input.unitId);
      return target ? [{ input, target }] : [];
    }),
  );
}

/**
 * Takes back sign-offs by the code each names, `(pullRequestId, userId,
 * stableKey, semanticHash)`: every active sign-off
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
  if (rest.length > 0) throw new TRPCError({ code: "NOT_FOUND" });
  return beginReviewWaitsOnVersions(db, userId, versions);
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
 */
async function restartReviewWait(
  tx: ReviewTransaction,
  userId: string,
  code: WaitedCode,
  state: WaitState,
) {
  const [restarted] = await tx
    .update(reviewWaits)
    .set(state)
    .where(and(eq(reviewWaits.userId, userId), reviewWaitsOnCodes([code])))
    .returning();
  if (restarted) return restarted;
  const [wait] = await tx
    .insert(reviewWaits)
    .values({
      userId,
      pullRequestId: code.pullRequestId,
      stableKey: code.stableKey,
      contentHash: code.contentHash,
      ...state,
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
 * Pauses review of these units; see {@link beginReviewWaits}.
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
      },
    ),
    publishedPullRequestComments(db, scope.pullRequestId),
  ]);
  const snapshotUnits = allSnapshotUnits.filter(({ kind }) => kind !== "file");
  const unitById = new Map(snapshotUnits.map((unit) => [unit.id, unit]));
  const explicitlyAssignedUnitByThreadId = new Map(
    ledger.flatMap((comment) =>
      comment.providerExternalId &&
      comment.unitId &&
      unitById.has(comment.unitId)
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
    const waitingSince = new Date();
    const written: (typeof reviewWaits.$inferSelect & { unitId: string })[] =
      [];
    for (const { version, activity } of waited) {
      const wait = await restartReviewWait(tx, userId, version, {
        providerThreadIds: activity.providerThreadIds,
        observedCommentIds: activity.observedCommentIds,
        waitingSince,
      });
      written.push({ ...wait, unitId: version.requestedId });
    }
    return written;
  });
}
