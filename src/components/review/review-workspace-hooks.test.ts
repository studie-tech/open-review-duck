// @vitest-environment jsdom

import { cleanup, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { useFileCardMembers } from "./review-workspace-hooks";

/** Creates a minimal review unit for card membership tests. */
function unit(id: string, status = "pending") {
  return { id, status };
}

/** Indexes units the way the workspace does. */
function byId(units: ReturnType<typeof unit>[]) {
  return new Map(units.map((item) => [item.id, item]));
}

afterEach(cleanup);

describe("useFileCardMembers", () => {
  it("replaces only the members of a card whose units changed", () => {
    const [first, second, third] = [unit("1"), unit("2"), unit("3")];
    const cards = [
      { path: "a.ts", members: [first, second] },
      { path: "b.ts", members: [third] },
    ];
    const { result, rerender } = renderHook(
      ({ units }) => useFileCardMembers(cards, units),
      { initialProps: { units: byId([first, second, third]) } },
    );
    const before = result.current;
    expect(before.get("a.ts")).toEqual([first, second]);

    const signed = unit("3", "signed_off");
    rerender({ units: byId([first, second, signed]) });
    expect(result.current.get("a.ts")).toBe(before.get("a.ts"));
    expect(result.current.get("b.ts")).toEqual([signed]);
  });

  it("keeps a member the current units no longer list", () => {
    const removed = unit("gone");
    const cards = [{ path: "a.ts", members: [removed] }];
    const { result } = renderHook(() => useFileCardMembers(cards, new Map()));
    expect(result.current.get("a.ts")).toEqual([removed]);
  });
});
