import { describe, expect, it } from "vitest";
import {
  type FindingRecord,
  type FinishedReview,
  findingsToFollow,
} from "./review-lineage";

/** Describes a finished review: an automatic one, or somebody's own. */
function review(id: string, userId: string, automatic = false): FinishedReview {
  return { id, userId, automatic };
}

/** Describes one review's record of a defect. */
function record(
  id: string,
  reviewId: string,
  overrides: Partial<FindingRecord> = {},
): FindingRecord {
  return {
    id,
    reviewId,
    commentId: null,
    dismissal: null,
    earlierFindingId: null,
    followUpJobId: null,
    ...overrides,
  };
}

const automatic = { automatic: true, userId: "ada" };
const personal = { automatic: false, userId: "ada" };

/** Lists the ids a review follows up in a workspace of several people. */
function followed(
  job: typeof automatic,
  reviews: FinishedReview[],
  records: FindingRecord[],
  alone = false,
) {
  return findingsToFollow(job, reviews, records, alone).map(({ id }) => id);
}

describe("findingsToFollow", () => {
  it("keeps personal findings out of a shared review until they are published", () => {
    const reviews = [review("own", "ada"), review("other", "ben")];
    const records = [
      record("draft", "own"),
      record("posted", "own", { commentId: "c1" }),
      record("other-draft", "other"),
      record("other-posted", "other", { commentId: "c2" }),
    ];
    expect(followed(automatic, reviews, records)).toEqual([
      "posted",
      "other-posted",
    ]);
    // Somebody who has left keeps their drafts to themselves.
    expect(followed(automatic, reviews, records, true)).toEqual([
      "draft",
      "posted",
      "other-posted",
    ]);
    expect(followed(personal, reviews, records)).toEqual(["draft", "posted"]);
  });

  it("follows a finding through several personal reviews", () => {
    const reviews = [review("p1", "ben"), review("p2", "ben")];
    const records = [
      record("first", "p1", { commentId: "c1", followUpJobId: "p2" }),
      record("second", "p2", { commentId: "c1", earlierFindingId: "first" }),
    ];
    expect(followed(automatic, reviews, records)).toEqual(["second"]);
  });

  it("returns to a personal draft after an automatic review", () => {
    const reviews = [review("own", "ada"), review("shared", "ben", true)];
    const records = [record("draft", "own"), record("team", "shared")];
    expect(findingsToFollow(personal, reviews, records, false)).toEqual([
      expect.objectContaining({ id: "team", shared: true }),
      expect.objectContaining({ id: "draft", shared: false }),
    ]);
  });

  it("does not return to a finding a later review settled", () => {
    const reviews = [
      review("a1", "ada", true),
      review("p1", "ben"),
      review("a2", "ada", true),
    ];
    const records = [
      record("team", "a1", { followUpJobId: "a2" }),
      record("copy", "p1", { earlierFindingId: "team" }),
    ];
    // Its copy says nothing of its own, whoever asks.
    expect(followed(automatic, reviews, records)).toEqual([]);
  });

  it("counts what happened to the copies of a shared finding", () => {
    const reviews = [
      review("a1", "ada", true),
      review("p1", "ben"),
      review("p2", "ada"),
    ];
    const team = record("team", "a1");
    const posted = record("posted", "p1", {
      earlierFindingId: "team",
      commentId: "c1",
      dismissal: "incorrect",
    });
    const untouched = record("untouched", "p2", { earlierFindingId: "team" });
    const records = [team, posted, untouched];
    expect(findingsToFollow(automatic, reviews, records, false)).toEqual([
      {
        id: "team",
        reviewId: "a1",
        commentId: "c1",
        dismissal: "incorrect",
        dismissedId: "posted",
        shared: true,
      },
    ]);
    // What a teammate dismissed for themselves does not hide it here.
    expect(findingsToFollow(personal, reviews, records, false)).toEqual([
      {
        id: "team",
        reviewId: "a1",
        commentId: "c1",
        dismissal: null,
        dismissedId: "team",
        shared: true,
      },
    ]);
  });

  it("forgets a dismissal its author took back in a later copy", () => {
    const reviews = [
      review("a1", "ada", true),
      review("p1", "ben"),
      review("p2", "ben"),
    ];
    const records = [
      record("team", "a1"),
      record("dismissed", "p1", {
        earlierFindingId: "team",
        dismissal: "incorrect",
      }),
      record("restored", "p2", { earlierFindingId: "team" }),
    ];
    expect(findingsToFollow(automatic, reviews, records, false)).toEqual([
      expect.objectContaining({ id: "team", dismissal: null }),
    ]);
  });
});
