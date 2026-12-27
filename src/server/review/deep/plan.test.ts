import { describe, expect, it, vi } from "vitest";
import {
  aiJobs,
  aiReviewItems,
  reviewSnapshots,
  snapshotFiles,
  sourceBlobs,
} from "@/drizzle/schema";
import type { db as database } from "~/server/db";

const { sources, reads } = vi.hoisted(() => ({
  sources: new Map<string, string>(),
  reads: {
    active: 0,
    maximumActive: 0,
    /** Set by a test to hold every read open until it resolves. */
    hold: null as Promise<void> | null,
  },
}));

vi.mock("~/server/storage/source-blobs", () => ({
  /** Serves the fixture text a blob digest stands for. */
  readSourceText: async (blob: { digest: string }) => {
    reads.active += 1;
    reads.maximumActive = Math.max(reads.maximumActive, reads.active);
    try {
      if (reads.hold) await reads.hold;
      const source = sources.get(blob.digest);
      if (source === undefined) throw new Error("blob is unreadable");
      return source;
    } finally {
      reads.active -= 1;
    }
  },
}));

import { reviewItemFingerprint, sealReviewPlan } from "./plan";

type Database = typeof database;
type Row = Record<string, unknown>;

const PARENT_ID = "11111111-1111-4111-8111-111111111111";
const SNAPSHOT_ID = "22222222-2222-4222-8222-222222222222";
const WORKSPACE_ID = "33333333-3333-4333-8333-333333333333";

interface FixtureFile {
  path: string;
  changeType?: string;
  additions?: number;
  deletions?: number;
  isBinary?: boolean;
  /** The current-revision text, or null for a deleted file. */
  source?: string | null;
  previousSource?: string | null;
  byteLength?: number;
  blobState?: string;
}

/**
 * A stand-in for the drizzle client, one behaviour per call site.
 *
 * `plan.ts` reads each table from exactly one place, so the double can answer
 * by table without interpreting a `where` clause: `aiJobs.findFirst` is the
 * parent lookup — always row zero, children are appended after it —
 * `aiJobs.findMany` is the child lookup, and so on.
 */
function createFakeDatabase(files: FixtureFile[], parent: Row = {}) {
  const tables = new Map<unknown, Row[]>([
    [
      aiJobs,
      [
        {
          id: PARENT_ID,
          workspaceId: WORKSPACE_ID,
          pullRequestId: "pull-request",
          snapshotId: SNAPSHOT_ID,
          userId: "user",
          kind: "review",
          model: "big-model",
          provider: "opencode",
          agentVersion: 14,
          status: "waiting_for_provider",
          startedAt: null,
          progress: 0,
          ruleConfigDigest: null,
          deepReviewTerminalState: null,
          parentJobId: null,
          ...parent,
        },
      ],
    ],
    [aiReviewItems, []],
    [reviewSnapshots, [{ id: SNAPSHOT_ID, headSha: "head-sha", version: 3 }]],
    [snapshotFiles, []],
    [sourceBlobs, []],
  ]);
  const operations: string[] = [];
  const insertBatchSizes = { jobs: [] as number[], items: [] as number[] };
  let staleParentReads = 0;
  files.forEach((file, index) => {
    /** Registers one fixture revision as a readable source blob. */
    const blob = (side: string, source: string | null | undefined) => {
      if (source === null || source === undefined) return null;
      const digest = `${index}-${side}`;
      sources.set(digest, source);
      tables.get(sourceBlobs)?.push({
        id: `blob-${digest}`,
        digest,
        state: file.blobState ?? "ready",
        byteLength: file.byteLength ?? source.length,
        encoding: "utf-8",
      });
      return `blob-${digest}`;
    };
    tables.get(snapshotFiles)?.push({
      id: `file-${index}`,
      snapshotId: SNAPSHOT_ID,
      path: file.path,
      changeType: file.changeType ?? "modified",
      currentBlobId: blob("current", file.source ?? "const value = 1;\n"),
      previousBlobId: blob("previous", file.previousSource),
      additions: file.additions ?? 4,
      deletions: file.deletions ?? 1,
      isBinary: file.isBinary ?? false,
    });
  });

  /** Resolves the rows a table stands for. */
  const rowsOf = (table: unknown) => tables.get(table) ?? [];
  const query = {
    aiJobs: {
      findFirst: async () => {
        const row = rowsOf(aiJobs)[0];
        if (!row) return undefined;
        if (staleParentReads > 0) {
          staleParentReads -= 1;
          return {
            ...row,
            deepReviewTerminalState: null,
            status: "queued",
          };
        }
        return row;
      },
      findMany: async () =>
        rowsOf(aiJobs).filter((row) => row.parentJobId !== null),
    },
    aiReviewItems: { findMany: async () => [...rowsOf(aiReviewItems)] },
    reviewSnapshots: { findFirst: async () => rowsOf(reviewSnapshots)[0] },
    snapshotFiles: {
      /** Honours `limit`, so a capped read shows up as a missing file. */
      findMany: async (args?: { limit?: number }) =>
        rowsOf(snapshotFiles).slice(0, args?.limit),
    },
    sourceBlobs: { findMany: async () => [...rowsOf(sourceBlobs)] },
  };
  /** Appends rows, honouring the one unique index the plan relies on. */
  const insert = (table: unknown) => ({
    values(values: Row | Row[]) {
      const incoming = Array.isArray(values) ? values : [values];
      const stored = rowsOf(table);
      const accepted = incoming.filter(
        (row) =>
          table !== aiReviewItems ||
          !stored.some(
            (existing) =>
              existing.parentJobId === row.parentJobId &&
              existing.path === row.path,
          ),
      );
      operations.push(`insert:${table === aiJobs ? "job" : "item"}`);
      insertBatchSizes[table === aiJobs ? "jobs" : "items"].push(
        incoming.length,
      );
      stored.push(...accepted);
      return {
        /** Ends the item insert, which is always awaited straight away. */
        onConflictDoNothing: async () => accepted,
        /** Returns the rows the job insert accepted. */
        returning: async () => accepted,
      };
    },
  });
  /** Applies one update to the single row its call site targets. */
  const update = (table: unknown) => ({
    set(values: Row) {
      return {
        where: async () => {
          operations.push("update");
          Object.assign(rowsOf(table)[0] ?? {}, values);
        },
      };
    },
  });
  /** Reads the repository's settings and the parent row the seal locks. */
  const select = () => ({
    from: () => ({
      innerJoin: () => ({
        where: async () => [{ reviewMinimumSeverity: "low" }],
      }),
      where: () => ({
        for: async () => {
          const parent = rowsOf(aiJobs)[0];
          return parent
            ? [
                {
                  status: parent.status,
                  cancelledAt: parent.cancelledAt ?? null,
                },
              ]
            : [];
        },
      }),
    }),
  });
  const fake = {
    query,
    insert,
    update,
    select,
    /** Records the advisory lock the plan takes before anything else. */
    execute: async () => {
      operations.push("execute");
      return [];
    },
    /** Runs the sealing callback against the same in-memory tables. */
    transaction: async <T>(callback: (tx: unknown) => Promise<T>) =>
      callback(fake),
  };
  return {
    db: fake as unknown as Database,
    insertBatchSizes,
    operations,
    jobs: () => rowsOf(aiJobs),
    items: () => rowsOf(aiReviewItems),
    parent: () => rowsOf(aiJobs)[0] as Row,
    /** Next parent lookups return a queued snapshot older than the item rows. */
    serveStaleParent(times: number) {
      staleParentReads = times;
    },
  };
}

describe("reviewItemFingerprint", () => {
  const input = {
    workspaceId: WORKSPACE_ID,
    provider: "openrouter",
    model: "reviewer",
    agentVersion: 14,
    minimumSeverity: "low",
    path: "src/a.ts",
    currentBlobDigest: "current",
    previousBlobDigest: "previous",
    ruleConfigDigest: "rules",
  };

  it("derives a stable sha256 for identical inputs", () => {
    expect(reviewItemFingerprint(input)).toBe(reviewItemFingerprint(input));
    expect(reviewItemFingerprint(input)).toMatch(/^[0-9a-f]{64}$/);
  });

  it("separates workspaces sharing a path and a revision", () => {
    expect(reviewItemFingerprint({ ...input, workspaceId: "other" })).not.toBe(
      reviewItemFingerprint(input),
    );
  });

  it("keeps adjacent fields from bleeding into each other", () => {
    expect(
      reviewItemFingerprint({ ...input, provider: "open", model: "ai-1" }),
    ).not.toBe(
      reviewItemFingerprint({ ...input, provider: "openai", model: "-1" }),
    );
  });

  it("changes with what reviews the file and what it is told to report", () => {
    for (const change of [
      { model: "another" },
      { agentVersion: 15 },
      { minimumSeverity: "high" },
      { ruleConfigDigest: "other" },
    ]) {
      expect(reviewItemFingerprint({ ...input, ...change })).not.toBe(
        reviewItemFingerprint(input),
      );
    }
  });

  it("distinguishes a missing digest from an empty one", () => {
    expect(
      reviewItemFingerprint({ ...input, previousBlobDigest: null }),
    ).not.toBe(reviewItemFingerprint({ ...input, previousBlobDigest: "x" }));
  });
});

describe("sealReviewPlan", () => {
  it("seals one item per changed file and one child per selection", async () => {
    const fake = createFakeDatabase([
      { path: "src/small.ts", additions: 2, deletions: 0 },
      { path: "src/large.ts", additions: 40, deletions: 10 },
      { path: "docs/logo.png", isBinary: true },
    ]);

    const plan = await sealReviewPlan(fake.db, PARENT_ID);

    expect(plan.terminalState).toBeNull();
    expect(plan.itemCount).toBe(3);
    expect(plan.selectedCount).toBe(2);
    expect(plan.waivedCount).toBe(1);
    expect(plan.items.map((item) => item.path)).toEqual([
      "src/large.ts",
      "src/small.ts",
      "docs/logo.png",
    ]);
    expect(plan.items.at(-1)).toMatchObject({
      state: "waived",
      childJobId: null,
      reason: "binary",
    });
    expect(fake.items()).toHaveLength(3);
    const children = fake.jobs().filter((job) => job.id !== PARENT_ID);
    expect(children.filter((job) => job.kind === "review_file")).toHaveLength(
      2,
    );
    expect(children.filter((job) => job.kind === "review_survey")).toHaveLength(
      1,
    );
    expect(plan.surveyJobId).toBe(
      children.find((job) => job.kind === "review_survey")?.id,
    );
  });

  it("seals every changed file of a very large pull request", async () => {
    const files = Array.from({ length: 5_001 }, (_, index) => ({
      path: `src/file-${String(index).padStart(5, "0")}.ts`,
    }));
    const fake = createFakeDatabase(files);

    const plan = await sealReviewPlan(fake.db, PARENT_ID);

    expect(plan.itemCount).toBe(files.length);
    expect(plan.selectedCount).toBe(files.length);
    expect(fake.items()).toHaveLength(files.length);
    expect(Math.max(...fake.insertBatchSizes.jobs)).toBeLessThanOrEqual(500);
    expect(Math.max(...fake.insertBatchSizes.items)).toBeLessThanOrEqual(500);
    expect(fake.insertBatchSizes.jobs).toHaveLength(11);
    expect(fake.insertBatchSizes.items).toHaveLength(11);
    const last = files.at(-1)?.path;
    expect(plan.items.some((item) => item.path === last)).toBe(true);
  });

  it("writes a small fan-out in one insert", async () => {
    const fake = createFakeDatabase([
      { path: "src/a.ts" },
      { path: "src/b.ts" },
      { path: "src/c.ts" },
    ]);

    const plan = await sealReviewPlan(fake.db, PARENT_ID);

    expect(plan.selectedCount).toBe(3);
    expect(fake.operations.filter((op) => op === "insert:job")).toHaveLength(1);
    expect(fake.jobs().filter((job) => job.id !== PARENT_ID)).toHaveLength(4);
  });

  it("takes the advisory lock before it writes anything", async () => {
    const fake = createFakeDatabase([{ path: "src/a.ts" }]);

    await sealReviewPlan(fake.db, PARENT_ID);

    expect(fake.operations[0]).toBe("execute");
    expect(fake.operations.at(-1)).toBe("update");
  });

  it("starts the parent so the UI polls and the clock has an anchor", async () => {
    const now = new Date("2026-08-12T10:00:00Z");
    const fake = createFakeDatabase([{ path: "src/a.ts" }]);

    await sealReviewPlan(fake.db, PARENT_ID, { now });

    expect(fake.parent()).toMatchObject({
      status: "running",
      startedAt: now,
      progress: 1,
      deepReviewTerminalState: null,
    });
    expect(fake.parent().ruleConfigDigest).toMatch(/^[0-9a-f]{64}$/);
  });

  it("copies the parent's scope onto children and reserves nothing", async () => {
    const fake = createFakeDatabase([{ path: "src/a.ts" }]);

    const plan = await sealReviewPlan(fake.db, PARENT_ID);

    const child = fake
      .jobs()
      .find((job) => job.id === plan.items[0]?.childJobId);
    expect(child).toMatchObject({
      workspaceId: WORKSPACE_ID,
      pullRequestId: "pull-request",
      snapshotId: SNAPSHOT_ID,
      userId: "user",
      model: "big-model",
      provider: "opencode",
      agentVersion: 14,
      kind: "review_file",
      parentJobId: PARENT_ID,
      status: "queued",
      reservedInputTokens: 0,
      reservedOutputTokens: 0,
      reservedMicroUsd: 0,
    });
    expect(child?.ruleConfigDigest).toBe(plan.ruleConfigDigest);
  });

  it("returns the sealed plan unchanged when the step replays", async () => {
    const fake = createFakeDatabase([
      { path: "src/a.ts" },
      { path: "docs/logo.png", isBinary: true },
    ]);

    const first = await sealReviewPlan(fake.db, PARENT_ID);
    const jobCount = fake.jobs().length;
    const second = await sealReviewPlan(fake.db, PARENT_ID);

    expect(second.items).toEqual(first.items);
    expect(second.surveyJobId).toBe(first.surveyJobId);
    expect(second.selectedCount).toBe(1);
    expect(fake.jobs()).toHaveLength(jobCount);
    expect(fake.items()).toHaveLength(2);
  });

  it("replays a skipped plan even if the caller still holds a queued parent", async () => {
    const fake = createFakeDatabase([
      { path: "src/a.bin", isBinary: true },
      { path: "src/b.bin", isBinary: true },
    ]);

    const first = await sealReviewPlan(fake.db, PARENT_ID);
    fake.serveStaleParent(1);
    const second = await sealReviewPlan(fake.db, PARENT_ID);

    expect(first.terminalState).toBe("skipped");
    expect(second).toEqual(first);
  });

  it("replays a repository-only compliance survey without duplicating it", async () => {
    const rule = {
      id: "rule-1",
      version: 1,
      title: "Layer boundaries",
      instruction: "Routers may not import persistence adapters directly.",
      pathGlob: "**/*",
      scope: "repository",
      severity: "high",
    };
    const fake = createFakeDatabase([{ path: "src/router.ts" }], {
      reviewScope: "repository_snapshot",
      reviewPurpose: "compliance",
      reviewRules: [rule],
      ruleConfigDigest: "c".repeat(64),
    });

    const first = await sealReviewPlan(fake.db, PARENT_ID);
    const jobCount = fake.jobs().length;
    const second = await sealReviewPlan(fake.db, PARENT_ID);

    expect(first.items).toEqual([
      expect.objectContaining({
        path: "src/router.ts",
        state: "waived",
        reason: "no_applicable_rule",
        childJobId: null,
      }),
    ]);
    expect(first.selectedCount).toBe(0);
    expect(first.waivedCount).toBe(1);
    expect(first.terminalState).toBeNull();
    expect(first.surveyJobId).not.toBeNull();
    expect(second.items).toEqual(first.items);
    expect(second.surveyJobId).toBe(first.surveyJobId);
    expect(fake.jobs()).toHaveLength(jobCount);
  });

  it("counts the denominator by dispatch, not by item state", async () => {
    const fake = createFakeDatabase([{ path: "src/a.ts" }]);

    await sealReviewPlan(fake.db, PARENT_ID);
    const item = fake.items()[0] as Row;
    item.state = "completed";
    const replayed = await sealReviewPlan(fake.db, PARENT_ID);

    expect(replayed.selectedCount).toBe(1);
    expect(replayed.items[0]?.state).toBe("completed");
  });

  it("skips a run that selected nothing without throwing", async () => {
    const fake = createFakeDatabase([
      { path: "docs/logo.png", isBinary: true },
      { path: "README.txt" },
    ]);

    const plan = await sealReviewPlan(fake.db, PARENT_ID);

    expect(plan.terminalState).toBe("skipped");
    expect(plan.selectedCount).toBe(0);
    expect(
      Object.fromEntries(plan.items.map((item) => [item.path, item.reason])),
    ).toEqual({
      "docs/logo.png": "binary",
      "README.txt": "unsupported_extension",
    });
    expect(fake.jobs()).toHaveLength(1);
    expect(fake.parent()).toMatchObject({
      deepReviewTerminalState: "skipped",
      status: "running",
    });
  });

  it("seals nothing for a run stopped while its plan was being built", async () => {
    const fake = createFakeDatabase(
      [{ path: "src/a.ts" }, { path: "src/b.ts" }],
      {
        status: "cancelled",
        cancelledAt: new Date("2026-12-15T10:00:00Z"),
      },
    );

    const plan = await sealReviewPlan(fake.db, PARENT_ID);

    expect(plan).toMatchObject({
      terminalState: "skipped",
      itemCount: 0,
      selectedCount: 0,
      surveyJobId: null,
    });
    expect(fake.jobs()).toHaveLength(1);
    expect(fake.items()).toHaveLength(0);
    expect(fake.parent()).toMatchObject({ status: "cancelled" });
  });

  it("recognises a replayed skip that left no item rows", async () => {
    const fake = createFakeDatabase([], {
      deepReviewTerminalState: "skipped",
      ruleConfigDigest: "a".repeat(64),
    });

    const plan = await sealReviewPlan(fake.db, PARENT_ID);

    expect(plan.terminalState).toBe("skipped");
    expect(plan.itemCount).toBe(0);
    expect(fake.operations).toEqual([]);
  });

  it("waives a protected path and a file carrying a secret", async () => {
    const fake = createFakeDatabase([
      { path: "deploy/credentials.ts" },
      {
        path: "src/leak.ts",
        source: 'const key = "sk-abcdefghijklmnopqrstuv";',
      },
      { path: "src/clean.ts" },
    ]);

    const plan = await sealReviewPlan(fake.db, PARENT_ID);

    expect(
      Object.fromEntries(
        plan.items.map((item) => [item.path, item.reason ?? "selected"]),
      ),
    ).toEqual({
      "src/clean.ts": "selected",
      "deploy/credentials.ts": "protected_path",
      "src/leak.ts": "secret_detected",
    });
  });

  it("reviews a deleted file from its previous revision", async () => {
    const fake = createFakeDatabase([
      {
        path: "src/gone.ts",
        changeType: "deleted",
        source: null,
        previousSource: "export const removed = true;\n",
      },
    ]);

    const plan = await sealReviewPlan(fake.db, PARENT_ID);

    expect(plan.selectedCount).toBe(1);
    expect(plan.items[0]).toMatchObject({
      path: "src/gone.ts",
      changeType: "deleted",
      state: "selected",
    });
    expect(plan.items[0]?.childJobId).not.toBeNull();
  });

  it("waives a file whose blob never finished uploading", async () => {
    const fake = createFakeDatabase([
      { path: "src/pending.ts", blobState: "uploading" },
    ]);

    const plan = await sealReviewPlan(fake.db, PARENT_ID);

    expect(plan.items[0]).toMatchObject({
      state: "waived",
      reason: "no_source",
    });
  });

  it("waives a file whose source cannot be read back", async () => {
    const fake = createFakeDatabase([{ path: "src/torn.ts" }]);
    sources.delete("0-current");

    const plan = await sealReviewPlan(fake.db, PARENT_ID);

    expect(plan.items[0]).toMatchObject({
      state: "waived",
      reason: "no_source",
    });
  });

  it("reads source policy decisions in a bounded wave", async () => {
    const files = Array.from({ length: 20 }, (_, index) => ({
      path: `src/file-${index}.ts`,
      source:
        index % 3 === 0
          ? 'const key = "sk-abcdefghijklmnopqrstuv";'
          : "const value = 1;\n",
    }));
    const fake = createFakeDatabase(files);
    /** Stands in until the executor supplies the real resolver. */
    let release = () => {};
    reads.hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    reads.maximumActive = 0;

    const sealing = sealReviewPlan(fake.db, PARENT_ID);
    await vi.waitFor(() => expect(reads.active).toBe(8));
    release();
    const plan = await sealing;
    reads.hold = null;

    expect(reads.maximumActive).toBe(8);
    expect(
      Object.fromEntries(
        plan.items.map((item) => [item.path, item.reason ?? "selected"]),
      ),
    ).toEqual(
      Object.fromEntries(
        files.map((file, index) => [
          file.path,
          index % 3 === 0 ? "secret_detected" : "selected",
        ]),
      ),
    );
  });

  it("refuses to seal a plan for a job that is not a review", async () => {
    const fake = createFakeDatabase([{ path: "src/a.ts" }], {
      kind: "explain",
    });

    await expect(sealReviewPlan(fake.db, PARENT_ID)).rejects.toThrow(
      "Deep review plan requires a review job",
    );
  });
});
