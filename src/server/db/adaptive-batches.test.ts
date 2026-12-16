import { describe, expect, it } from "vitest";
import { adaptiveBatchSizes } from "./adaptive-batches";

describe("adaptive batch sizes", () => {
  it("carries learned sizes and timed-out ceilings over to another process", () => {
    const limits = {
      rows: { start: 1_000, min: 100, max: 4_000 },
      ids: { start: 50, min: 10, max: 50 },
    };
    const first = adaptiveBatchSizes(limits);
    expect(first.saved()).toEqual([]);
    first.learn("rows", 1_000, "timedOut");
    const saved = first.saved();
    expect(saved).toEqual([
      {
        kind: "rows",
        size: 500,
        ceiling: { size: 1_000, until: expect.any(Number) },
      },
    ]);

    const second = adaptiveBatchSizes(limits);
    second.restore([...saved, { kind: "gone", size: 7 }]);
    expect(second.size("rows")).toBe(500);
    expect(second.size("ids")).toBe(50);
    // The ceiling came along: fast batches do not grow back to it.
    for (let step = 0; step < 4; step++) second.learn("rows", 500, "fastFull");
    expect(second.size("rows")).toBe(500);

    const third = adaptiveBatchSizes(limits);
    third.restore([{ kind: "rows", size: 1_000_000 }]);
    expect(third.size("rows")).toBe(4_000);
  });
});
