import { sql, TransactionRollbackError } from "drizzle-orm";
import { expect, it } from "vitest";
import journal from "@/drizzle/meta/_journal.json";
import { db } from "~/server/db";
import { databaseReady } from "./database";

it("detects an unapplied migration even when newer migrations exist", async () => {
  expect(await databaseReady(db)).toEqual({ migrations: true, schema: true });
  await expect(
    db.transaction(async (tx) => {
      await tx.execute(
        sql`delete from drizzle.__drizzle_migrations where created_at = ${journal.entries.at(-2)?.when}`,
      );
      expect(await databaseReady(tx)).toEqual({
        migrations: false,
        schema: true,
      });
      tx.rollback();
    }),
  ).rejects.toBeInstanceOf(TransactionRollbackError);
});

it("detects a missing application column with a current migration journal", async () => {
  await expect(
    db.transaction(async (tx) => {
      await tx.execute(
        sql`alter table open_review_duck_local_bootstrap_token rename column "consumedAt" to "removedForTest"`,
      );
      expect(await databaseReady(tx)).toEqual({
        migrations: true,
        schema: false,
      });
      tx.rollback();
    }),
  ).rejects.toBeInstanceOf(TransactionRollbackError);
});
