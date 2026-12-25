import "server-only";

import { createHash, randomUUID } from "node:crypto";
import { and, asc, desc, eq, inArray, ne, type SQL, sql } from "drizzle-orm";
import {
  aiJobs,
  aiReviewFindingLocations,
  aiReviewFindings,
  aiReviewItems,
  repositoryLearnings,
  reviewUnitVersions,
} from "@/drizzle/schema";
import { mapWithLimit } from "~/lib/concurrency";
import {
  deepReviewPromptBodies,
  loadAiPromptBodies,
} from "~/server/ai/prompt-store";
import type { db as database } from "~/server/db";
import { openVaultSecret, sealVaultSecret } from "~/server/security/vault";
import { type AnchorResult, resolveAnchor } from "./anchor";
import { createDeepReviewContext, type DeepReviewContext } from "./context";
import { normalizeFindingTitle } from "./dedupe";
import {
  type DeepReviewFindingContent,
  openDeepReviewFindingContent,
} from "./payload";
import {
  finishedReviews,
  loadFindingsToFollow,
  unclaimedFinding,
} from "./review-lineage";
import {
  deepReviewValidationModel,
  findingText,
  refuteFileFindings,
  unitForAnchor,
} from "./validate";

type Database = typeof database;
type Finding = typeof aiReviewFindings.$inferSelect;
/** One place a cross-file finding names, with the code it quotes there. */
type FindingLocation = typeof aiReviewFindingLocations.$inferSelect & {
  existingCode: string;
};

/** How many files are followed up at once. */
const FILE_CONCURRENCY = 4;
const MAX_SOURCE_BYTES = 512_000;

/** A finding with its wording and the code it quotes. */
interface ReadableFinding {
  finding: Finding;
  content: DeepReviewFindingContent;
  /** Every place a cross-file finding names; empty for any other. */
  locations: FindingLocation[];
}

/** What became of one earlier finding in the revision under review. */
type FollowUp =
  | { state: "addressed" | "outdated" }
  /** The review reported it again on its own. */
  | { state: "open"; repeatedAs: string }
  /** The review did not mention it, and it still stands at this anchor. */
  | { state: "open"; anchor: AnchorResult; unitId: string | null };

/** Counts what a review made of the findings before it. */
export interface EarlierFindingsResult {
  open: number;
  addressed: number;
  outdated: number;
}

/**
 * Finds the last finished review of a pull request among `reviews`.
 */
export async function lastFinishedReview(
  db: Database,
  scope: {
    pullRequestId: string;
    reviews: SQL | undefined;
  },
) {
  return db.query.aiJobs.findFirst({
    where: and(finishedReviews(scope.pullRequestId), scope.reviews),
    orderBy: [desc(aiJobs.createdAt)],
  });
}

/** Loads the findings of a review that still make a claim about its code. */
async function standingFindings(db: Database, parentJobId: string) {
  const rows = await db
    .select({ finding: aiReviewFindings })
    .from(aiReviewFindings)
    .innerJoin(aiReviewItems, eq(aiReviewFindings.itemId, aiReviewItems.id))
    .where(
      and(
        eq(aiReviewItems.parentJobId, parentJobId),
        eq(aiReviewFindings.state, "anchored"),
        ne(aiReviewFindings.verdict, "refuted"),
      ),
    )
    .orderBy(asc(aiReviewFindings.orderIndex), asc(aiReviewFindings.id));
  return rows.map(({ finding }) => finding);
}

/** Names the vault entry that seals the code quoted at one location. */
function locationSecret(workspaceId: string, locationId: string) {
  return {
    workspaceId,
    recordId: locationId,
    provider: "ai-review-finding-location",
  };
}

/** Opens the findings whose sealed wording can still be read. */
async function readable(
  db: Database,
  findings: readonly Finding[],
): Promise<ReadableFinding[]> {
  if (findings.length === 0) return [];
  const rows = await db.query.aiReviewFindingLocations.findMany({
    where: inArray(
      aiReviewFindingLocations.findingId,
      findings.map(({ id }) => id),
    ),
    orderBy: [asc(aiReviewFindingLocations.position)],
  });
  const opened = await Promise.all(
    findings.map(async (finding) => {
      const [content, ...locations] = await Promise.all([
        openDeepReviewFindingContent(finding),
        ...rows
          .filter(({ findingId }) => findingId === finding.id)
          .map(async (location) => ({
            ...location,
            existingCode: await openVaultSecret(
              locationSecret(finding.workspaceId, location.id),
              location.encryptedExistingCode,
            ).catch(() => ""),
          })),
      ]);
      return content ? [{ finding, content, locations }] : [];
    }),
  );
  return opened.flat();
}

/** Returns the code a finding quotes on the lines it is anchored to. */
function quotedCode({ finding, content, locations }: ReadableFinding) {
  return (
    content.existingCode ||
    (locations.find(
      ({ path, startLine }) =>
        path === finding.path && startLine === finding.startLine,
    )?.existingCode ??
      "")
  );
}

/** Reports whether two findings of one file carry the same title. */
function hasSameTitle(earlier: ReadableFinding, later: ReadableFinding) {
  return (
    earlier.finding.path === later.finding.path &&
    normalizeFindingTitle(earlier.content.title) ===
      normalizeFindingTitle(later.content.title)
  );
}

/**
 * Reports whether two findings name the same defect.
 *
 * Reviews word a defect differently each time, so besides the title it is
 * enough that both report the same kind of problem on the same lines.
 */
function namesSameDefect(
  earlier: ReadableFinding,
  anchor: AnchorResult | undefined,
  later: ReadableFinding,
) {
  if (hasSameTitle(earlier, later)) return true;
  if (earlier.finding.path !== later.finding.path) return false;
  const { startLine, endLine } = later.finding;
  return (
    earlier.finding.category === later.finding.category &&
    !!anchor?.startLine &&
    startLine !== null &&
    anchor.side === later.finding.anchorSide &&
    anchor.startLine <= (endLine ?? startLine) &&
    startLine <= (anchor.endLine ?? anchor.startLine)
  );
}

/** The unit a finding was read in, as the reviewed revision had it. */
export type ReportedUnit = Pick<
  typeof reviewUnitVersions.$inferSelect,
  "contentHash" | "id" | "stableKey" | "startLine"
>;

/** Loads the units that findings are anchored to, by the id they name. */
export async function reportedUnits(
  db: Database,
  unitIds: readonly (string | null)[],
): Promise<Map<string, ReportedUnit>> {
  const ids = [...new Set(unitIds)].filter((id) => id !== null);
  if (ids.length === 0) return new Map();
  const units = await db.query.reviewUnitVersions.findMany({
    columns: { id: true, stableKey: true, contentHash: true, startLine: true },
    where: inArray(reviewUnitVersions.id, ids),
  });
  return new Map(units.map((unit) => [unit.id, unit]));
}

/**
 * Finds a reported unit in another revision.
 *
 * `movedBy` is how many lines its unchanged code moved, and is absent when the
 * code itself changed.
 */
export function unitInRevision<T extends ReportedUnit>(
  reported: ReportedUnit | undefined,
  units: readonly T[],
): { unit: T; movedBy?: number } | undefined {
  const unit = units.find(({ stableKey }) => stableKey === reported?.stableKey);
  if (!unit || !reported) return undefined;
  return unit.contentHash === reported.contentHash
    ? { unit, movedBy: unit.startLine - reported.startLine }
    : { unit };
}

/** Finds where the code a finding quotes is now, on the side it was read. */
function currentAnchor(
  entry: ReadableFinding,
  sources: { current: string | null; previous: string | null },
  units: readonly { startLine: number; endLine: number }[],
) {
  const deleted = entry.finding.anchorSide === "previous";
  const anchor = resolveAnchor({
    existingCode: quotedCode(entry),
    // Code the pull request has since fixed is still in the other revision.
    currentSource: deleted ? null : sources.current,
    previousSource: deleted ? sources.previous : null,
    changedRanges: [],
    unitRanges: units,
  });
  return anchor.startLine === null ? undefined : anchor;
}

/**
 * Settles the earlier findings of one file against the code under review.
 *
 * A finding on code no revision touched stands as it is. Anything else is put
 * to the model that checks findings, which has to name the code that proves a
 * finding wrong before it counts as addressed.
 */
async function followUpFile(
  db: Database,
  input: {
    context: DeepReviewContext;
    path: string;
    earlier: readonly ReadableFinding[];
    later: readonly ReadableFinding[];
    childJob: typeof aiJobs.$inferSelect;
    prompts: Awaited<ReturnType<typeof loadAiPromptBodies>>;
    reported: ReadonlyMap<string, ReportedUnit>;
    judge: boolean;
  },
): Promise<Map<string, FollowUp>> {
  const { context, path } = input;
  const outcomes = new Map<string, FollowUp>();
  const units = (await context.units()).filter((unit) => unit.path === path);
  const sources = {
    current: (await context.readFile(path, MAX_SOURCE_BYTES))?.source ?? null,
    previous: (await context.readPreviousSource(path)) ?? null,
  };
  const uncertain: { entry: ReadableFinding; anchor?: AnchorResult }[] = [];
  for (const entry of input.earlier) {
    const { finding } = entry;
    const match = unitInRevision(
      input.reported.get(finding.unitVersionId ?? ""),
      units,
    );
    const movedBy = match?.movedBy;
    const anchor: AnchorResult | undefined =
      movedBy === undefined || finding.startLine === null
        ? currentAnchor(entry, sources, units)
        : {
            tier: finding.anchorTier ?? "unit_current",
            side: finding.anchorSide,
            startLine: finding.startLine + movedBy,
            endLine: (finding.endLine ?? finding.startLine) + movedBy,
            ambiguous: false,
          };
    const repeated = input.later.find((later) =>
      // The reviewer knew of the dismissal, so what it reports in other words
      // about the same lines is taken for another defect.
      finding.dismissal
        ? hasSameTitle(entry, later)
        : namesSameDefect(entry, anchor, later),
    );
    if (repeated) {
      outcomes.set(finding.id, {
        state: "open",
        repeatedAs: repeated.finding.id,
      });
    } else if (match && movedBy !== undefined && anchor) {
      outcomes.set(finding.id, {
        state: "open",
        anchor,
        unitId: match.unit.id,
      });
    } else if (finding.dismissal) {
      outcomes.set(
        finding.id,
        anchor
          ? { state: "open", anchor, unitId: unitForAnchor(anchor, units) }
          : { state: "outdated" },
      );
    } else {
      uncertain.push({ entry, anchor });
    }
  }
  if (uncertain.length === 0) return outcomes;

  const readableByModel =
    input.judge &&
    sources.current !== null &&
    (await context.sourceDecision(path, sources.current)).allowed;
  const { resolutions } = await refuteFileFindings({
    path,
    currentSource: sources.current,
    // The base revision has the defect no more than it has the fix.
    previousSource: null,
    findings: uncertain.map(({ entry }) => ({
      id: entry.finding.id,
      content: findingText(entry.content),
      existingCode: quotedCode(entry),
    })),
    snapshotPaths: context.changedFiles().map((file) => file.path),
    model: readableByModel
      ? deepReviewValidationModel(db, input.childJob)
      : undefined,
    promptBodies: deepReviewPromptBodies(input.prompts),
    refuteSystemPrompt: input.prompts["deep_review.refute.system"],
  });
  for (const { entry, anchor } of uncertain) {
    const { id } = entry.finding;
    if (resolutions.get(id)?.verdict === "refuted") {
      outcomes.set(id, { state: "addressed" });
    } else if (anchor) {
      outcomes.set(id, {
        state: "open",
        anchor,
        unitId: unitForAnchor(anchor, units),
      });
    } else {
      outcomes.set(id, { state: "outdated" });
    }
  }
  return outcomes;
}

/** Gives a carried finding an id that a repeated step derives again. */
function carriedFindingId(parentJobId: string, findingId: string) {
  return createHash("sha256")
    .update(`${parentJobId}\0${findingId}`)
    .digest("hex")
    .slice(0, 32);
}

/** Writes the locations of a cross-file finding for its carried copy. */
async function carriedLocations(
  context: DeepReviewContext,
  findingId: string,
  { finding, locations }: ReadableFinding,
): Promise<(typeof aiReviewFindingLocations.$inferInsert)[]> {
  return Promise.all(
    locations.map(async ({ existingCode, path, position }) => {
      const id = randomUUID();
      const anchor = resolveAnchor({
        existingCode,
        currentSource:
          (await context.readFile(path, MAX_SOURCE_BYTES))?.source ?? null,
        previousSource: (await context.readPreviousSource(path)) ?? null,
        changedRanges: [],
      });
      return {
        id,
        findingId,
        position,
        path,
        encryptedExistingCode: await sealVaultSecret(
          locationSecret(finding.workspaceId, id),
          existingCode,
        ),
        anchorTier: anchor.tier === "none" ? null : anchor.tier,
        anchorSide: anchor.side,
        startLine: anchor.startLine,
        endLine: anchor.endLine,
      };
    }),
  );
}

/** Builds this review's own copy of a finding that still stands. */
async function carriedFinding(
  context: DeepReviewContext,
  job: typeof aiJobs.$inferSelect,
  row: { itemId: string; childJobId: string },
  entry: ReadableFinding,
  { anchor, unitId }: { anchor: AnchorResult; unitId: string | null },
) {
  const { finding, content } = entry;
  const id = carriedFindingId(job.id, finding.id);
  return {
    finding: {
      id,
      itemId: row.itemId,
      jobId: row.childJobId,
      workspaceId: job.workspaceId,
      path: finding.path,
      severity: finding.severity,
      category: finding.category,
      encryptedContent: await sealVaultSecret(
        {
          workspaceId: job.workspaceId,
          recordId: id,
          provider: "ai-review-finding",
        },
        JSON.stringify(content),
      ),
      state: "anchored",
      verdict: finding.verdict,
      verdictReason: finding.verdictReason,
      anchorTier: anchor.tier,
      anchorSide: anchor.side,
      startLine: anchor.startLine,
      endLine: anchor.endLine,
      anchorAmbiguous: anchor.ambiguous,
      unitVersionId: unitId,
      reportedBefore: true,
      earlierFindingId: finding.id,
      dismissal: finding.dismissal,
    } satisfies typeof aiReviewFindings.$inferInsert,
    locations: await carriedLocations(context, id, entry),
  };
}

/**
 * Follows the findings of the reviews before this one into it.
 *
 * A defect that is still there becomes a finding of this review, whether or not
 * its agents mentioned it again, and keeps the comment it was published in. One
 * the code no longer has is recorded as addressed, and one whose code is gone
 * without a verdict as outdated. It runs before the review is finalized, so
 * what it carries over is ranked, counted and published like everything else.
 * A dismissed finding is carried over as dismissed while its code is there.
 *
 * A review somebody started copies a shared finding that still stands, which
 * leaves the finding itself to the next automatic review.
 */
export async function followUpEarlierFindings(
  db: Database,
  parentJobId: string,
  options: { judge: boolean },
): Promise<EarlierFindingsResult> {
  const result: EarlierFindingsResult = { open: 0, addressed: 0, outdated: 0 };
  const job = await db.query.aiJobs.findFirst({
    where: eq(aiJobs.id, parentJobId),
  });
  if (
    job?.kind !== "review" ||
    job.parentJobId !== null ||
    job.reviewScope !== "pull_request"
  ) {
    return result;
  }
  const [pending, reports] = await Promise.all([
    loadFindingsToFollow(db, job),
    standingFindings(db, job.id),
  ]);
  // A repeated step has nothing left to do once the first one was recorded.
  if (
    pending.length === 0 ||
    reports.some(({ earlierFindingId }) => earlierFindingId !== null)
  ) {
    return result;
  }

  const [items, earlier, later, reported, prompts, context] = await Promise.all(
    [
      db
        .select({ item: aiReviewItems, childJob: aiJobs })
        .from(aiReviewItems)
        .innerJoin(aiJobs, eq(aiReviewItems.childJobId, aiJobs.id))
        .where(eq(aiReviewItems.parentJobId, job.id)),
      readable(db, pending),
      readable(db, reports),
      reportedUnits(
        db,
        pending.map(({ unitVersionId }) => unitVersionId),
      ),
      loadAiPromptBodies(db),
      createDeepReviewContext(db, { job }),
    ],
  );
  const itemByPath = new Map(items.map((row) => [row.item.path, row]));
  const earlierByPath = Map.groupBy(earlier, ({ finding }) => finding.path);
  const reviewOf = new Map(pending.map(({ id, reviewId }) => [id, reviewId]));
  const outcomes = new Map<string, FollowUp>();
  const carried = new Map<string, Awaited<ReturnType<typeof carriedFinding>>>();
  await mapWithLimit(
    [...earlierByPath],
    FILE_CONCURRENCY,
    async ([path, entries]) => {
      const row = path === null ? undefined : itemByPath.get(path);
      if (path === null || !row) return;
      const settled = await followUpFile(db, {
        context,
        path,
        earlier: entries,
        later,
        childJob: row.childJob,
        prompts,
        reported,
        judge: options.judge,
      });
      const copies: { reviewId?: string; copy: ReadableFinding }[] = [];
      for (const entry of entries) {
        const { id } = entry.finding;
        const outcome = settled.get(id);
        if (!outcome) continue;
        outcomes.set(id, outcome);
        if (!("anchor" in outcome)) continue;
        const reviewId = reviewOf.get(id);
        // Reviews that ran apart may each have reported the defect.
        const same = copies.find(
          (other) =>
            other.reviewId !== reviewId &&
            (entry.finding.dismissal || other.copy.finding.dismissal
              ? hasSameTitle(entry, other.copy)
              : namesSameDefect(entry, outcome.anchor, other.copy)),
        );
        if (same) {
          outcomes.set(id, {
            state: "open",
            repeatedAs: same.copy.finding.id,
          });
          continue;
        }
        const copy = await carriedFinding(
          context,
          job,
          { itemId: row.item.id, childJobId: row.childJob.id },
          entry,
          outcome,
        );
        carried.set(id, copy);
        copies.push({
          reviewId,
          copy: { ...entry, finding: { ...entry.finding, ...copy.finding } },
        });
      }
    },
  );

  await db.transaction(async (tx) => {
    for (const finding of pending) {
      // Without an outcome, its file has left the pull request.
      const outcome = outcomes.get(finding.id) ?? { state: "outdated" };
      const { commentId, dismissal } = finding;
      if (job.automatic || !finding.shared || outcome.state !== "open") {
        const [claimed] = await tx
          .update(aiReviewFindings)
          .set({
            followUp: outcome.state,
            followUpJobId: job.id,
            commentId,
            dismissal,
          })
          .where(and(eq(aiReviewFindings.id, finding.id), unclaimedFinding()))
          .returning({ id: aiReviewFindings.id });
        if (!claimed) continue;
      }
      if (!dismissal) result[outcome.state] += 1;
      if ("repeatedAs" in outcome) {
        await tx
          .update(aiReviewFindings)
          .set({
            reportedBefore: true,
            // What the first record of the defect brought along stays.
            earlierFindingId: sql`coalesce(${aiReviewFindings.earlierFindingId}, ${finding.id})`,
            commentId: sql`coalesce(${aiReviewFindings.commentId}, ${commentId}::uuid)`,
            dismissal: sql`coalesce(${aiReviewFindings.dismissal}, ${dismissal}::finding_dismissal)`,
          })
          .where(eq(aiReviewFindings.id, outcome.repeatedAs));
      }
      const copy = carried.get(finding.id);
      if (!copy) continue;
      await tx
        .insert(aiReviewFindings)
        .values({ ...copy.finding, commentId })
        .onConflictDoNothing();
      if (copy.locations.length > 0) {
        await tx
          .insert(aiReviewFindingLocations)
          .values(copy.locations)
          .onConflictDoNothing();
      }
    }
    // Restoring a finding in this review takes back what its dismissal in an
    // earlier one taught.
    const taught = new Set<string>();
    for (const { dismissal, dismissedId, id, shared } of pending) {
      // A shared dismissal is taken back where everybody sees it.
      if (shared && !job.automatic && dismissedId === id) continue;
      const outcome = outcomes.get(id);
      const successor =
        outcome && "repeatedAs" in outcome
          ? outcome.repeatedAs
          : carried.get(id)?.finding.id;
      if (!dismissal || !successor || taught.has(successor)) continue;
      taught.add(successor);
      await tx
        .update(repositoryLearnings)
        .set({ findingId: successor })
        .where(eq(repositoryLearnings.findingId, dismissedId));
    }
  });
  return result;
}
