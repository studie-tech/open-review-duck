import { describe, expect, it } from "vitest";
import {
  repositoryCheckOutcome,
  startRepositoryCheck,
} from "./repository-check";

const checkedAt = new Date("2026-08-21T12:00:00Z");
const later = new Date("2026-08-21T12:01:00Z");
const start = startRepositoryCheck({
  lastCheckedAt: checkedAt,
  snapshot: { version: 3 },
});

describe("repositoryCheckOutcome", () => {
  it("waits while the check is still running", () => {
    expect(
      repositoryCheckOutcome(start, {
        activeSync: { progress: 40 },
        lastCheckedAt: later,
        lastError: null,
        snapshot: { version: 3 },
      }),
    ).toBeUndefined();
  });

  it("waits until the check stamps a new check time", () => {
    expect(
      repositoryCheckOutcome(start, {
        activeSync: null,
        lastCheckedAt: checkedAt.toISOString(),
        lastError: null,
        snapshot: { version: 3 },
      }),
    ).toBeUndefined();
  });

  it("reports an unchanged head as already up to date", () => {
    expect(
      repositoryCheckOutcome(start, {
        activeSync: null,
        lastCheckedAt: later,
        lastError: null,
        snapshot: { version: 3 },
      }),
    ).toEqual({ kind: "unchanged" });
  });

  it("reports the new snapshot when the head moved", () => {
    expect(
      repositoryCheckOutcome(start, {
        activeSync: null,
        lastCheckedAt: later,
        lastError: null,
        snapshot: { version: 4 },
      }),
    ).toEqual({ kind: "updated", version: 4 });
  });

  it("reports a failed check", () => {
    expect(
      repositoryCheckOutcome(start, {
        activeSync: null,
        lastCheckedAt: later,
        lastError: "Token expired",
        snapshot: { version: 3 },
      }),
    ).toEqual({ kind: "failed", message: "Token expired" });
  });

  it("treats a first check that produced a snapshot as an update", () => {
    expect(
      repositoryCheckOutcome(
        startRepositoryCheck({ lastCheckedAt: null, snapshot: null }),
        {
          activeSync: null,
          lastCheckedAt: later,
          lastError: null,
          snapshot: { version: 1 },
        },
      ),
    ).toEqual({ kind: "updated", version: 1 });
  });
});
