import type { PoolConfig } from "pg";
import { normalizeNodePostgresUrl } from "./url";

/**
 * Connections a runtime process needs beside a file scout's tool calls: the
 * status polling, the maintenance cron, and the page queries that must not
 * queue behind a review.
 */
const REVIEW_POOL_HEADROOM = 4;

interface ReviewPoolOptions {
  /** `DATABASE_POOL_MAX`, which raises the floor and never lowers it. */
  configured: number;
  /** `DEEP_REVIEW_TOOL_SLOTS`: tool bodies one file scout runs at once. */
  toolSlots: number;
  /** `DEEP_REVIEW_EXECUTION_SLOTS`: file scouts one review runs at once. */
  executionSlots: number;
  development: boolean;
}

/**
 * Sizes the runtime pool to the statement wave one review can hold.
 *
 * A scout runs `toolSlots` tool bodies at once, each writing on the pooled
 * handle, and a review runs `executionSlots` scouts side by side; when one
 * process drains every lane, all of those waves can meet. Deriving the floor
 * from both keeps the knobs from drifting into a pool too small for the
 * fan-out it exists to cover, so raising either is safe on its own. The pool
 * opens connections only as they are needed, so the floor is a ceiling a busy
 * instance may reach rather than connections every instance holds.
 * `DATABASE_POOL_MAX` can raise it further; the choice stays the deployment's
 * because every concurrent serverless instance carries its own pool against
 * one shared `max_connections`. Development runs the floor alone, so a fan-out
 * can be exercised locally without a production ceiling.
 */
export function reviewPoolSize({
  configured,
  toolSlots,
  executionSlots,
  development,
}: ReviewPoolOptions): number {
  const floor = executionSlots * toolSlots + REVIEW_POOL_HEADROOM;
  return development ? floor : Math.max(configured, floor);
}

interface NodePostgresPoolOptions {
  connectionString: string;
  connectionTimeoutMillis: number;
  idleTimeoutMillis?: number;
  keepAlive?: boolean;
  keepAliveInitialDelayMillis?: number;
  max: number;
  queryTimeoutMillis: number;
}

/**
 * Builds a PgBouncer-compatible node-postgres pool configuration.
 *
 * Server-side session parameters such as `statement_timeout` must not be sent
 * in the startup packet: pooled PlanetScale endpoints reject them. The
 * node-postgres `query_timeout` remains client-side and applies to every query
 * issued through the pool without leaking session state between pooled users.
 */
export function nodePostgresPoolConfig({
  connectionString,
  connectionTimeoutMillis,
  idleTimeoutMillis,
  keepAlive,
  keepAliveInitialDelayMillis,
  max,
  queryTimeoutMillis,
}: NodePostgresPoolOptions): PoolConfig {
  return {
    connectionString: normalizeNodePostgresUrl(connectionString),
    connectionTimeoutMillis,
    idleTimeoutMillis,
    keepAlive,
    keepAliveInitialDelayMillis,
    max,
    query_timeout: queryTimeoutMillis,
  };
}
