import { and, gt, like, or, sql } from "drizzle-orm";
import { rateLimits } from "@/drizzle/schema";
import type {
  AdaptiveBatchSizes,
  SavedBatchSize,
} from "~/server/db/adaptive-batches";
import type { db as database } from "~/server/db";

type Database = typeof database;
type Transaction = Parameters<Parameters<Database["transaction"]>[0]>[0];

/** How long a learned batch size is kept for the next process. */
const BATCH_SIZE_DAYS = 2;

/**
 * The keys under which sizes learned by one kind of work are kept, in the
 * expiring-key table the rate limiter uses: `<prefix>batch:<kind>` for a
 * learned size and `<prefix>ceiling:<kind>` for a size that timed out.
 */
function savedKeys(prefix: string) {
  return { size: `${prefix}batch:`, ceiling: `${prefix}ceiling:` };
}

/**
 * Takes over the batch sizes earlier processes kept under `prefix`, so this
 * one does not learn them again by timing out.
 */
export async function restoreBatchSizes<Kind extends string>(
  tx: Transaction,
  sizes: AdaptiveBatchSizes<Kind>,
  prefix: string,
) {
  const keys = savedKeys(prefix);
  const rows = await tx
    .select({
      key: rateLimits.key,
      count: rateLimits.count,
      expiresAt: rateLimits.expiresAt,
    })
    .from(rateLimits)
    .where(
      and(
        or(
          like(rateLimits.key, `${keys.size}%`),
          like(rateLimits.key, `${keys.ceiling}%`),
        ),
        gt(rateLimits.expiresAt, sql`now()`),
      ),
    );
  const saved = new Map<string, SavedBatchSize<string>>();
  for (const { key, count, expiresAt } of rows) {
    const ceiling = key.startsWith(keys.ceiling);
    const kind = key.slice((ceiling ? keys.ceiling : keys.size).length);
    const entry = saved.get(kind) ?? { kind, size: count };
    if (ceiling) {
      entry.ceiling = { size: count, until: expiresAt.getTime() };
    } else {
      entry.size = count;
    }
    saved.set(kind, entry);
  }
  sizes.restore([...saved.values()]);
}

/**
 * Keeps the batch sizes this process learned under `prefix` for the next
 * one. A failure is only logged: the next process learns them again.
 */
export async function saveBatchSizes<Kind extends string>(
  db: Database,
  sizes: AdaptiveBatchSizes<Kind>,
  prefix: string,
) {
  const saved = sizes.saved();
  if (saved.length === 0) return;
  const keys = savedKeys(prefix);
  try {
    await db
      .insert(rateLimits)
      .values(
        saved.flatMap(({ kind, size, ceiling }) => [
          {
            key: `${keys.size}${kind}`,
            count: size,
            expiresAt: sql`now() + ${`${BATCH_SIZE_DAYS} days`}::interval`,
          },
          ...(ceiling
            ? [
                {
                  key: `${keys.ceiling}${kind}`,
                  count: ceiling.size,
                  expiresAt: new Date(ceiling.until),
                },
              ]
            : []),
        ]),
      )
      .onConflictDoUpdate({
        target: rateLimits.key,
        set: {
          count: sql`excluded.count`,
          expiresAt: sql`excluded."expiresAt"`,
        },
      });
  } catch (cause) {
    console.warn(`Could not keep the batch sizes under ${prefix}`, cause);
  }
}
