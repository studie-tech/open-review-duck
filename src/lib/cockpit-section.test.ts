import { describe, expect, it } from "vitest";
import { cockpitHref, parseCockpitSection } from "./cockpit-section";

describe("parseCockpitSection", () => {
  it("accepts every cockpit section", () => {
    for (const section of ["overview", "findings", "rules", "history"]) {
      expect(parseCockpitSection(section)).toBe(section);
    }
  });

  it("falls back to Overview for missing, repeated or unknown values", () => {
    expect(parseCockpitSection(undefined)).toBe("overview");
    expect(parseCockpitSection(null)).toBe("overview");
    expect(parseCockpitSection(["rules", "history"])).toBe("overview");
    expect(parseCockpitSection("settings")).toBe("overview");
  });
});

describe("cockpitHref", () => {
  it("links a monitor's Overview without a section", () => {
    expect(cockpitHref("monitor-1")).toBe("/repo-reviews?monitor=monitor-1");
  });

  it("links a monitor's section", () => {
    expect(cockpitHref("monitor-1", "rules")).toBe(
      "/repo-reviews?monitor=monitor-1&section=rules",
    );
  });
});
