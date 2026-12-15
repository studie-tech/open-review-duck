import { drizzle } from "drizzle-orm/pg-proxy";
import { describe, expect, it } from "vitest";
import {
  recordSignOffChanges,
  reviewStatsTransaction,
  reviewStreaks,
} from "./experience";

const day = 86_400_000;
const today = Date.UTC(2026, 11, 15);

describe("reviewStreaks", () => {
  it("has no streak without review days", () => {
    expect(reviewStreaks([], today)).toEqual({
      currentStreak: 0,
      longestStreak: 0,
    });
  });

  it("counts the run that ends today", () => {
    expect(reviewStreaks([today, today - day, today - 2 * day], today)).toEqual(
      { currentStreak: 3, longestStreak: 3 },
    );
  });

  it("keeps a run that ended yesterday current", () => {
    expect(reviewStreaks([today - day, today - 2 * day], today)).toEqual({
      currentStreak: 2,
      longestStreak: 2,
    });
  });

  it("ends the current streak once a whole day passed without review", () => {
    expect(reviewStreaks([today - 2 * day, today - 3 * day], today)).toEqual({
      currentStreak: 0,
      longestStreak: 2,
    });
  });

  it("keeps the longest run when the latest one is shorter", () => {
    expect(
      reviewStreaks(
        [
          today,
          today - 3 * day,
          today - 4 * day,
          today - 5 * day,
          today - 7 * day,
        ],
        today,
      ),
    ).toEqual({ currentStreak: 1, longestStreak: 3 });
  });
});

/**
 * Builds a database whose transactions run inline on a scripted query log.
 * The scripted review events and days stand in for what PostgreSQL returns.
 */
function scriptedDatabase() {
  const queries: Array<{ sql: string; params: unknown[] }> = [];
  const tx = drizzle(async (sql, params) => {
    queries.push({ sql, params });
    if (sql.startsWith('update "open_review_duck_review_event"')) {
      return { rows: [[5]] };
    }
    if (sql.startsWith('insert into "open_review_duck_review_event"')) {
      return { rows: [[12]] };
    }
    if (sql.includes("with recursive walk")) {
      return { rows: [[today], [today - day]] };
    }
    return { rows: [] };
  });
  let transactions = 0;
  const db = {
    transaction: async (work: (scope: typeof tx) => unknown) => {
      transactions++;
      return work(tx);
    },
  };
  return {
    db: db as never,
    queries,
    transactions: () => transactions,
  };
}

describe("reviewStatsTransaction", () => {
  it("applies recorded sign-off changes inside the same transaction", async () => {
    const { db, queries, transactions } = scriptedDatabase();

    await expect(
      reviewStatsTransaction(db, "reviewer", async (scope) => {
        recordSignOffChanges(scope, {
          added: ["added-sign-off"],
          removed: ["replaced-sign-off"],
        });
        return "signed";
      }),
    ).resolves.toBe("signed");

    expect(transactions()).toBe(1);
    expect(
      queries.map(({ sql }) => sql.trim().split(/\s+/).slice(0, 2).join(" ")),
    ).toEqual([
      "select pg_advisory_xact_lock(hashtext($1))",
      'update "open_review_duck_review_event"',
      "insert into",
      "select (extract(epoch",
      'update "open_review_duck_user"',
    ]);
    expect(queries[0]?.params).toEqual(["review-stats:reviewer"]);
    expect(queries[1]?.params).toContainEqual(["replaced-sign-off"]);
    expect(queries[2]?.params).toContainEqual(["added-sign-off"]);
    const update = queries[4];
    expect(update?.sql).toContain('"experiencePoints" + $');
    expect(update?.params).toEqual(expect.arrayContaining([7, 2, "reviewer"]));
  });

  it("leaves statistics alone when nothing changed a sign-off", async () => {
    const { db, queries } = scriptedDatabase();

    await reviewStatsTransaction(db, "reviewer", async () => "unchanged");

    expect(queries).toEqual([]);
  });

  it("does not touch statistics when the work fails", async () => {
    const { db, queries } = scriptedDatabase();

    await expect(
      reviewStatsTransaction(db, "reviewer", async (scope) => {
        recordSignOffChanges(scope, { added: ["added-sign-off"] });
        throw new Error("conflict");
      }),
    ).rejects.toThrow("conflict");

    expect(queries).toEqual([]);
  });

  it("refuses to record changes for a transaction it does not manage", () => {
    expect(() => recordSignOffChanges({} as never, { added: ["id"] })).toThrow(
      "reviewStatsTransaction",
    );
  });
});
