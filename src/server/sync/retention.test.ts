import { describe, expect, it } from "vitest";
import { prunableSnapshotIds, snapshotsKeptForHistory } from "./retention";

const now = new Date("2026-07-22T12:00:00.000Z");
/** Returns a stable test timestamp before the fixed clock. */
const daysAgo = (days: number) => new Date(now.getTime() - days * 86_400_000);

/** Builds snapshot versions 1..n of one pull request, one day apart, newest today. */
const revisions = (count: number) =>
  Array.from({ length: count }, (_, index) => ({
    id: `v${index + 1}`,
    version: index + 1,
    createdAt: daysAgo(count - 1 - index),
  }));

describe("prunableSnapshotIds", () => {
  it("keeps the newest and the previous snapshot and prunes the rest oldest first", () => {
    expect(
      prunableSnapshotIds(revisions(5), {
        retentionDays: 30,
        retentionSnapshots: 5,
        needed: new Set(),
        now,
      }),
    ).toEqual(["v1", "v2", "v3"]);
  });

  it("keeps older snapshots that hold review history no newer one repeats", () => {
    expect(
      prunableSnapshotIds(revisions(6), {
        retentionDays: 30,
        retentionSnapshots: 5,
        needed: new Set(["v2", "v4"]),
        now,
      }),
    ).toEqual(["v1", "v3"]);
  });

  it("keeps the most recent needed snapshots when the count limit is smaller", () => {
    expect(
      prunableSnapshotIds(revisions(6), {
        retentionDays: 30,
        retentionSnapshots: 3,
        needed: new Set(["v1", "v2", "v4"]),
        now,
      }),
    ).toEqual(["v1", "v2", "v3"]);
  });

  it("never keeps a snapshot past the age limit, needed or not", () => {
    expect(
      prunableSnapshotIds(revisions(5), {
        retentionDays: 2,
        retentionSnapshots: 5,
        needed: new Set(["v1", "v3"]),
        now,
      }),
    ).toEqual(["v1", "v2"]);
  });

  it("drops the previous snapshot when the count limit keeps only one", () => {
    expect(
      prunableSnapshotIds(revisions(3), {
        retentionDays: 30,
        retentionSnapshots: 1,
        needed: new Set(["v1"]),
        now,
      }),
    ).toEqual(["v1", "v2"]);
  });

  it("preserves the newest snapshot even outside a newly tightened policy", () => {
    expect(
      prunableSnapshotIds(
        [
          { id: "previous", version: 1, createdAt: daysAgo(10) },
          { id: "active", version: 2, createdAt: daysAgo(9) },
        ],
        {
          retentionDays: 1,
          retentionSnapshots: 1,
          needed: new Set(),
          now,
        },
      ),
    ).toEqual(["previous"]);
  });

  it("finishes half-deleted snapshots first and never counts them as kept", () => {
    expect(
      prunableSnapshotIds(
        [
          { id: "retired", version: -2, createdAt: daysAgo(3) },
          { id: "v1", version: 1, createdAt: daysAgo(4) },
          { id: "v3", version: 3, createdAt: daysAgo(2) },
          { id: "v4", version: 4, createdAt: daysAgo(1) },
        ],
        {
          retentionDays: 30,
          retentionSnapshots: 5,
          needed: new Set(["retired", "v1"]),
          now,
        },
      ),
    ).toEqual(["retired"]);
  });
});

describe("snapshotsKeptForHistory", () => {
  it("asks about the snapshots older than the previous one inside the age limit", () => {
    const { previous, candidates } = snapshotsKeptForHistory(revisions(5), {
      retentionDays: 3,
      retentionSnapshots: 5,
      now,
    });
    expect(previous?.id).toBe("v4");
    expect(candidates.map(({ id }) => id)).toEqual(["v3", "v2"]);
  });

  it("asks nothing when the count limit leaves no room beyond the previous snapshot", () => {
    expect(
      snapshotsKeptForHistory(revisions(5), {
        retentionDays: 30,
        retentionSnapshots: 2,
        now,
      }).candidates,
    ).toEqual([]);
  });

  it("ignores snapshots a sweep has started deleting", () => {
    const { previous, candidates } = snapshotsKeptForHistory(
      [
        { id: "v1", version: 1, createdAt: daysAgo(4) },
        { id: "retired", version: -2, createdAt: daysAgo(3) },
        { id: "v3", version: 3, createdAt: daysAgo(2) },
        { id: "v4", version: 4, createdAt: daysAgo(1) },
      ],
      { retentionDays: 30, retentionSnapshots: 5, now },
    );
    expect(previous?.id).toBe("v3");
    expect(candidates.map(({ id }) => id)).toEqual(["v1"]);
  });
});
