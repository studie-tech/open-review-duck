import { randomUUID } from "node:crypto";
import { and, eq, isNull } from "drizzle-orm";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import {
  providerConnections,
  pullRequests,
  repositories,
  repositoryBranchMonitors,
  reviewConceptLayouts,
  reviewConceptMembers,
  reviewConcepts,
  reviewUnits,
  reviewUnitVersions,
  signOffs,
  users,
  workspaceMembers,
  workspaces,
} from "@/drizzle/schema";
import { db } from "~/server/db";
import {
  describeEachUnitStorageMode,
  materializeUnitRows,
} from "~/test/unit-storage";
import { overrideReviewUnitStorageMode } from "./unit-storage-mode";

const branch = vi.hoisted(() => ({
  sha: "",
  files: new Map<string, string>(),
}));

vi.mock("~/server/providers/credentials", () => ({
  providerForConnection: async () => ({
    getBranch: async () => ({
      sha: branch.sha,
      webUrl: "https://github.com/reviewduck/concept-members/tree/main",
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
const MODULES = 6;

/** Writes one module whose first declaration changes with its revision. */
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

describeEachUnitStorageMode("concept members", (mode) => {
  const versioned = mode === "versioned";
  const fixture = {
    userId: `concept-members-${randomUUID()}`,
    workspaceId: randomUUID(),
    connectionId: randomUUID(),
    repositoryId: randomUUID(),
    pullRequestId: randomUUID(),
    monitorId: randomUUID(),
  };
  let revision = 0;

  /** Calls the review router as the fixture's reviewer. */
  const caller = () =>
    createCaller({
      db,
      auth: { userId: fixture.userId, has: () => true },
      headers: new Headers(),
    });

  /**
   * Publishes a new head that changes one module, so each test starts on a
   * revision whose grouping no sign-off has locked yet, and gives it its
   * unit rows, so it is stored both ways and each mode reads its own.
   */
  async function publishRevision() {
    revision += 1;
    branch.sha = `${revision}`.padEnd(40, "0");
    branch.files = new Map(
      Array.from({ length: MODULES }, (_value, index) => [
        `src/m${index}/module.ts`,
        moduleSource(index, index === revision % MODULES ? revision : 0),
      ]),
    );
    const { snapshotId } = await syncRepositoryBranch(db, fixture.monitorId);
    if (!snapshotId) throw new Error("expected a published snapshot");
    await materializeUnitRows([snapshotId]);
    return snapshotId;
  }

  /** Reads the workspace with the reviewer's concept layout. */
  async function workspace() {
    const read = await caller().workspace({
      pullRequestId: fixture.pullRequestId,
    });
    if (!read.snapshot || !read.conceptLayout) {
      throw new Error("expected a snapshot with a concept layout");
    }
    return {
      ...read,
      snapshot: read.snapshot,
      conceptLayout: read.conceptLayout,
    };
  }

  /** Describes the workspace's concepts by their units' stable keys. */
  function groupingOf(read: Awaited<ReturnType<typeof workspace>>) {
    const keyOf = new Map(read.units.map((unit) => [unit.id, unit.stableKey]));
    return read.concepts.map((concept) => ({
      stableKey: concept.stableKey,
      title: concept.title,
      members: concept.memberIds.map((id) => keyOf.get(id) ?? id),
    }));
  }

  /** Reads the snapshot's shared baseline layout. */
  async function baselineOf(snapshotId: string) {
    const [baseline] = await db
      .select()
      .from(reviewConceptLayouts)
      .where(
        and(
          eq(reviewConceptLayouts.snapshotId, snapshotId),
          isNull(reviewConceptLayouts.userId),
        ),
      );
    if (!baseline) throw new Error("expected a baseline layout");
    return baseline;
  }

  /** Reads the reviewer's personal layout on one snapshot. */
  async function personalOf(snapshotId: string) {
    const [personal] = await db
      .select()
      .from(reviewConceptLayouts)
      .where(
        and(
          eq(reviewConceptLayouts.snapshotId, snapshotId),
          eq(reviewConceptLayouts.userId, fixture.userId),
        ),
      );
    return personal;
  }

  /** Reads the concepts one layout holds itself, with their members. */
  async function storedConceptsOf(layoutId: string) {
    const concepts = await db
      .select()
      .from(reviewConcepts)
      .where(eq(reviewConcepts.layoutId, layoutId))
      .orderBy(reviewConcepts.reviewOrder);
    const members = await db
      .select()
      .from(reviewConceptMembers)
      .where(eq(reviewConceptMembers.layoutId, layoutId));
    return { concepts, members };
  }

  /** Reads the workspace as each storage mode reads it. */
  async function workspaceInEachMode() {
    try {
      overrideReviewUnitStorageMode("legacy");
      const legacy = await workspace();
      overrideReviewUnitStorageMode("versioned");
      const versionedRead = await workspace();
      return { legacy, versioned: versionedRead };
    } finally {
      overrideReviewUnitStorageMode(mode);
    }
  }

  beforeAll(async () => {
    await db.insert(users).values({ id: fixture.userId });
    await db.insert(workspaces).values({
      id: fixture.workspaceId,
      ownerId: fixture.userId,
      name: "Concept members workspace",
      slug: `concept-members-${randomUUID()}`,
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
      externalAccountId: `concept-members-${randomUUID()}`,
      displayName: "Concept members connection",
    });
    await db.insert(repositories).values({
      id: fixture.repositoryId,
      workspaceId: fixture.workspaceId,
      connectionId: fixture.connectionId,
      externalId: `concept-members-${randomUUID()}`,
      owner: "reviewduck",
      name: "concept-members",
      defaultBranch: "main",
      webUrl: "https://github.com/reviewduck/concept-members",
    });
    await db.insert(pullRequests).values({
      id: fixture.pullRequestId,
      repositoryId: fixture.repositoryId,
      externalId: `repository-branch:${fixture.monitorId}`,
      number: 0,
      title: "Concept members branch",
      authorLogin: "reviewduck",
      sourceBranch: "main",
      targetBranch: "main",
      headSha: "0".repeat(40),
      baseSha: "0".repeat(40),
      webUrl: "https://github.com/reviewduck/concept-members/tree/main",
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
    // adds every file and only later heads compare unchanged files.
    await publishRevision();
  });

  afterAll(async () => {
    await db
      .delete(pullRequests)
      .where(eq(pullRequests.id, fixture.pullRequestId));
    await db.delete(users).where(eq(users.id, fixture.userId));
  });

  it("reads the same concept members in both modes", async () => {
    const snapshotId = await publishRevision();
    const reads = await workspaceInEachMode();
    expect(reads.versioned.concepts.length).toBeGreaterThan(1);
    expect(groupingOf(reads.versioned)).toEqual(groupingOf(reads.legacy));
    expect(reads.versioned.concepts.map(({ id }) => id)).toEqual(
      reads.legacy.concepts.map(({ id }) => id),
    );
    const baseline = await baselineOf(snapshotId);
    const stored = await storedConceptsOf(baseline.id);
    const versionIds = new Set(
      (
        await db
          .select({ id: reviewUnitVersions.id })
          .from(reviewUnitVersions)
          .where(eq(reviewUnitVersions.pullRequestId, fixture.pullRequestId))
      ).map(({ id }) => id),
    );
    for (const concept of stored.concepts) {
      expect(concept.memberUnitIds?.length).toBeGreaterThan(0);
      for (const id of concept.memberUnitIds ?? []) {
        expect(versionIds.has(id)).toBe(true);
      }
      expect(concept.memberUnitIds?.length).toBe(
        stored.members.filter(({ conceptId }) => conceptId === concept.id)
          .length,
      );
    }
  });

  it("locks the grouping at the first concept sign-off and keeps showing it", async () => {
    const snapshotId = await publishRevision();
    const before = await workspace();
    const [first, second, third] = before.concepts;
    if (!first || !second || !third) throw new Error("expected concepts");
    expect(before.conceptLayout.personal).toBe(false);

    const signed = await caller().signOffConcept({
      layoutId: before.conceptLayout.id,
      layoutVersion: before.conceptLayout.version,
      conceptId: first.id,
      durationSeconds: first.memberIds.length,
    });
    expect([...signed.signedUnitIds].sort()).toEqual(
      [...first.memberIds].sort(),
    );

    const baseline = await baselineOf(snapshotId);
    const personal = await personalOf(snapshotId);
    if (!personal) throw new Error("expected a personal layout");
    expect(personal.lockedAt).not.toBeNull();
    const own = await storedConceptsOf(personal.id);
    if (versioned) {
      expect(personal.baseLayoutId).toBe(baseline.id);
      expect(own.concepts).toEqual([]);
      expect(own.members).toEqual([]);
    } else {
      expect(personal.baseLayoutId).toBeNull();
      expect(own.concepts.map(({ stableKey }) => stableKey)).toEqual(
        before.concepts.map(({ stableKey }) => stableKey),
      );
    }

    const after = await workspace();
    expect(after.conceptLayout).toMatchObject({
      id: personal.id,
      locked: true,
      personal: true,
    });
    expect(groupingOf(after)).toEqual(groupingOf(before));
    if (versioned) {
      expect(after.concepts.map(({ id }) => id)).toEqual(
        before.concepts.map(({ id }) => id),
      );
    }
    expect(after.concepts[0]?.status).toBe("signed_off");

    // Signing off through the personal layout, and through the baseline a
    // page loaded before the lock still names, reaches the same concepts.
    const secondAfter = after.concepts.find(
      ({ stableKey }) => stableKey === second.stableKey,
    );
    if (!secondAfter) throw new Error("expected the second concept");
    await caller().signOffConcept({
      layoutId: after.conceptLayout.id,
      layoutVersion: after.conceptLayout.version,
      conceptId: secondAfter.id,
      durationSeconds: secondAfter.memberIds.length,
    });
    await caller().signOffConcept({
      layoutId: before.conceptLayout.id,
      layoutVersion: before.conceptLayout.version,
      conceptId: third.id,
      durationSeconds: third.memberIds.length,
    });
    const undone = await caller().unreviewConcept({
      layoutId: after.conceptLayout.id,
      layoutVersion: after.conceptLayout.version,
      conceptId: secondAfter.id,
    });
    expect(undone.unreviewed).toBe(true);
    expect([...undone.unitIds].sort()).toEqual(
      [...secondAfter.memberIds].sort(),
    );
    const statuses = new Map(
      (await workspace()).concepts.map(({ stableKey, status }) => [
        stableKey,
        status,
      ]),
    );
    expect(statuses.get(first.stableKey)).toBe("signed_off");
    expect(statuses.get(second.stableKey)).toBe("pending");
    expect(statuses.get(third.stableKey)).toBe("signed_off");
    // Exactly one personal layout exists however many concepts were signed.
    const layouts = await db
      .select({ id: reviewConceptLayouts.id })
      .from(reviewConceptLayouts)
      .where(
        and(
          eq(reviewConceptLayouts.snapshotId, snapshotId),
          eq(reviewConceptLayouts.userId, fixture.userId),
        ),
      );
    expect(layouts).toHaveLength(1);

    // The locked grouping reads the same in both modes, and cannot change.
    const reads = await workspaceInEachMode();
    expect(groupingOf(reads.legacy)).toEqual(groupingOf(reads.versioned));
    expect(reads.legacy.conceptLayout.id).toBe(personal.id);
    await expect(
      caller().replacePersonalConceptLayout({
        pullRequestId: fixture.pullRequestId,
        snapshotId,
        expectedVersion: after.conceptLayout.version,
        source: "manual",
        concepts: after.units.map((unit) => ({
          title: unit.name ?? unit.stableKey,
          memberUnitIds: [unit.id],
        })),
      }),
    ).rejects.toThrow(
      "Concept grouping is locked after the first sign-off on this revision.",
    );
    const baselineAfter = await storedConceptsOf(baseline.id);
    expect(baselineAfter.concepts.map(({ stableKey }) => stableKey)).toEqual(
      before.concepts.map(({ stableKey }) => stableKey),
    );
  });

  it("writes its own grouping into a layout based on the baseline at its first edit", async () => {
    const snapshotId = await publishRevision();
    const baseline = await baselineOf(snapshotId);
    const baselineBefore = await storedConceptsOf(baseline.id);
    const [personal] = await db
      .insert(reviewConceptLayouts)
      .values({
        snapshotId,
        userId: fixture.userId,
        source: baseline.source,
        version: baseline.version,
        baseLayoutId: baseline.id,
      })
      .returning();
    if (!personal) throw new Error("expected a personal layout");
    const before = await workspace();
    expect(before.conceptLayout).toMatchObject({
      id: personal.id,
      personal: true,
      locked: false,
    });
    expect(before.concepts.map(({ id }) => id)).toEqual(
      baselineBefore.concepts.map(({ id }) => id),
    );

    const split = before.units.map((unit) => ({
      title: unit.name ?? unit.stableKey,
      memberUnitIds: [unit.id],
    }));
    const saved = await caller().replacePersonalConceptLayout({
      pullRequestId: fixture.pullRequestId,
      snapshotId,
      expectedVersion: before.conceptLayout.version,
      source: "manual",
      concepts: split,
    });
    expect(saved.layoutId).toBe(personal.id);

    const edited = await personalOf(snapshotId);
    expect(edited?.baseLayoutId).toBeNull();
    const own = await storedConceptsOf(personal.id);
    expect(own.concepts).toHaveLength(before.units.length);
    expect(own.members).toHaveLength(before.units.length);
    for (const concept of own.concepts) {
      expect(concept.memberUnitIds).toHaveLength(1);
    }
    const after = await workspace();
    expect(after.concepts).toHaveLength(before.units.length);
    expect(after.concepts.flatMap(({ memberIds }) => memberIds).sort()).toEqual(
      before.units.map(({ id }) => id).sort(),
    );
    const reads = await workspaceInEachMode();
    expect(groupingOf(reads.legacy)).toEqual(groupingOf(reads.versioned));

    // The baseline every other reviewer reads is untouched.
    const baselineAfter = await storedConceptsOf(baseline.id);
    expect(baselineAfter.concepts).toEqual(baselineBefore.concepts);
    expect(baselineAfter.members.length).toBe(baselineBefore.members.length);
  });

  /**
   * Saves a grouping that merges the first two concepts and names every unit
   * by `nameOf`, as a stored AI grouping can, and checks the saved grouping.
   */
  async function regroupNamingUnitsBy(
    nameOf: (
      unit: { id: string; stableKey: string },
      snapshots: { earlier: string; current: string },
    ) => Promise<string>,
  ) {
    const earlier = (await workspace()).snapshot.id;
    const snapshotId = await publishRevision();
    const before = await workspace();
    const keyOf = new Map(
      before.units.map((unit) => [unit.id, unit.stableKey]),
    );
    /** Names one member the way the grouping under test does. */
    const named = (memberIds: readonly string[]) =>
      Promise.all(
        memberIds.map((id) =>
          nameOf(
            { id, stableKey: keyOf.get(id) ?? "" },
            { earlier, current: snapshotId },
          ),
        ),
      );
    const merged = before.concepts.slice(0, 2);
    const grouping = [
      {
        title: "Merged by the assistant",
        rationale: "Both read and keep values.",
        memberUnitIds: await named(
          merged.flatMap(({ memberIds }) => memberIds),
        ),
      },
      ...(await Promise.all(
        before.concepts.slice(2).map(async (concept) => ({
          title: concept.title,
          memberUnitIds: await named(concept.memberIds),
        })),
      )),
    ];
    await caller().replacePersonalConceptLayout({
      pullRequestId: fixture.pullRequestId,
      snapshotId,
      expectedVersion: before.conceptLayout.version,
      source: "ai",
      concepts: grouping,
    });

    const after = await workspace();
    expect(after.conceptLayout).toMatchObject({ personal: true });
    const mergedKeys = merged
      .flatMap(({ memberIds }) => memberIds.map((id) => keyOf.get(id)))
      .sort();
    const mergedAfter = groupingOf(after).find(
      ({ title }) => title === "Merged by the assistant",
    );
    expect([...(mergedAfter?.members ?? [])].sort()).toEqual(mergedKeys);
    expect(after.concepts).toHaveLength(before.concepts.length - 1);
    const personal = await personalOf(snapshotId);
    if (!personal) throw new Error("expected a personal layout");
    const own = await storedConceptsOf(personal.id);
    if (versioned) {
      const unitIds = new Set(after.units.map(({ id }) => id));
      for (const id of own.concepts.flatMap(
        ({ memberUnitIds }) => memberUnitIds ?? [],
      )) {
        expect(unitIds.has(id)).toBe(true);
      }
    }
    const currentRows = new Set(
      (
        await db
          .select({ id: reviewUnits.id })
          .from(reviewUnits)
          .where(eq(reviewUnits.snapshotId, snapshotId))
      ).map(({ id }) => id),
    );
    for (const member of own.members) {
      expect(currentRows.has(member.unitId)).toBe(true);
    }
    return grouping.flatMap(({ memberUnitIds }) => memberUnitIds);
  }

  /** Finds one snapshot's `review_unit` row with a stable key. */
  async function rowOf(snapshotId: string, stableKey: string) {
    const [row] = await db
      .select({ id: reviewUnits.id })
      .from(reviewUnits)
      .where(
        and(
          eq(reviewUnits.snapshotId, snapshotId),
          eq(reviewUnits.stableKey, stableKey),
        ),
      );
    return row?.id;
  }

  it("regroups by the rows of an earlier snapshot a stored AI grouping names", async () => {
    const earlierRows: string[] = [];
    const names = await regroupNamingUnitsBy(
      async ({ stableKey }, { earlier, current }) => {
        const earlierRow = await rowOf(earlier, stableKey);
        if (earlierRow) {
          earlierRows.push(earlierRow);
          return earlierRow;
        }
        const row = await rowOf(current, stableKey);
        if (!row) throw new Error(`expected a row for ${stableKey}`);
        return row;
      },
    );
    expect(earlierRows.length).toBeGreaterThan(0);
    expect(names).toEqual(expect.arrayContaining(earlierRows));
  });

  it("regroups by the versions a stored AI grouping names", async () => {
    await regroupNamingUnitsBy(async ({ stableKey }) => {
      const [version] = await db
        .select({ id: reviewUnitVersions.id })
        .from(reviewUnitVersions)
        .where(
          and(
            eq(reviewUnitVersions.pullRequestId, fixture.pullRequestId),
            eq(reviewUnitVersions.stableKey, stableKey),
          ),
        );
      if (!version) throw new Error(`expected a version of ${stableKey}`);
      return version.id;
    });
  });

  it.runIf(versioned)(
    "refuses a concept sign-off when a listed member has no row",
    async () => {
      const snapshotId = await publishRevision();
      const before = await workspace();
      const concept = before.concepts.find(
        ({ memberIds }) => memberIds.length > 1,
      );
      const lost = before.units.find(({ id }) => id === concept?.memberIds[0]);
      if (!concept || !lost) throw new Error("expected a concept of two");
      await db
        .delete(reviewUnits)
        .where(
          and(
            eq(reviewUnits.snapshotId, snapshotId),
            eq(reviewUnits.stableKey, lost.stableKey),
          ),
        );
      /** Lists the reviewer's sign-offs, active or not. */
      const signOffIds = async () =>
        (
          await db
            .select({ id: signOffs.id })
            .from(signOffs)
            .where(eq(signOffs.userId, fixture.userId))
        )
          .map(({ id }) => id)
          .sort();
      const signedBefore = await signOffIds();
      await expect(
        caller().signOffConcept({
          layoutId: before.conceptLayout.id,
          layoutVersion: before.conceptLayout.version,
          conceptId: concept.id,
          durationSeconds: concept.memberIds.length,
        }),
      ).rejects.toThrow("names code its revision no longer holds");
      expect(await signOffIds()).toEqual(signedBefore);
      expect(await personalOf(snapshotId)).toBeUndefined();
    },
  );
});
