import { randomUUID } from "node:crypto";
import { appendFileSync } from "node:fs";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  providerConnections,
  pullRequests,
  repositories,
  repositoryBranchMonitors,
  reviewSnapshots,
  reviewUnitVersions,
  signOffs,
  snapshotFiles,
  users,
  workspaces,
} from "@/drizzle/schema";
import { db } from "~/server/db";

/**
 * Measures a whole-branch synchronization at production scale: time, memory
 * and the longest event-loop block of each stage, for a first capture and for
 * two that publish over a reviewer's sign-offs, and the write-ahead log each one
 * writes, which is what publication costs the database. It only runs when
 * asked for:
 *
 *   LARGE_SYNC_FILES=6000 LARGE_SYNC_REPORT=/tmp/large-sync.txt \
 *     pnpm test:integration src/server/repo-reviews/large-sync.bench.integration.test.ts
 *
 * 6,000 files of this shape hold 60,000 review units. Each module calls the
 * one before it; `LARGE_SYNC_CYCLE=3000` instead makes the first 3,000 modules
 * call the next one round a ring, the import cycle a large monorepo grows.
 * Started with `NODE_OPTIONS=--expose-gc`, every stage boundary also reports
 * the memory still reachable after a full collection.
 */
const FILES = Number(process.env.LARGE_SYNC_FILES ?? 0);
const CYCLE = Number(process.env.LARGE_SYNC_CYCLE ?? 0);
const BODY_LINES = Number(process.env.LARGE_SYNC_BODY_LINES ?? 20);

/** Emits a function body long enough to resemble application code. */
function body(index: number, revision: number) {
  const lines: string[] = [];
  for (let line = 0; line < BODY_LINES; line += 1) {
    lines.push(
      line % 3 === 0
        ? `    const value${line} = input.items.filter((item) => item.weight > ${line + (index % 7)}).length + ${revision};`
        : line % 3 === 1
          ? `    if (value${line - 1} > ${line * 3}) total += value${line - 1} * ${index % 11}; // adjust running total`
          : `    total = Math.max(total, await this.store.read(\`key-${index}-${line}\`, { fallback: ${line} }));`,
    );
  }
  return lines;
}

const state = vi.hoisted(() => ({
  sha: "",
  files: new Map<string, string>(),
}));

vi.mock("~/server/providers/credentials", () => ({
  providerForConnection: async () => ({
    getBranch: async () => ({
      sha: state.sha,
      webUrl: "https://github.com/reviewduck/large-sync/tree/main",
    }),
    listRepositoryFiles: async () => [...state.files.keys()],
    getFileContent: async (_repository: string, path: string) =>
      state.files.get(path),
  }),
}));

const stageMarks = vi.hoisted(() => ({
  onPrepare: undefined as (() => void) | undefined,
}));

vi.mock("~/server/sync/persist-snapshot-analysis", async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import("~/server/sync/persist-snapshot-analysis")
    >();
  return {
    ...actual,
    prepareSnapshotAnalysis: (
      ...args: Parameters<typeof actual.prepareSnapshotAnalysis>
    ) => {
      stageMarks.onPrepare?.();
      return actual.prepareSnapshotAnalysis(...args);
    },
  };
});

const { syncRepositoryBranch } = await import("./sync");

/** Builds one synthetic TypeScript module with roughly eight review units. */
function moduleSource(index: number, revision: number) {
  const name = `Module${index}`;
  const dependency =
    index < CYCLE ? (index + 1) % CYCLE : index > 0 ? index - 1 : 0;
  const lines = [
    `import { helper${dependency}A } from "../m${dependency}/module${dependency}";`,
    "",
    `export interface ${name}Options {`,
    "  readonly label: string;",
    "  readonly count: number;",
    "}",
    "",
    `export class ${name}Service {`,
    "  private readonly cache = new Map<string, number>();",
    "",
    `  constructor(private readonly options: ${name}Options) {}`,
    "",
    "  async compute(input: { items: { weight: number }[] }) {",
    "    let total = 0;",
    ...body(index, revision),
    "    return total;",
    "  }",
    "",
    "  remember(key: string, value: number) {",
    "    if (this.cache.has(key)) return this.cache.get(key);",
    "    this.cache.set(key, value);",
    "    return value;",
    "  }",
    "}",
    "",
  ];
  for (const suffix of ["A", "B", "C", "D"]) {
    lines.push(
      `export async function helper${index}${suffix}(value: number) {`,
      `  const doubled = value * 2 + ${index};`,
      ...body(index + suffix.charCodeAt(0), 0).map((line) =>
        line
          .replace("this.store", "globalStore")
          .replace("input.items", "[{ weight: value }]")
          .slice(2),
      ),
      "  if (doubled > 100) {",
      `    return helper${dependency}A(doubled - 100);`,
      "  }",
      "  return doubled;",
      "}",
      "",
    );
  }
  return lines.join("\n");
}

/** Replaces the whole synthetic tree at a new revision. */
function writeTree(revision: number, changedEvery: number) {
  state.sha = revision.toString(16).padStart(40, "0");
  for (let index = 0; index < FILES; index += 1) {
    const path = `src/m${index}/module${index}.ts`;
    const changed = changedEvery > 0 && index % changedEvery === 0;
    state.files.set(path, moduleSource(index, changed ? revision : 0));
  }
}

const fixture = {
  userId: `large-sync-${randomUUID()}`,
  workspaceId: randomUUID(),
  connectionId: randomUUID(),
  repositoryId: randomUUID(),
  pullRequestId: randomUUID(),
  monitorId: randomUUID(),
};

beforeAll(async () => {
  await db.insert(users).values({ id: fixture.userId });
  await db.insert(workspaces).values({
    id: fixture.workspaceId,
    ownerId: fixture.userId,
    name: "Large sync",
    slug: `large-sync-${randomUUID()}`,
  });
  await db.insert(providerConnections).values({
    id: fixture.connectionId,
    workspaceId: fixture.workspaceId,
    provider: "github",
    externalAccountId: `large-sync-${randomUUID()}`,
    displayName: "Large sync",
  });
  await db.insert(repositories).values({
    id: fixture.repositoryId,
    workspaceId: fixture.workspaceId,
    connectionId: fixture.connectionId,
    externalId: `large-sync-${randomUUID()}`,
    owner: "reviewduck",
    name: "large-sync",
    defaultBranch: "main",
    webUrl: "https://github.com/reviewduck/large-sync",
  });
  await db.insert(pullRequests).values({
    id: fixture.pullRequestId,
    repositoryId: fixture.repositoryId,
    externalId: `branch-${randomUUID()}`,
    number: 0,
    title: "Large sync branch",
    authorLogin: "reviewduck",
    sourceBranch: "main",
    targetBranch: "main",
    headSha: "0".repeat(40),
    baseSha: "0".repeat(40),
    webUrl: "https://github.com/reviewduck/large-sync/tree/main",
  });
  await db.insert(repositoryBranchMonitors).values({
    id: fixture.monitorId,
    workspaceId: fixture.workspaceId,
    repositoryId: fixture.repositoryId,
    pullRequestId: fixture.pullRequestId,
    branch: "main",
    createdBy: fixture.userId,
  });
}, 600_000);

afterAll(async () => {
  await db
    .delete(pullRequests)
    .where(eq(pullRequests.id, fixture.pullRequestId));
  await db.delete(users).where(eq(users.id, fixture.userId));
}, 600_000);

/** Converts bytes to whole mebibytes. */
const mb = (bytes: number) => Math.round(bytes / 1024 / 1024);

/** Reads the database's current write-ahead log position. */
async function walPosition() {
  const {
    rows: [row],
  } = await db.execute<{ position: string }>(
    sql`select pg_current_wal_lsn()::text as position`,
  );
  return row?.position ?? "0/0";
}

/** Counts the write-ahead log bytes written since a position. */
async function walSince(position: string) {
  const {
    rows: [row],
  } = await db.execute<{ bytes: string }>(
    sql`select pg_wal_lsn_diff(pg_current_wal_lsn(), ${position}::pg_lsn)::text as bytes`,
  );
  return Number(row?.bytes ?? 0);
}

/** Formats one memory reading and the peaks of the stage it closes. */
function memoryText(
  memory: NodeJS.MemoryUsage,
  peaks: { rss: number; heap: number; external: number },
) {
  return [
    `rss=${mb(memory.rss)}MB`,
    `peakRss=${mb(peaks.rss)}MB`,
    `heap=${mb(memory.heapUsed)}MB`,
    `peakHeap=${mb(peaks.heap)}MB`,
    `ext=${mb(memory.external)}MB`,
    `peakExt=${mb(peaks.external)}MB`,
    `arrayBuffers=${mb(memory.arrayBuffers)}MB`,
  ].join(" ");
}

/**
 * Runs one synchronization while recording per-stage time, event-loop
 * blocking, and resident, heap, external and array-buffer memory: the reading
 * at the stage's end and the peak sampled during it. Storing ends once every
 * file is stored; reading the preceding review state and preparing the layout
 * are reported apart from it.
 */
async function measuredSync(label: string, force = false) {
  const started = performance.now();
  let stageStarted = started;
  let stage = "start";
  const peaks = { rss: 0, heap: 0, external: 0 };
  let lastTick = performance.now();
  let stageAtLastTick = stage;
  const blocks = new Map<string, number>();
  const transitions: { at: number; stage: string }[] = [];
  /** Keeps the longest block seen in one stage. */
  const noteBlock = (name: string, ms: number) => {
    blocks.set(name, Math.max(blocks.get(name) ?? 0, ms));
  };
  /** Folds one memory reading into the current stage's peaks. */
  const sample = () => {
    const memory = process.memoryUsage();
    peaks.rss = Math.max(peaks.rss, memory.rss);
    peaks.heap = Math.max(peaks.heap, memory.heapUsed);
    peaks.external = Math.max(peaks.external, memory.external);
    return memory;
  };
  const sampler = setInterval(() => {
    const now = performance.now();
    // Time past the tick's due moment blocked the loop; each stage that ran
    // during it is charged only for its own part.
    const due = lastTick + 20;
    let from = lastTick;
    let current = stageAtLastTick;
    for (const transition of transitions) {
      noteBlock(current, transition.at - Math.max(from, due));
      from = transition.at;
      current = transition.stage;
    }
    noteBlock(current, now - Math.max(from, due));
    transitions.length = 0;
    lastTick = now;
    stageAtLastTick = stage;
    sample();
  }, 20);
  const stages: { name: string; ms: number; text: string }[] = [];
  /** Records the stage that just ended and starts the next one. */
  const close = (next: string) => {
    if (next === stage) return;
    const now = performance.now();
    const memory = sample();
    // Started with --expose-gc, each boundary also reports what is still
    // reachable once garbage is collected.
    // The collection pause is charged to a stage of its own, so neither the
    // stage that ended nor the next one counts it.
    const collect = (globalThis as { gc?: () => void }).gc;
    if (collect) transitions.push({ at: now, stage: "collecting" });
    collect?.();
    const live = collect ? process.memoryUsage() : undefined;
    const resumed = performance.now();
    stages.push({
      name: stage,
      ms: Math.round(now - stageStarted),
      text: `${memoryText(memory, peaks)} maxRSS=${Math.round(process.resourceUsage().maxRSS / 1024)}MB${live ? ` liveHeap=${mb(live.heapUsed)}MB liveRss=${mb(live.rss)}MB liveExt=${mb(live.external)}MB` : ""}`,
    });
    peaks.rss = 0;
    peaks.heap = 0;
    peaks.external = 0;
    stage = next;
    stageStarted = resumed;
    transitions.push({ at: resumed, stage: next });
  };
  const names: Record<number, string> = {
    10: "fetching",
    18: "listing",
    28: "downloading",
    55: "analyzing",
    72: "storing",
    87: "priorState",
    88: "saving",
  };
  stageMarks.onPrepare = () => close("preparing");
  const walBefore = await walPosition();
  let result: Awaited<ReturnType<typeof syncRepositoryBranch>>;
  try {
    result = await syncRepositoryBranch(db, fixture.monitorId, {
      force,
      onProgress: async (progress) => {
        const name = names[progress];
        if (name) close(name);
      },
    });
    close("done");
    await new Promise((resolve) => setTimeout(resolve, 50));
  } finally {
    clearInterval(sampler);
    stageMarks.onPrepare = undefined;
  }
  const rows = stages.map(
    ({ name, ms, text }) =>
      `${label} ${name.padEnd(12)} ${String(ms).padStart(7)}ms maxBlock=${String(Math.round(blocks.get(name) ?? 0)).padStart(6)}ms ${text}`,
  );
  const totalMs = Math.round(performance.now() - started);
  const walBytes = await walSince(walBefore);
  const versions = await db.$count(
    reviewUnitVersions,
    eq(reviewUnitVersions.pullRequestId, fixture.pullRequestId),
  );
  rows.push(
    `${label} total ${totalMs}ms maxRSS=${Math.round(process.resourceUsage().maxRSS / 1024)}MB units=${result.unitCount} wal=${mb(walBytes)}MB versions=${versions}`,
  );
  appendFileSync(
    process.env.LARGE_SYNC_REPORT ?? "/dev/stderr",
    `${rows.join("\n")}\n`,
  );
  return result;
}

describe.skipIf(FILES === 0)("large repository synchronization", () => {
  it("synchronizes a large branch three times", async () => {
    const baseline = process.memoryUsage();
    appendFileSync(
      process.env.LARGE_SYNC_REPORT ?? "/dev/stderr",
      `baseline NODE_ENV=${process.env.NODE_ENV} ${memoryText(baseline, { rss: baseline.rss, heap: baseline.heapUsed, external: baseline.external })}\n`,
    );
    writeTree(1, 0);
    const first = await measuredSync("initial");
    expect(first.snapshotCreated).toBe(true);
    // Sign off a slice of units, so the next revisions publish over review
    // state.
    await db.execute(sql`
      insert into ${signOffs} ("userId", "semanticHash", "pullRequestId", "stableKey", "unitVersionId")
      select ${fixture.userId}, version."semanticHash", version."pullRequestId",
        version."stableKey", version.id
      from ${snapshotFiles} file
      cross join lateral unnest(file."unitIds") as listed(id)
      join ${reviewUnitVersions} version on version.id = listed.id
      where file."snapshotId" = ${first.snapshotId} and version.kind <> 'file'
      limit 5000`);
    writeTree(2, 20);
    const second = await measuredSync("update");
    expect(second.snapshotCreated).toBe(true);
    // The first update compares every file with a first capture that had no
    // previous source; the next one is the steady state of a branch.
    writeTree(3, 20);
    const third = await measuredSync("steady");
    expect(third.snapshotCreated).toBe(true);
    const snapshots = await db.$count(
      reviewSnapshots,
      eq(reviewSnapshots.pullRequestId, fixture.pullRequestId),
    );
    expect(snapshots).toBe(3);
  }, 3_600_000);
});
