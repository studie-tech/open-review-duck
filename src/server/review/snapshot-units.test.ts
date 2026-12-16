import { describe, expect, it } from "vitest";
import {
  type MemberReviewFacts,
  memberReviewState,
  type ReviewerSnapshotState,
  reviewStateForMembers,
  signedOffSinceSnapshot,
  signOffTarget,
} from "./snapshot-units";

const published = new Date("2026-12-01T12:00:00Z");
const before = new Date("2026-11-30T12:00:00Z");
const after = new Date("2026-12-02T12:00:00Z");

/** Facts for a member nobody has touched since an earlier revision. */
function facts(overrides: Partial<MemberReviewFacts> = {}): MemberReviewFacts {
  return {
    signOffCarried: null,
    waiting: false,
    existedBefore: true,
    requiresReReview: false,
    changedSinceSignOff: false,
    ...overrides,
  };
}

/** A reviewer's state on a snapshot, empty unless given. */
function reviewer(
  overrides: Partial<ReviewerSnapshotState> = {},
): ReviewerSnapshotState {
  return {
    signOffs: [],
    waits: [],
    changedSinceSignOffKeys: new Set(),
    previousStableKeys: new Set(),
    ...overrides,
  };
}

describe("memberReviewState", () => {
  it("reads a member without sign-off or wait as pending", () => {
    expect(memberReviewState(facts(), 2)).toEqual({
      status: "pending",
      signOffOrigin: "none",
      revisionState: "unchanged",
      changedSinceSignOff: false,
    });
  });

  it("tells a sign-off on this revision from one carried into it", () => {
    expect(memberReviewState(facts({ signOffCarried: false }), 2)).toEqual(
      expect.objectContaining({
        status: "signed_off",
        signOffOrigin: "current",
      }),
    );
    expect(memberReviewState(facts({ signOffCarried: true }), 2)).toEqual(
      expect.objectContaining({
        status: "signed_off",
        signOffOrigin: "preserved",
      }),
    );
  });

  it("reads a member changed since its sign-off as changed and updated", () => {
    expect(
      memberReviewState(
        facts({ requiresReReview: true, changedSinceSignOff: true }),
        3,
      ),
    ).toEqual({
      status: "changed",
      signOffOrigin: "none",
      revisionState: "updated",
      changedSinceSignOff: true,
    });
  });

  it("lets a wait outrank a sign-off, and a sign-off outrank a change", () => {
    expect(
      memberReviewState(
        facts({
          waiting: true,
          signOffCarried: false,
          requiresReReview: true,
          changedSinceSignOff: true,
        }),
        2,
      ),
    ).toEqual({
      status: "waiting",
      signOffOrigin: "current",
      revisionState: "updated",
      changedSinceSignOff: true,
    });
    expect(
      memberReviewState(
        facts({
          signOffCarried: false,
          requiresReReview: true,
          changedSinceSignOff: true,
        }),
        2,
      ).status,
    ).toBe("signed_off");
  });

  it("calls every member of a first revision initial and others new", () => {
    expect(
      memberReviewState(facts({ existedBefore: false }), 1).revisionState,
    ).toBe("initial");
    expect(
      memberReviewState(facts({ existedBefore: false }), 2).revisionState,
    ).toBe("new");
  });
});

describe("reviewStateForMembers", () => {
  const members = [
    { id: "signed", stableKey: "a", requiresReReview: false },
    { id: "carried", stableKey: "b", requiresReReview: false },
    { id: "changed", stableKey: "c", requiresReReview: true },
    { id: "waiting", stableKey: "d", requiresReReview: false },
    { id: "pending", stableKey: "e", requiresReReview: false },
    { id: "new", stableKey: "f", requiresReReview: false },
    { id: "updated", stableKey: "g", requiresReReview: true },
  ];
  const state = reviewer({
    signOffs: [
      { unitId: "signed", signedOffAt: after },
      { unitId: "carried", signedOffAt: before },
    ],
    waits: [{ unitId: "waiting", waitingSince: after }],
    changedSinceSignOffKeys: new Set(["c"]),
    previousStableKeys: new Set(["a", "b", "c", "d", "e", "g"]),
  });

  it("derives each reviewer state in the members' order", () => {
    expect(
      reviewStateForMembers(members, state, {
        version: 2,
        createdAt: published,
      }),
    ).toEqual([
      {
        status: "signed_off",
        signOffOrigin: "current",
        revisionState: "unchanged",
        changedSinceSignOff: false,
        waitingSince: null,
      },
      {
        status: "signed_off",
        signOffOrigin: "preserved",
        revisionState: "unchanged",
        changedSinceSignOff: false,
        waitingSince: null,
      },
      {
        status: "changed",
        signOffOrigin: "none",
        revisionState: "updated",
        changedSinceSignOff: true,
        waitingSince: null,
      },
      {
        status: "waiting",
        signOffOrigin: "none",
        revisionState: "unchanged",
        changedSinceSignOff: false,
        waitingSince: after,
      },
      {
        status: "pending",
        signOffOrigin: "none",
        revisionState: "unchanged",
        changedSinceSignOff: false,
        waitingSince: null,
      },
      {
        status: "pending",
        signOffOrigin: "none",
        revisionState: "new",
        changedSinceSignOff: false,
        waitingSince: null,
      },
      {
        status: "pending",
        signOffOrigin: "none",
        revisionState: "updated",
        changedSinceSignOff: false,
        waitingSince: null,
      },
    ]);
  });

  it("only marks a changed member as changed since a sign-off", () => {
    const [unchanged] = reviewStateForMembers(
      [{ id: "unchanged", stableKey: "c", requiresReReview: false }],
      state,
      { version: 2, createdAt: published },
    );
    expect(unchanged).toMatchObject({
      status: "pending",
      changedSinceSignOff: false,
    });
  });

  it("agrees with the per-member derivation for every member", () => {
    const states = reviewStateForMembers(members, state, {
      version: 2,
      createdAt: published,
    });
    expect(states.map(({ waitingSince: _, ...rest }) => rest)).toEqual([
      memberReviewState(facts({ signOffCarried: false }), 2),
      memberReviewState(facts({ signOffCarried: true }), 2),
      memberReviewState(
        facts({ requiresReReview: true, changedSinceSignOff: true }),
        2,
      ),
      memberReviewState(facts({ waiting: true }), 2),
      memberReviewState(facts(), 2),
      memberReviewState(facts({ existedBefore: false }), 2),
      memberReviewState(facts({ requiresReReview: true }), 2),
    ]);
  });
});

describe("signedOffSinceSnapshot", () => {
  it("locks a layout only for a sign-off made on this revision", () => {
    const snapshot = { createdAt: published };
    expect(signedOffSinceSnapshot(reviewer(), snapshot)).toBe(false);
    expect(
      signedOffSinceSnapshot(
        reviewer({ signOffs: [{ unitId: "a", signedOffAt: before }] }),
        snapshot,
      ),
    ).toBe(false);
    expect(
      signedOffSinceSnapshot(
        reviewer({
          signOffs: [
            { unitId: "a", signedOffAt: before },
            { unitId: "b", signedOffAt: published },
          ],
        }),
        snapshot,
      ),
    ).toBe(true);
  });
});

describe("signOffTarget", () => {
  const requested = { id: "old", semanticHash: "reviewed" };

  it("keeps the reviewed unit when the newest snapshot no longer holds it", () => {
    expect(signOffTarget(requested, undefined)).toBe(requested);
  });

  it("moves an approval onto an unchanged successor", () => {
    const latest = {
      id: "new",
      semanticHash: "reviewed",
      requiresReReview: false,
    };
    expect(signOffTarget(requested, latest)).toBe(latest);
  });

  it("keeps the reviewed unit when its successor's code or dependencies changed", () => {
    expect(
      signOffTarget(requested, {
        id: "new",
        semanticHash: "changed",
        requiresReReview: false,
      }),
    ).toBe(requested);
    expect(
      signOffTarget(requested, {
        id: "new",
        semanticHash: "reviewed",
        requiresReReview: true,
      }),
    ).toBe(requested);
  });

  it("signs the newest unit itself even when its revision changed it", () => {
    const latest = {
      id: "old",
      semanticHash: "reviewed",
      requiresReReview: true,
    };
    expect(signOffTarget(requested, latest)).toBe(latest);
  });
});
