import { describe, expect, it } from "vitest";
import { unreviewedPrerequisites } from "./review-prerequisites";

/** Builds a unit with the given dependencies and review status. */
function unit(id: string, dependencies: string[], status = "pending") {
  return { id, dependencies, status };
}

describe("unreviewedPrerequisites", () => {
  const units = [
    unit("constant", []),
    unit("helper", ["constant"], "signed_off"),
    unit("parser", ["helper", "outside"]),
    unit("component", ["parser", "helper"]),
    unit("cycle-a", ["cycle-b"]),
    unit("cycle-b", ["cycle-a"]),
  ];
  const byId = new Map(units.map((entry) => [entry.id, entry]));
  const order = new Map(units.map((entry, index) => [entry.id, index]));

  it("follows signed-off units to the open ones beneath them in path order", () => {
    const component = byId.get("component");
    if (!component) throw new Error("missing fixture");
    expect(
      unreviewedPrerequisites(component, byId, order).map(({ id }) => id),
    ).toEqual(["constant", "parser"]);
  });

  it("is empty for a foundation and ignores units outside the pull request", () => {
    const constant = byId.get("constant");
    if (!constant) throw new Error("missing fixture");
    expect(unreviewedPrerequisites(constant, byId, order)).toEqual([]);
  });

  it("stops at cycles without listing the unit itself", () => {
    const cycle = byId.get("cycle-a");
    if (!cycle) throw new Error("missing fixture");
    expect(
      unreviewedPrerequisites(cycle, byId, order).map(({ id }) => id),
    ).toEqual(["cycle-b"]);
  });
});
