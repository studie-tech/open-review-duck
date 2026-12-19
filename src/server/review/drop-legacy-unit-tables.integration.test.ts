import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import type { PoolClient } from "pg";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { db } from "~/server/db";

/** The tables migration 0031 reads or changes that it keeps. */
const KEPT_TABLES = [
  "open_review_duck_review_snapshot",
  "open_review_duck_snapshot_file",
  "open_review_duck_source_blob",
  "open_review_duck_review_concept_layout",
  "open_review_duck_review_concept",
  "open_review_duck_review_wait",
  "open_review_duck_sign_off",
  "open_review_duck_review_comment",
  "open_review_duck_ai_job",
  "open_review_duck_ai_review_finding",
  "open_review_duck_review_snapshot_dependency_graph",
  "open_review_duck_review_unit_version",
] as const;

/** The unitId foreign keys 0031 drops, by table, as Postgres named them. */
const UNIT_FOREIGN_KEYS = {
  open_review_duck_ai_job:
    "open_review_duck_ai_job_unitId_open_review_duck_review_unit_id_",
  open_review_duck_ai_review_finding:
    "open_review_duck_ai_review_finding_unitId_open_review_duck_revi",
  open_review_duck_review_comment:
    "open_review_duck_review_comment_unitId_open_review_duck_review_",
  open_review_duck_review_wait:
    "open_review_duck_review_wait_unitId_open_review_duck_review_uni",
  open_review_duck_sign_off:
    "open_review_duck_sign_off_unitId_open_review_duck_review_unit_i",
} as const;

/** Reads the statements of the migration that drops the unit tables. */
async function migrationStatements() {
  const migration = await readFile(
    new URL(
      "../../../drizzle/0031_drop_legacy_unit_tables.sql",
      import.meta.url,
    ),
    "utf8",
  );
  return migration.split("--> statement-breakpoint");
}

/**
 * Gives the session empty temporary tables of the names the migration uses,
 * shaped as migration 0030 leaves them, and makes them the only tables it
 * sees, so the migration drops and changes this test's tables alone.
 */
async function isolate(
  client: PoolClient,
  options: { uniqueIndexes: { signOff: boolean; wait: boolean } },
) {
  for (const table of KEPT_TABLES) {
    await client.query(
      `create temporary table ${table} (like public.${table} including defaults)`,
    );
  }
  await client.query(`
    create temporary table open_review_duck_review_unit (
      id uuid primary key default gen_random_uuid(),
      "snapshotId" uuid not null,
      "stableKey" text not null,
      path text not null
    )`);
  await client.query(`
    create temporary table open_review_duck_review_unit_dependency (
      "unitId" uuid not null,
      "dependencyId" uuid not null
    )`);
  await client.query(`
    create temporary table open_review_duck_review_concept_member (
      "conceptId" uuid not null,
      "unitId" uuid not null
    )`);
  for (const [table, constraint] of Object.entries(UNIT_FOREIGN_KEYS)) {
    await client.query(`alter table ${table} add column "unitId" uuid`);
    await client.query(
      `alter table ${table} add constraint "${constraint}"
        foreign key ("unitId") references open_review_duck_review_unit (id)`,
    );
  }
  // Migration 0032 drops the column this migration settles.
  await client.query(
    `alter table open_review_duck_review_snapshot
      add column if not exists "unitStorage" smallint not null default 1`,
  );
  await client.query(
    `create unique index "review_concept_layout_scope_idx"
      on open_review_duck_review_concept_layout (id, "snapshotId")`,
  );
  // Migration 0029 adds its review-key checks without validating them.
  await client.query(
    `alter table open_review_duck_sign_off
      add constraint "sign_off_review_key_check"
      check ("pullRequestId" is not null and "stableKey" is not null) not valid`,
  );
  await client.query(
    `alter table open_review_duck_review_wait
      add constraint "review_wait_review_key_check"
      check ("pullRequestId" is not null and "stableKey" is not null
        and "contentHash" is not null) not valid`,
  );
  if (options.uniqueIndexes.signOff) {
    await client.query(
      `create unique index "sign_off_review_key_unique_idx"
        on open_review_duck_sign_off
        ("pullRequestId", "userId", "stableKey", "semanticHash")
        where "invalidatedAt" is null`,
    );
  }
  if (options.uniqueIndexes.wait) {
    await client.query(
      `create unique index "review_wait_review_key_unique_idx"
        on open_review_duck_review_wait
        ("pullRequestId", "userId", "stableKey", "contentHash")`,
    );
  }
  await client.query("set search_path = pg_temp");
}

/** Runs the migration as the migrator does: every statement in one transaction. */
async function migrate(client: PoolClient) {
  await client.query("begin");
  try {
    for (const statement of await migrationStatements()) {
      await client.query(statement);
    }
    await client.query("commit");
  } catch (error) {
    await client.query("rollback");
    throw error;
  }
}

describe("migration 0031_drop_legacy_unit_tables", () => {
  const pullRequestId = randomUUID();
  const workspaceId = randomUUID();
  const userId = `drop-legacy-units-${randomUUID()}`;
  let client: PoolClient;

  /** Runs one query on the isolated session and returns its rows. */
  async function rows<Row extends Record<string, unknown>>(
    text: string,
    values: unknown[] = [],
  ) {
    return (await client.query<Row>(text, values)).rows;
  }

  /** Runs one query on the isolated session and returns its only row. */
  async function row<Row extends Record<string, unknown>>(
    text: string,
    values: unknown[] = [],
  ) {
    const [found] = await rows<Row>(text, values);
    if (!found) throw new Error("expected a row");
    return found;
  }

  /** Writes a snapshot of the pull request and returns its id. */
  async function snapshot(version: number, unitStorage = 2) {
    const { id } = await row<{ id: string }>(
      `insert into open_review_duck_review_snapshot
        ("pullRequestId", "headSha", "baseSha", version, "unitStorage")
      values ($1, $2, $2, $3, $4)
      returning id`,
      [
        pullRequestId,
        `${Math.abs(version)}`.padEnd(40, "0"),
        version,
        unitStorage,
      ],
    );
    return id;
  }

  /**
   * Writes one unit of a snapshot as a review_unit row and as the version
   * its file lists, and returns both ids.
   */
  async function unit(snapshotId: string, stableKey: string) {
    const path = `src/${stableKey}.ts`;
    const { id: rowId } = await row<{ id: string }>(
      `insert into open_review_duck_review_unit ("snapshotId", "stableKey", path)
      values ($1, $2, $3)
      returning id`,
      [snapshotId, stableKey, path],
    );
    const { id: versionId } = await row<{ id: string }>(
      `insert into open_review_duck_review_unit_version
        ("pullRequestId", "payloadDigest", "analysisVersion", "stableKey", path,
          language, kind, name, "startLine", "endLine", "startByte", "endByte",
          "contentHash", "semanticHash", "changeType", complexity,
          "changedLineCount")
      values ($1, $2, 1, $3, $4, 'typescript', 'function', $3, 1, 3, 0, 40,
        'c', 's', 'modified', 1, 1)
      returning id`,
      [pullRequestId, Buffer.from(randomUUID()), stableKey, path],
    );
    await client.query(
      `insert into open_review_duck_snapshot_file
        ("snapshotId", path, language, "changeType", "unitIds",
          "unitReviewOrders", "unitDepths", "unitFlags")
      values ($1, $2, 'typescript', 'modified', array[$3::uuid], array[0],
        array[0], array[0])`,
      [snapshotId, path, versionId],
    );
    return { rowId, versionId };
  }

  /** Writes an AI job of one kind with a result and returns its id. */
  async function aiJob(
    kind: string,
    snapshotId: string,
    result: unknown,
    unitRefs: { unitId?: string; unitVersionId?: string } = {},
  ) {
    const { id } = await row<{ id: string }>(
      `insert into open_review_duck_ai_job
        ("workspaceId", "pullRequestId", "snapshotId", "userId", kind, result,
          "unitId", "unitVersionId")
      values ($1, $2, $3, $4, $5, $6, $7, $8)
      returning id`,
      [
        workspaceId,
        pullRequestId,
        snapshotId,
        userId,
        kind,
        JSON.stringify(result),
        unitRefs.unitId ?? null,
        unitRefs.unitVersionId ?? null,
      ],
    );
    return id;
  }

  /** Reports whether the session still sees the review_unit table. */
  async function unitTableExists() {
    const { exists } = await row<{ exists: boolean }>(
      `select to_regclass('open_review_duck_review_unit') is not null as exists`,
    );
    return exists;
  }

  /** Opens the session and gives it tables as migration 0030 leaves them. */
  async function setUp(uniqueIndexes = { signOff: true, wait: true }) {
    client = await db.$client.connect();
    await isolate(client, { uniqueIndexes });
  }

  afterEach(() => {
    // Ending the session drops its temporary tables.
    client.release(true);
  });

  describe("on data every check accepts", () => {
    beforeEach(() => setUp());

    it("drops the unit tables and columns, and settles unitStorage", async () => {
      const published = await snapshot(1);
      const retired = await snapshot(-2, 1);
      await unit(published, "a");

      await migrate(client);

      expect(await unitTableExists()).toBe(false);
      const unitColumns = await rows(
        `select attrelid::regclass::text as "table"
        from pg_attribute
        where attname = 'unitId'
          and not attisdropped
          and attrelid::regclass::text like 'open_review_duck_%'`,
      );
      expect(unitColumns).toEqual([]);
      expect(
        await rows(
          `select to_regclass('review_concept_layout_scope_idx') as index`,
        ),
      ).toEqual([{ index: null }]);
      expect(
        await rows(
          `select id, "unitStorage" from open_review_duck_review_snapshot
          order by version`,
        ),
      ).toEqual([
        { id: retired, unitStorage: 3 },
        { id: published, unitStorage: 3 },
      ]);
      expect(
        await row(
          `select pg_get_expr(d.adbin, d.adrelid) as "default"
          from pg_attrdef d
          join pg_attribute a on a.attrelid = d.adrelid and a.attnum = d.adnum
          where d.adrelid = 'open_review_duck_review_snapshot'::regclass
            and a.attname = 'unitStorage'`,
        ),
      ).toEqual({ default: "3" });
    });

    it("validates the review-key checks migration 0029 added", async () => {
      await client.query(
        `insert into open_review_duck_sign_off
          ("userId", "pullRequestId", "stableKey", "semanticHash")
        values ($1, $2, 'k', 's')`,
        [userId, pullRequestId],
      );

      await migrate(client);

      expect(
        await rows(
          `select conname, convalidated from pg_constraint
          where connamespace = pg_my_temp_schema()
            and conname in ('sign_off_review_key_check', 'review_wait_review_key_check')
          order by conname`,
        ),
      ).toEqual([
        { conname: "review_wait_review_key_check", convalidated: true },
        { conname: "sign_off_review_key_check", convalidated: true },
      ]);
    });

    it("replaces unit row ids in stored AI groupings with the versions their snapshots list", async () => {
      const older = await snapshot(1);
      const newest = await snapshot(2);
      const olderA = await unit(older, "a");
      const newestB = await unit(newest, "b");
      // A row of the newest snapshot whose file lists no version of it.
      const { id: unlisted } = await row<{ id: string }>(
        `insert into open_review_duck_review_unit ("snapshotId", "stableKey", path)
        values ($1, 'c', 'src/c.ts')
        returning id`,
        [newest],
      );
      const unknown = randomUUID();
      /** A stored AI grouping whose concepts name these members. */
      const grouping = (members: string[][]) => ({
        summary: "Prepared semantic review concepts.",
        annotations: [],
        findings: [],
        concepts: members.map((memberUnitIds, index) => ({
          title: `Concept ${index}`,
          rationale: "Grouped by the assistant.",
          memberUnitIds,
        })),
      });
      const clustered = await aiJob(
        "semantic_cluster",
        newest,
        grouping([
          [olderA.rowId, newestB.versionId, unknown],
          [newestB.rowId, unlisted, "not-an-id"],
        ]),
      );
      const versionsOnly = await aiJob(
        "semantic_cluster",
        newest,
        grouping([[newestB.versionId]]),
      );
      // Only semantic clustering writes groupings; other kinds are left alone.
      const review = await aiJob("review", newest, grouping([[olderA.rowId]]));

      await migrate(client);

      const members = await rows<{ id: string; members: unknown }>(
        `select id, jsonb_path_query_array(result, '$.concepts[*].memberUnitIds') as members
        from open_review_duck_ai_job`,
      );
      expect(new Map(members.map(({ id, members }) => [id, members]))).toEqual(
        new Map<string, unknown>([
          [
            clustered,
            [
              [olderA.versionId, newestB.versionId, unknown],
              [newestB.versionId, unlisted, "not-an-id"],
            ],
          ],
          [versionsOnly, [[newestB.versionId]]],
          [review, [[olderA.rowId]]],
        ]),
      );
      const { summary } = await row<{ summary: string }>(
        `select result ->> 'summary' as summary from open_review_duck_ai_job
        where id = $1`,
        [clustered],
      );
      expect(summary).toBe("Prepared semantic review concepts.");
    });

    it("runs past a retired snapshot that was never copied to unit versions", async () => {
      await snapshot(-1, 1);

      await migrate(client);

      expect(await unitTableExists()).toBe(false);
    });
  });

  describe("stops with nothing changed", () => {
    it.each([
      {
        name: "a published snapshot that was never copied to unit versions",
        error: /never copied to unit versions.*release after v0\.5\.0/,
        seed: async () => {
          await snapshot(1, 1);
        },
      },
      {
        name: "a concept of a published snapshot without version members",
        error: /memberUnitIds" is null/,
        seed: async () => {
          const { id: layoutId } = await row<{ id: string }>(
            `insert into open_review_duck_review_concept_layout
              ("snapshotId", source)
            values ($1, 'deterministic')
            returning id`,
            [await snapshot(1)],
          );
          await client.query(
            `insert into open_review_duck_review_concept
              ("layoutId", "stableKey", title, "reviewOrder",
                "changedLineCount", "fileCount")
            values ($1, 'concept', 'Concept', 0, 1, 1)`,
            [layoutId],
          );
        },
      },
      {
        name: "an AI job that names a unit row but no version",
        error: /name a review_unit row but no unit version/,
        seed: async () => {
          const snapshotId = await snapshot(1);
          const { rowId } = await unit(snapshotId, "a");
          await aiJob("explain", snapshotId, null, { unitId: rowId });
        },
      },
      {
        name: "an AI finding that names a unit row but no version",
        error: /name a review_unit row but no unit version/,
        seed: async () => {
          const snapshotId = await snapshot(1);
          const { rowId } = await unit(snapshotId, "a");
          const jobId = await aiJob("review", snapshotId, null);
          await client.query(
            `insert into open_review_duck_ai_review_finding
              (id, "itemId", "jobId", "workspaceId", severity, category,
                "encryptedContent", "unitId")
            values ('finding', $1, $2, $3, 'low', 'other', 'sealed', $4)`,
            [randomUUID(), jobId, workspaceId, rowId],
          );
        },
      },
      {
        name: "a review comment that names a unit row but no version",
        error: /name a review_unit row but no unit version/,
        seed: async () => {
          const { rowId } = await unit(await snapshot(1), "a");
          await client.query(
            `insert into open_review_duck_review_comment
              ("userId", source, body, line, "unitId")
            values ($1, 'user', 'A comment', 1, $2)`,
            [userId, rowId],
          );
        },
      },
      {
        name: "a published snapshot whose dependencies never reached its graph",
        error: /without a dependency graph/,
        seed: async () => {
          const snapshotId = await snapshot(1);
          const a = await unit(snapshotId, "a");
          const b = await unit(snapshotId, "b");
          await client.query(
            `insert into open_review_duck_review_unit_dependency
              ("unitId", "dependencyId")
            values ($1, $2)`,
            [a.rowId, b.rowId],
          );
        },
      },
      {
        name: "a sign-off without a review key",
        error: /Sign-offs without a review key remain/,
        seed: async () => {
          await client.query(
            `alter table open_review_duck_sign_off
              drop constraint "sign_off_review_key_check"`,
          );
          await client.query(
            `insert into open_review_duck_sign_off ("userId", "semanticHash")
            values ($1, 's')`,
            [userId],
          );
          await client.query(
            `alter table open_review_duck_sign_off
              add constraint "sign_off_review_key_check"
              check ("pullRequestId" is not null and "stableKey" is not null)
              not valid`,
          );
        },
      },
      {
        name: "a wait without a review key",
        error: /Waits without a review key remain/,
        seed: async () => {
          await client.query(
            `alter table open_review_duck_review_wait
              drop constraint "review_wait_review_key_check"`,
          );
          await client.query(
            `insert into open_review_duck_review_wait
              ("userId", "pullRequestId", "stableKey")
            values ($1, $2, 'k')`,
            [userId, pullRequestId],
          );
          await client.query(
            `alter table open_review_duck_review_wait
              add constraint "review_wait_review_key_check"
              check ("pullRequestId" is not null and "stableKey" is not null
                and "contentHash" is not null) not valid`,
          );
        },
      },
    ])("on $name", async ({ error, seed }) => {
      await setUp();
      await seed();

      await expect(migrate(client)).rejects.toThrow(error);
      expect(await unitTableExists()).toBe(true);
    });

    it.each([
      {
        missing: "sign_off_review_key_unique_idx",
        uniqueIndexes: { signOff: false, wait: true },
      },
      {
        missing: "review_wait_review_key_unique_idx",
        uniqueIndexes: { signOff: true, wait: false },
      },
    ])("while $missing is missing", async ({ missing, uniqueIndexes }) => {
      await setUp(uniqueIndexes);
      await snapshot(1);

      await expect(migrate(client)).rejects.toThrow(
        new RegExp(`${missing} is missing or invalid`),
      );
      expect(await unitTableExists()).toBe(true);
    });
  });
});
