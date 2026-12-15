import { describe, expect, it } from "vitest";
import {
  formatAllowanceShare,
  formatRunDuration,
  formatSourceBytes,
  formatTokenRange,
  repositoryRunName,
  repositoryRunStatusLabel,
} from "./repository-run-estimate";

describe("repository run estimate labels", () => {
  it("rounds durations to what a person plans around", () => {
    expect(formatRunDuration(20)).toBe("under a minute");
    expect(formatRunDuration(45 * 60)).toBe("≈ 45 min");
    expect(formatRunDuration(3 * 3600)).toBe("≈ 3 h");
    expect(formatRunDuration(2 * 3600 + 10 * 60)).toBe("≈ 2 h 10 min");
  });

  it("shares the unit of a token range when both ends have it", () => {
    expect(formatTokenRange(15_000_000, 60_000_000)).toBe("15–60m");
    expect(formatTokenRange(400_000, 2_000_000)).toBe("400k–2m");
    expect(formatTokenRange(500, 900)).toBe("500–900");
  });

  it("never rounds a real share down to nothing", () => {
    expect(formatAllowanceShare(0.004)).toBe("under 1%");
    expect(formatAllowanceShare(0.256)).toBe("26%");
    expect(formatAllowanceShare(8)).toBe("800%");
  });

  it("formats source sizes", () => {
    expect(formatSourceBytes(200)).toBe("1 KB");
    expect(formatSourceBytes(12_663_614)).toBe("12.7 MB");
  });

  it("names runs and their stopped state", () => {
    expect(repositoryRunName("compliance")).toBe("compliance check");
    expect(repositoryRunName("code")).toBe("code audit");
    expect(repositoryRunStatusLabel("cancelled")).toBe("stopped");
    expect(repositoryRunStatusLabel("waiting_for_provider")).toBe(
      "waiting for provider",
    );
  });
});
