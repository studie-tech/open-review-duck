import { sql } from "drizzle-orm";
import type { db as database } from "~/server/db";
import { PublicationBusy } from "./snapshot-deletion";

type Database = typeof database;
type Transaction = Parameters<Parameters<Database["transaction"]>[0]>[0];

/** Raised when a sweep's deadline stops its work. */
export class SweepDeadlineReached extends Error {}

/**
 * How much longer than its statements a sweep transaction may live.
 *
 * Each statement is cancelled at the deadline, which only rolls the step back.
 * The transaction limit ends the whole session, so it only catches a step
 * whose statements together outlive the deadline.
 */
const TRANSACTION_GRACE_MILLISECONDS = 1_000;

/**
 * The longest a planning, retiring or other unbatched statement may run.
 *
 * The database pool abandons a query after 20 seconds on the client side,
 * which leaves the statement running and fails with a client error the sweep
 * cannot tell from any other. Cancelling it on the server first rolls the
 * step back with a timeout the sweep recognizes.
 */
export const STATEMENT_MILLISECONDS = 15_000;

/**
 * Makes a runner of bounded units of work: each runs in a transaction that
 * cannot outlive the deadline, optionally under a publication lock.
 *
 * A statement that reaches its own limit before the deadline fails with its
 * timeout, for the caller to handle; reaching the deadline raises
 * {@link SweepDeadlineReached}, which ends the sweep. With `skipIfLocked`,
 * the lock is taken only if it is free, before any statement limit applies,
 * and {@link PublicationBusy} is raised if it is not; without it, waiting for
 * the lock counts against the statement limit.
 */
export function boundedTransactions(db: Database, deadline: number) {
  return async <T>(
    work: (tx: Transaction) => Promise<T>,
    options: {
      lockKey?: string;
      skipIfLocked?: boolean;
      repeatableRead?: boolean;
      statementMilliseconds?: number;
    } = {},
  ) => {
    const remainingMilliseconds = deadline - Date.now();
    if (remainingMilliseconds <= 0) throw new SweepDeadlineReached();
    const statementMilliseconds = Math.min(
      remainingMilliseconds,
      options.statementMilliseconds ?? STATEMENT_MILLISECONDS,
    );
    try {
      return await db.transaction(
        async (tx) => {
          if (options.lockKey && options.skipIfLocked) {
            const [lock] = await tx
              .execute<{ taken: boolean }>(
                sql`select pg_try_advisory_xact_lock(hashtext(${options.lockKey})) as taken`,
              )
              .then(({ rows }) => rows);
            if (!lock?.taken) throw new PublicationBusy();
          }
          await tx.execute(
            sql`select set_config('statement_timeout', ${`${statementMilliseconds}ms`}, true), set_config('transaction_timeout', ${`${remainingMilliseconds + TRANSACTION_GRACE_MILLISECONDS}ms`}, true)`,
          );
          if (options.lockKey && !options.skipIfLocked) {
            await tx.execute(
              sql`select pg_advisory_xact_lock(hashtext(${options.lockKey}))`,
            );
          }
          return work(tx);
        },
        options.repeatableRead
          ? { isolationLevel: "repeatable read" }
          : undefined,
      );
    } catch (cause) {
      // A session ended at the transaction limit fails with a lost
      // connection rather than a timeout code, so the clock decides.
      if (Date.now() >= deadline) throw new SweepDeadlineReached();
      throw cause;
    }
  };
}
