import { describe, expect, it, vi } from "vitest";
import { markReviewStatsStale, reviewStatsTransaction } from "./experience";

/** Builds a database whose transactions run inline and whose reviewer is current. */
function fakeDatabase() {
  const tx = {
    execute: vi.fn(async () => ({ rows: [] })),
    select: vi.fn(() => ({
      from: () => ({ where: async () => [{ current: true }] }),
    })),
  };
  const transaction = vi.fn(async (work: (scope: typeof tx) => unknown) =>
    work(tx),
  );
  return { db: { transaction } as never, tx, transaction };
}

describe("reviewStatsTransaction", () => {
  it("refreshes statistics after a transaction that marked them stale", async () => {
    const { db, tx, transaction } = fakeDatabase();

    await expect(
      reviewStatsTransaction(db, "reviewer", async (scope) => {
        markReviewStatsStale(scope);
        return "signed";
      }),
    ).resolves.toBe("signed");

    expect(transaction).toHaveBeenCalledTimes(2);
    expect(tx.execute).toHaveBeenCalledOnce();
  });

  it("leaves statistics alone when nothing marked them stale", async () => {
    const { db, transaction } = fakeDatabase();

    await reviewStatsTransaction(db, "reviewer", async () => "unchanged");

    expect(transaction).toHaveBeenCalledOnce();
  });

  it("does not refresh after a transaction that failed", async () => {
    const { db, transaction } = fakeDatabase();

    await expect(
      reviewStatsTransaction(db, "reviewer", async (scope) => {
        markReviewStatsStale(scope);
        throw new Error("conflict");
      }),
    ).rejects.toThrow("conflict");

    expect(transaction).toHaveBeenCalledOnce();
  });

  it("keeps a committed sign-off when the statistics refresh fails", async () => {
    const { db, tx, transaction } = fakeDatabase();
    transaction.mockImplementationOnce(async (work) => work(tx));
    transaction.mockRejectedValueOnce(new Error("refresh failed"));
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});

    await expect(
      reviewStatsTransaction(db, "reviewer", async (scope) => {
        markReviewStatsStale(scope);
        return "signed";
      }),
    ).resolves.toBe("signed");

    expect(transaction).toHaveBeenCalledTimes(2);
    expect(logged).toHaveBeenCalledWith(
      "Review statistics could not be refreshed",
      expect.objectContaining({ userId: "reviewer" }),
    );
    logged.mockRestore();
  });

  it("refuses to mark a transaction it does not manage", () => {
    expect(() => markReviewStatsStale({} as never)).toThrow(
      "reviewStatsTransaction",
    );
  });
});
