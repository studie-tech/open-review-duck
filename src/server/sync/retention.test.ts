import { describe, expect, it, vi } from "vitest";
import {
  isSnapshotPrunable,
  nextPrunableSnapshot,
  type ReviewHistoryCheck,
} from "./retention";

const now = new Date("2026-07-22T12:00:00.000Z");
/** Returns a stable test timestamp before the fixed clock. */
const daysAgo = (days: number) => new Date(now.getTime() - days * 86_400_000);

interface Snapshot {
  id: string;
  version: number;
  createdAt: Date;
}

interface Limits {
  retentionDays: number;
  retentionSnapshots: number;
  needed: ReadonlySet<string>;
  now: Date;
}

/** Builds snapshot versions 1..n of one pull request, one day apart, newest today. */
const revisions = (count: number): Snapshot[] =>
  Array.from({ length: count }, (_, index) => ({
    id: `v${index + 1}`,
    version: index + 1,
    createdAt: daysAgo(count - 1 - index),
  }));

/** Answers the history check from a fixed set of snapshots that hold history. */
const holding =
  (needed: ReadonlySet<string>): ReviewHistoryCheck =>
  async ({ id }) =>
    needed.has(id);

/** Lists every published snapshot retention deletes, oldest first. */
async function prunable(snapshots: Snapshot[], limits: Limits) {
  const check = holding(limits.needed);
  const ids: string[] = [];
  for (const { id } of [...snapshots].sort((a, b) => a.version - b.version)) {
    if (await isSnapshotPrunable(snapshots, limits, check, id)) ids.push(id);
  }
  return ids;
}

/**
 * The retention rule spelled out over the whole list: walk the published
 * snapshots newest first, keep the newest, then each wanted one while the
 * count limit has room.
 */
function referencePrunable(snapshots: Snapshot[], limits: Limits) {
  const cutoff = new Date(
    limits.now.getTime() - limits.retentionDays * 86_400_000,
  );
  const published = snapshots
    .filter(({ version }) => version > 0)
    .sort((left, right) => right.version - left.version);
  let room = Math.max(0, limits.retentionSnapshots - 1);
  const pruned: string[] = [];
  for (const [index, snapshot] of published.slice(1).entries()) {
    const wanted =
      snapshot.createdAt >= cutoff &&
      (index === 0 ||
        (limits.retentionSnapshots > 2 && limits.needed.has(snapshot.id)));
    if (wanted && room > 0) room -= 1;
    else pruned.push(snapshot.id);
  }
  return pruned.reverse();
}

describe("retention decisions", () => {
  it("keeps the newest and the previous snapshot and prunes the rest oldest first", async () => {
    const limits = {
      retentionDays: 30,
      retentionSnapshots: 5,
      needed: new Set<string>(),
      now,
    };
    expect(await prunable(revisions(5), limits)).toEqual(["v1", "v2", "v3"]);
    expect(
      await nextPrunableSnapshot(revisions(5), limits, holding(limits.needed)),
    ).toEqual({ snapshotId: "v1", more: true });
  });

  it("keeps older snapshots that hold review history no newer one repeats", async () => {
    expect(
      await prunable(revisions(6), {
        retentionDays: 30,
        retentionSnapshots: 5,
        needed: new Set(["v2", "v4"]),
        now,
      }),
    ).toEqual(["v1", "v3"]);
  });

  it("keeps the most recent needed snapshots when the count limit is smaller", async () => {
    expect(
      await prunable(revisions(6), {
        retentionDays: 30,
        retentionSnapshots: 3,
        needed: new Set(["v1", "v2", "v4"]),
        now,
      }),
    ).toEqual(["v1", "v2", "v3"]);
  });

  it("never keeps a snapshot past the age limit, needed or not", async () => {
    expect(
      await prunable(revisions(5), {
        retentionDays: 2,
        retentionSnapshots: 5,
        needed: new Set(["v1", "v3"]),
        now,
      }),
    ).toEqual(["v1", "v2"]);
  });

  it("drops the previous snapshot when the count limit keeps only one", async () => {
    expect(
      await prunable(revisions(3), {
        retentionDays: 30,
        retentionSnapshots: 1,
        needed: new Set(["v1"]),
        now,
      }),
    ).toEqual(["v1", "v2"]);
  });

  it("ignores history when the count limit leaves no room beyond the previous snapshot", async () => {
    expect(
      await prunable(revisions(5), {
        retentionDays: 30,
        retentionSnapshots: 2,
        needed: new Set(["v1", "v2", "v3"]),
        now,
      }),
    ).toEqual(["v1", "v2", "v3"]);
  });

  it("preserves the newest snapshot even outside a newly tightened policy", async () => {
    const snapshots = [
      { id: "previous", version: 1, createdAt: daysAgo(10) },
      { id: "active", version: 2, createdAt: daysAgo(9) },
    ];
    expect(
      await prunable(snapshots, {
        retentionDays: 1,
        retentionSnapshots: 1,
        needed: new Set(),
        now,
      }),
    ).toEqual(["previous"]);
  });

  it("leaves retired snapshots out of the decision", async () => {
    const snapshots = [
      { id: "v1", version: 1, createdAt: daysAgo(4) },
      { id: "retired", version: -2, createdAt: daysAgo(3) },
      { id: "v3", version: 3, createdAt: daysAgo(2) },
      { id: "v4", version: 4, createdAt: daysAgo(1) },
    ];
    const check = vi.fn(holding(new Set(["v1"])));
    const limits = { retentionDays: 30, retentionSnapshots: 5, now };
    expect(await isSnapshotPrunable(snapshots, limits, check, "v1")).toBe(
      false,
    );
    expect(await isSnapshotPrunable(snapshots, limits, check, "retired")).toBe(
      false,
    );
    // v3 is the previous snapshot; the retired one is no newer snapshot.
    expect(check).toHaveBeenCalledWith(snapshots[0], {
      newest: snapshots[3],
      newer: [snapshots[2]],
    });
  });

  it("asks about one snapshot when the oldest holds no history", async () => {
    const snapshots = revisions(155);
    const check = vi.fn(holding(new Set()));
    expect(
      await nextPrunableSnapshot(
        snapshots,
        { retentionDays: 365, retentionSnapshots: 5, now },
        check,
      ),
    ).toEqual({ snapshotId: "v1", more: true });
    expect(check).toHaveBeenCalledOnce();
    expect(
      await isSnapshotPrunable(
        snapshots,
        { retentionDays: 365, retentionSnapshots: 5, now },
        check,
        "v1",
      ),
    ).toBe(true);
    expect(check).toHaveBeenCalledTimes(2);
  });

  it("asks about no more snapshots than the count limit keeps when all hold history", async () => {
    const snapshots = revisions(155);
    const check = vi.fn(holding(new Set(snapshots.map(({ id }) => id))));
    expect(
      await nextPrunableSnapshot(
        snapshots,
        { retentionDays: 365, retentionSnapshots: 5, now },
        check,
      ),
    ).toEqual({ snapshotId: "v1", more: true });
    // The oldest, then the three candidates the count limit keeps after
    // the previous snapshot.
    expect(check).toHaveBeenCalledTimes(4);
  });

  it("decides like the rule over the whole list", async () => {
    let seed = 7;
    /** A small deterministic pseudo-random generator. */
    const random = () => {
      seed = (seed * 48_271) % 2_147_483_647;
      return seed / 2_147_483_647;
    };
    for (let round = 0; round < 400; round++) {
      const count = 1 + Math.floor(random() * 9);
      const snapshots = revisions(count).map((snapshot) => ({
        ...snapshot,
        createdAt: daysAgo(Math.floor(random() * 12)),
      }));
      const limits = {
        retentionDays: 1 + Math.floor(random() * 10),
        retentionSnapshots: Math.floor(random() * 6),
        needed: new Set(
          snapshots.filter(() => random() < 0.4).map(({ id }) => id),
        ),
        now,
      };
      const expected = referencePrunable(snapshots, limits);
      expect(await prunable(snapshots, limits)).toEqual(expected);
      const next = await nextPrunableSnapshot(
        snapshots,
        limits,
        holding(limits.needed),
      );
      if (expected.length === 0) expect(next).toBeUndefined();
      else expect(expected).toContain(next?.snapshotId);
    }
  });
});
