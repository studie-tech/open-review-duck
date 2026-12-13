import { describe, expect, it } from "vitest";
import { countLabel } from "./plural";

describe("countLabel", () => {
  it("uses the singular noun only for exactly one", () => {
    expect(countLabel(1, "pull request")).toBe("1 pull request");
    expect(countLabel(0, "pull request")).toBe("0 pull requests");
    expect(countLabel(3, "pull request")).toBe("3 pull requests");
  });

  it("accepts an irregular plural", () => {
    expect(countLabel(2, "repository", "repositories")).toBe("2 repositories");
  });
});
