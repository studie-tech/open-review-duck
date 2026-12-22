import { getTableColumns, getTableName, is, sql } from "drizzle-orm";
import { PgTable } from "drizzle-orm/pg-core";
import journal from "@/drizzle/meta/_journal.json";
import * as schema from "@/drizzle/schema";
import type { db } from "~/server/db";

const requiredColumns = Object.values(schema).flatMap((table) =>
  is(table, PgTable)
    ? Object.values(getTableColumns(table)).map(
        (column) => `${getTableName(table)}.${column.name}`,
      )
    : [],
);

/**
 * Match Drizzle's migration timestamps, allowing newer entries during rollout.
 * Check the actual columns too, since a schema edit can ship without any SQL.
 * Only metadata crosses the connection, even on a large installation.
 */
export async function databaseReady(database: Pick<typeof db, "execute">) {
  const result = await database.execute<{
    migrations: boolean;
    schema: boolean;
  }>(
    sql`select
      (select count(distinct created_at) from drizzle.__drizzle_migrations
        where created_at = any(${sql.param(journal.entries.map((entry) => entry.when))}::bigint[])
      ) = ${journal.entries.length} as migrations,
      (select array_agg(table_name || '.' || column_name) @> ${sql.param(requiredColumns)}::text[]
        and not bool_or(table_name = 'open_review_duck_provider_connection'
          and column_name = 'encryptedAccessToken')
        from information_schema.columns
        where table_schema = 'public' and starts_with(table_name, 'open_review_duck_')
      ) as schema`,
  );
  const row = result.rows[0];
  return { migrations: row?.migrations === true, schema: row?.schema === true };
}
