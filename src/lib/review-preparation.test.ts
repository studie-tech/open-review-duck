import { describe, expect, it } from "vitest";
import {
  filterReviewPreparations,
  reviewPreparationKey,
} from "./review-preparation";

const preparations = [
  {
    provider: "github" as const,
    pullRequestNumber: 42,
    repositoryOwner: "reviewduck",
    repositoryName: "app",
    title: "Move progress into the inbox",
  },
  {
    provider: "azure_devops" as const,
    pullRequestNumber: 18_622,
    repositoryOwner: "DSAIE",
    repositoryName: "hub-app",
    title: null,
  },
];

describe("review preparation filters", () => {
  it("matches provider, repository, pull request number, and title", () => {
    expect(
      filterReviewPreparations(preparations, {
        provider: "github",
        repositories: ["github:reviewduck/app"],
        search: "#42 progress",
      }),
    ).toEqual([preparations[0]]);
  });

  it("keeps title-less entries searchable by provider and repository", () => {
    expect(
      filterReviewPreparations(preparations, {
        provider: "all",
        repositories: [],
        search: "azure devops dsaie/hub-app 18622",
      }),
    ).toEqual([preparations[1]]);
  });

  it("applies the involvement filter through known participants", () => {
    const [mine, unknown] = preparations;
    if (!mine || !unknown) throw new Error("Missing fixture");
    const participants = new Map([
      [
        reviewPreparationKey(mine),
        { assignedToViewer: true, authoredByViewer: false },
      ],
    ]);
    /** Filters the fixture by one involvement choice. */
    const filter = (involvement: "all" | "assigned" | "created" | "both") =>
      filterReviewPreparations(preparations, {
        involvement,
        participants,
        provider: "all",
        repositories: [],
        search: "",
      });

    expect(filter("all")).toEqual(preparations);
    expect(filter("assigned")).toEqual([mine]);
    expect(filter("created")).toEqual([]);
    expect(filter("both")).toEqual([]);
  });

  it("keys a preparation like the pull request it prepares", () => {
    expect(
      reviewPreparationKey({
        provider: "github",
        repositoryOwner: "reviewduck",
        repositoryName: "app",
        pullRequestNumber: 42,
      }),
    ).toBe("github:reviewduck/app:42");
  });
});
