import { describe, expect, it } from "vitest";
import { dueDigestDate, isTimeZone } from "./digest-schedule";

const schedule = { hour: 9, timeZone: "Europe/Copenhagen", lastRunOn: null };

describe("the digest schedule", () => {
  it("is due once the reviewer's own clock reaches the hour", () => {
    // Copenhagen is an hour ahead of UTC in winter and two in summer.
    for (const [now, due] of [
      ["2026-03-10T07:59:00Z", null],
      ["2026-03-10T08:02:00Z", "2026-03-10"],
      ["2026-07-14T07:02:00Z", "2026-07-14"],
      ["2026-03-10T21:02:00Z", "2026-03-10"],
    ] as const) {
      expect([now, dueDigestDate(schedule, new Date(now))]).toEqual([now, due]);
    }
  });

  it("uses the reviewer's date, not the server's", () => {
    expect(
      dueDigestDate(
        { hour: 18, timeZone: "America/Los_Angeles", lastRunOn: "2026-03-09" },
        new Date("2026-03-11T02:00:00Z"),
      ),
    ).toBe("2026-03-10");
  });

  it("goes out once a day and rests at the weekend", () => {
    expect(
      dueDigestDate(
        { ...schedule, lastRunOn: "2026-03-10" },
        new Date("2026-03-10T12:00:00Z"),
      ),
    ).toBeNull();
    expect(
      dueDigestDate(schedule, new Date("2026-03-14T12:00:00Z")),
    ).toBeNull();
  });

  it("knows which time zones exist", () => {
    expect([isTimeZone("Asia/Kolkata"), isTimeZone("Mars/Base")]).toEqual([
      true,
      false,
    ]);
  });
});
