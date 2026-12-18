import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  type aiJobs,
  pullRequests,
  reviewConceptDependencies,
  reviewConceptLayouts,
  reviewConcepts,
  reviewSnapshotDependencyGraphs,
  reviewSnapshots,
  users,
} from "@/drizzle/schema";
import { createCallerFactory } from "~/server/api/trpc";
import { db } from "~/server/db";
import { exportRepositoryReviewData } from "~/server/providers/export";
import type { DeepReviewContext } from "~/server/review/deep/context";
import { deepReviewSurveyPromptInput } from "~/server/review/deep/survey";
import { createMovedCodeFixture } from "~/test/moved-code-fixture";
import { reviewRouter } from "../api/routers/review";
import { loadSnapshotUnits, type ReviewUnitRow } from "./snapshot-units";
import {
  loadSnapshotDependencies,
  persistSnapshotDependencyGraph,
  readSnapshotDependencyGraph,
  snapshotDependencies,
} from "./unit-dependencies";
import {
  decodeUnitDependencyGraph,
  snapshotUnitDependencies,
  snapshotUnitOrder,
} from "./unit-dependency-graph";

const createCaller = createCallerFactory(reviewRouter);

let fixture: Awaited<ReturnType<typeof createMovedCodeFixture>>;
let units: ReviewUnitRow[];

beforeAll(async () => {
  fixture = await createMovedCodeFixture();
  units = await loadSnapshotUnits(db, { snapshotId: fixture.snapshotId });
});
afterAll(async () => {
  if (!fixture) return;
  await db
    .delete(reviewSnapshots)
    .where(eq(reviewSnapshots.id, fixture.snapshotId));
  await db.delete(users).where(eq(users.id, fixture.ownerId));
});

/** A deterministic generator, so the drawn graph is the same on every run. */
function random(seed: number) {
  let state = seed;
  return () => {
    state = (Math.imul(state, 1_103_515_245) + 12_345) >>> 0;
    return state / 4_294_967_296;
  };
}

/** Lists edges as sortable text, so two readings compare as sets. */
function edgeSet(edges: Iterable<{ unitId: string; dependencyId: string }>) {
  return [...edges]
    .map(({ unitId, dependencyId }) => `${unitId}>${dependencyId}`)
    .sort();
}

describe("storing a snapshot's unit dependencies", () => {
  it("writes one graph of the analyzed dependencies", async () => {
    const [row] = await db
      .select()
      .from(reviewSnapshotDependencyGraphs)
      .where(eq(reviewSnapshotDependencyGraphs.snapshotId, fixture.snapshotId));
    expect(row?.unitCount).toBe(units.length);
    const graph = decodeUnitDependencyGraph(row?.graph ?? Uint8Array.of());
    expect(graph.edgeCount).toBe(row?.edgeCount);
    expect(graph.edgeCount).toBeGreaterThan(0);
    // Read without the cache, which the next tests start without.
    const dependencies = snapshotUnitDependencies(
      snapshotUnitOrder(units),
      graph,
    );
    const keyOf = new Map(units.map((unit) => [unit.id, unit.stableKey]));
    const analyzedKeys = new Set(
      fixture.analyzedUnits.map(({ stableKey }) => stableKey),
    );
    expect(
      [...dependencies.edges()]
        .map(
          ({ unitId, dependencyId }) =>
            `${keyOf.get(unitId)}>${keyOf.get(dependencyId)}`,
        )
        .sort(),
    ).toEqual(
      fixture.analyzedUnits
        .flatMap((unit) =>
          unit.dependencies
            .filter((key) => analyzedKeys.has(key))
            .map((key) => `${unit.stableKey}>${key}`),
        )
        .sort(),
    );
  });

  it("leaves with its snapshot", async () => {
    const other = await createMovedCodeFixture(fixture.ownerId);
    await db
      .delete(reviewSnapshots)
      .where(eq(reviewSnapshots.id, other.snapshotId));
    expect(
      await db
        .select()
        .from(reviewSnapshotDependencyGraphs)
        .where(eq(reviewSnapshotDependencyGraphs.snapshotId, other.snapshotId)),
    ).toEqual([]);
  });
});

describe("reading unit dependencies from the stored graph", () => {
  /**
   * Runs every reader of unit dependencies against the fixture snapshot and
   * returns what each one reports, in the order it reports it.
   */
  async function readAll(expectedVersion: number) {
    const caller = createCaller({
      db,
      auth: { userId: fixture.ownerId, has: () => true },
      headers: new Headers(),
    });
    const pullRequest = await db.query.pullRequests.findFirst({
      where: eq(pullRequests.id, fixture.pullRequestId),
    });
    const exported = await exportRepositoryReviewData(
      db,
      pullRequest?.repositoryId ?? "",
    );
    const workspace = await caller.workspace({
      pullRequestId: fixture.pullRequestId,
    });
    /** Builds the survey prompt from the given share of the snapshot's units. */
    const surveyOf = (loaded: typeof units) =>
      deepReviewSurveyPromptInput(db, {
        job: {
          pullRequestId: fixture.pullRequestId,
        } as typeof aiJobs.$inferSelect,
        parentJobId: randomUUID(),
        repository: {
          snapshot: { id: fixture.snapshotId },
          units: async () => loaded,
          changedFiles: () => [],
        } as unknown as DeepReviewContext,
      });
    const survey = await surveyOf(units);
    // A run over a large snapshot loads only its first units in review order.
    const surveyOfPrefix = await surveyOf(
      [...units]
        .sort((left, right) => left.reviewOrder - right.reviewOrder)
        .slice(0, Math.ceil(units.length / 2)),
    );
    const reviewable = units
      .filter(({ kind }) => kind !== "file")
      .sort((left, right) => left.reviewOrder - right.reviewOrder);
    const layout = await caller.replacePersonalConceptLayout({
      pullRequestId: fixture.pullRequestId,
      snapshotId: fixture.snapshotId,
      expectedVersion,
      source: "manual",
      concepts: reviewable.map((unit) => ({
        title: `${unit.path} ${unit.name}`,
        memberUnitIds: [unit.id],
      })),
    });
    const concepts = await db
      .select({
        id: reviewConcepts.id,
        stableKey: reviewConcepts.stableKey,
        reviewOrder: reviewConcepts.reviewOrder,
      })
      .from(reviewConcepts)
      .where(eq(reviewConcepts.layoutId, layout.layoutId));
    const conceptKey = new Map(
      concepts.map(({ id, stableKey }) => [id, stableKey]),
    );
    const conceptEdges = await db
      .select()
      .from(reviewConceptDependencies)
      .where(eq(reviewConceptDependencies.layoutId, layout.layoutId));
    const byPreviousSync = await snapshotDependencies(
      db,
      fixture.snapshotId,
      units,
    );
    const bySemanticClustering = await loadSnapshotDependencies(
      db,
      fixture.snapshotId,
    );
    return {
      exported: exported?.dependencies,
      workspace: workspace.units.map(({ id, dependencies }) => ({
        id,
        dependencies,
      })),
      survey: survey.dependencies,
      surveyOfPrefix: surveyOfPrefix.dependencies,
      conceptOrder: concepts
        .sort((left, right) => left.reviewOrder - right.reviewOrder)
        .map(({ stableKey }) => stableKey),
      conceptEdges: conceptEdges
        .map(
          ({ conceptId, dependencyId }) =>
            `${conceptKey.get(conceptId)}>${conceptKey.get(dependencyId)}`,
        )
        .sort(),
      previousSync: units.map(({ id }) => byPreviousSync.dependenciesOf(id)),
      dependents: units.map(({ id }) => byPreviousSync.dependentsOf(id)),
      semanticClustering: units.map(({ id }) =>
        bySemanticClustering.dependenciesOf(id),
      ),
    };
  }

  it("reports the graph's dependencies from every reader, and none without a graph", async () => {
    // A denser graph than the fixture's own, over every unit including the
    // file units, with self-edges and repeated draws.
    const next = random(7);
    const drawn: { unitId: string; dependencyId: string }[] = [];
    for (const unit of units) {
      const count = Math.floor(next() * units.length);
      for (let index = 0; index < count; index += 1) {
        const target = units[Math.floor(next() * units.length)];
        if (target) drawn.push({ unitId: unit.id, dependencyId: target.id });
      }
      if (next() < 0.3) drawn.push({ unitId: unit.id, dependencyId: unit.id });
    }
    const expected = [...new Set(edgeSet(drawn))];
    expect(
      expected.some((edge) => edge.split(">")[0] === edge.split(">")[1]),
    ).toBe(true);

    // A snapshot without a stored graph has no dependencies.
    await db
      .delete(reviewSnapshotDependencyGraphs)
      .where(eq(reviewSnapshotDependencyGraphs.snapshotId, fixture.snapshotId));
    expect(
      await readSnapshotDependencyGraph(db, fixture.snapshotId),
    ).toBeNull();
    const withoutGraph = await readAll(1);
    expect(withoutGraph.exported ?? []).toEqual([]);
    for (const unit of withoutGraph.workspace) {
      expect(unit.dependencies).toEqual([]);
    }
    expect(withoutGraph.survey).toEqual([]);
    expect(withoutGraph.surveyOfPrefix).toEqual([]);
    expect(withoutGraph.conceptEdges).toEqual([]);
    expect(withoutGraph.previousSync.flat()).toEqual([]);
    expect(withoutGraph.dependents.flat()).toEqual([]);
    expect(withoutGraph.semanticClustering.flat()).toEqual([]);

    await db.transaction(async (tx) => {
      const byUnit = new Map<string, string[]>();
      for (const { unitId, dependencyId } of drawn) {
        byUnit.set(unitId, [...(byUnit.get(unitId) ?? []), dependencyId]);
      }
      await persistSnapshotDependencyGraph(
        tx,
        fixture.snapshotId,
        units,
        (unit) => byUnit.get(unit.id),
      );
    });
    const fromGraph = await readAll(2);

    expect(edgeSet(fromGraph.exported ?? [])).toEqual(expected);
    const expectedById = new Map<string, string[]>();
    for (const edge of expected) {
      const [unitId = "", dependencyId = ""] = edge.split(">");
      expectedById.set(unitId, [
        ...(expectedById.get(unitId) ?? []),
        dependencyId,
      ]);
    }
    for (const unit of fromGraph.workspace) {
      expect([...unit.dependencies].sort()).toEqual(
        expectedById.get(unit.id) ?? [],
      );
    }
    expect(fromGraph.survey.length).toBe(expected.length);
    expect(fromGraph.surveyOfPrefix.length).toBeGreaterThan(0);
    expect(fromGraph.surveyOfPrefix.length).toBeLessThan(expected.length);
    expect(fromGraph.conceptEdges.length).toBeGreaterThan(0);
    // Readers given the units and readers that load them agree.
    expect(fromGraph.semanticClustering).toEqual(fromGraph.previousSync);
    expect(
      fromGraph.previousSync.map((dependencies) => [...dependencies].sort()),
    ).toEqual(units.map(({ id }) => expectedById.get(id) ?? []));
    expect(fromGraph.dependents.flat().length).toBe(expected.length);
    const layouts = await db
      .select({ version: reviewConceptLayouts.version })
      .from(reviewConceptLayouts)
      .where(
        and(
          eq(reviewConceptLayouts.snapshotId, fixture.snapshotId),
          eq(reviewConceptLayouts.userId, fixture.ownerId),
        ),
      );
    expect(layouts).toEqual([{ version: 3 }]);
  });
});
