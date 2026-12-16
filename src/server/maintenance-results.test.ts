import { describe, expect, it } from "vitest";
import {
  selectMaintenanceTasks,
  settleMaintenanceTasks,
} from "./maintenance-results";

describe("maintenance task settlement", () => {
  it("preserves successful results when another task fails", async () => {
    const result = await settleMaintenanceTasks({
      successful: async () => 3,
      failed: async () => {
        throw new Error("offline");
      },
    });

    expect(result).toEqual({
      failed: true,
      results: { successful: 3, failed: { error: "offline" } },
    });
  });

  it("runs only the tasks a request names", async () => {
    const tasks = {
      first: async () => 1,
      second: async () => 2,
      third: async () => 3,
    };
    expect(selectMaintenanceTasks(tasks, null)).toBe(tasks);
    expect(
      Object.keys(selectMaintenanceTasks(tasks, " third, first ")),
    ).toEqual(["third", "first"]);
    expect(selectMaintenanceTasks(tasks, "")).toBe(tasks);
    expect(() => selectMaintenanceTasks(tasks, "first,fourth")).toThrow(
      "Unknown maintenance tasks: fourth",
    );
    expect(() => selectMaintenanceTasks(tasks, " , ")).toThrow(
      "The task list names no tasks",
    );
  });
});
