import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import type { PoolClient } from "pg";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { db } from "~/server/db";

/** The tables migration 0030 reads or writes, as they stand when it runs. */
const MIGRATION_TABLES = [
  "open_review_duck_sign_off",
  "open_review_duck_review_wait",
  "open_review_duck_review_event",
  "open_review_duck_user",
  "open_review_duck_review_snapshot",
  "open_review_duck_review_unit_version",
  "open_review_duck_snapshot_file",
] as const;

/** Reads the statements of the migration that builds the unique indexes. */
async function migrationStatements() {
  const migration = await readFile(
    new URL(
      "../../../drizzle/0030_review_key_unique_indexes.sql",
      import.meta.url,
    ),
    "utf8",
  );
  return migration.split("--> statement-breakpoint");
}

/**
 * Gives the session empty temporary tables of the names the migration uses,
 * shaped as they are when it runs, with review_unit rows and the unitId
 * columns that name them, and makes them the only tables it sees. The
 * migration then works on this test's rows alone, and builds its unique
 * indexes on the temporary tables.
 */
async function isolate(client: PoolClient) {
  for (const table of MIGRATION_TABLES) {
    await client.query(
      `create temporary table ${table} (like public.${table} including defaults)`,
    );
  }
  await client.query(`
    create temporary table open_review_duck_review_unit (
      id uuid primary key default gen_random_uuid(),
      "snapshotId" uuid not null,
      "stableKey" text not null,
      "contentHash" varchar(64) not null
    )`);
  // Migration 0032 drops the column this migration's snapshots still carry.
  await client.query(
    `alter table open_review_duck_review_snapshot
      add column if not exists "unitStorage" smallint not null default 2`,
  );
  for (const table of [
    "open_review_duck_sign_off",
    "open_review_duck_review_wait",
  ]) {
    await client.query(
      `alter table ${table} add column if not exists "unitId" uuid`,
    );
  }
  await client.query("set search_path = pg_temp");
  // Times are read as text, which the session's zone and style decide.
  await client.query("set time zone 'UTC'");
  await client.query("set datestyle = 'ISO, YMD'");
}

/**
 * Runs the migration as the migrator does: every statement in one
 * transaction, which `beforeCommit` can inspect before it commits.
 */
async function migrate(client: PoolClient, beforeCommit?: () => Promise<void>) {
  await client.query("begin");
  try {
    for (const statement of await migrationStatements()) {
      await client.query(statement);
    }
    await beforeCommit?.();
    await client.query("commit");
  } catch (error) {
    await client.query("rollback");
    throw error;
  }
}

describe("migration 0030_review_key_unique_indexes", () => {
  const pullRequestId = randomUUID();
  const userId = `review-state-indexes-${randomUUID()}`;
  const startingExperience = 100;
  let client: PoolClient;

  /** Runs one query on the isolated session and returns its rows. */
  async function rows<Row extends Record<string, unknown>>(
    text: string,
    values: unknown[] = [],
  ) {
    return (await client.query<Row>(text, values)).rows;
  }

  /** Writes a snapshot of the pull request and returns its id. */
  async function snapshot(version: number, unitStorage = 2) {
    const [row] = await rows<{ id: string }>(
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
    if (!row) throw new Error("expected a snapshot");
    return row.id;
  }

  /** Writes a snapshot's review_unit row for one code and returns its id. */
  async function unitRow(
    snapshotId: string,
    stableKey = "k",
    contentHash = "c",
  ) {
    const [row] = await rows<{ id: string }>(
      `insert into open_review_duck_review_unit
        ("snapshotId", "stableKey", "contentHash")
      values ($1, $2, $3)
      returning id`,
      [snapshotId, stableKey, contentHash],
    );
    if (!row) throw new Error("expected a unit row");
    return row.id;
  }

  /** Lists one code as a unit version in a snapshot's file. */
  async function listVersion(
    snapshotId: string,
    stableKey = "k",
    contentHash = "c",
  ) {
    const [version] = await rows<{ id: string }>(
      `insert into open_review_duck_review_unit_version
        ("pullRequestId", "payloadDigest", "analysisVersion", "stableKey", path,
          language, kind, name, "startLine", "endLine", "startByte", "endByte",
          "contentHash", "semanticHash", "changeType", complexity,
          "changedLineCount")
      values ($1, $2, 1, $3, 'src/module.ts', 'typescript', 'function', $3,
        1, 3, 0, 40, $4, 's', 'modified', 1, 1)
      returning id`,
      [pullRequestId, Buffer.from(randomUUID()), stableKey, contentHash],
    );
    await client.query(
      `insert into open_review_duck_snapshot_file
        ("snapshotId", path, language, "changeType", "unitIds")
      values ($1, 'src/module.ts', 'typescript', 'modified', array[$2::uuid])`,
      [snapshotId, version?.id],
    );
  }

  /** Writes an active sign-off of code k on a unit row and returns its id. */
  async function signOff(
    unitId: string,
    signedOffAt: string,
    durationSeconds = 120,
  ) {
    const [row] = await rows<{ id: string }>(
      `insert into open_review_duck_sign_off
        ("userId", "unitId", "pullRequestId", "stableKey", "semanticHash",
          "signedOffAt", "durationSeconds")
      values ($1, $2, $3, 'k', 's', $4, $5)
      returning id`,
      [userId, unitId, pullRequestId, signedOffAt, durationSeconds],
    );
    if (!row) throw new Error("expected a sign-off");
    return row.id;
  }

  /** Records the review event a sign-off earned and returns its id. */
  async function reviewEvent(
    signedOffAt: string,
    experience: number,
    durationSeconds = 120,
  ) {
    const [row] = await rows<{ id: string }>(
      `insert into open_review_duck_review_event
        ("userId", "semanticHash", "signedOffAt", "durationSeconds",
          complexity, experience)
      values ($1, 's', $2, $3, 1, $4)
      returning id`,
      [userId, signedOffAt, durationSeconds, experience],
    );
    if (!row) throw new Error("expected a review event");
    return row.id;
  }

  /** Writes a wait on a unit row and returns its id. */
  async function wait(
    unitId: string,
    waitingSince: string,
    providerThreadIds: string[],
    observedCommentIds: string[],
    code: { stableKey: string; contentHash: string } = {
      stableKey: "k",
      contentHash: "c",
    },
  ) {
    const [row] = await rows<{ id: string }>(
      `insert into open_review_duck_review_wait
        ("userId", "unitId", "pullRequestId", "stableKey", "contentHash",
          "providerThreadIds", "observedCommentIds", "waitingSince")
      values ($1, $2, $3, $4, $5, $6, $7, $8)
      returning id`,
      [
        userId,
        unitId,
        pullRequestId,
        code.stableKey,
        code.contentHash,
        JSON.stringify(providerThreadIds),
        JSON.stringify(observedCommentIds),
        waitingSince,
      ],
    );
    if (!row) throw new Error("expected a wait");
    return row.id;
  }

  /** Reads the active sign-offs with their times as Postgres prints them. */
  async function activeSignOffs() {
    return rows<{ id: string; unitId: string; signedOffAt: string }>(
      `select id, "unitId", "signedOffAt"::text as "signedOffAt"
      from open_review_duck_sign_off
      where "invalidatedAt" is null
      order by "signedOffAt"`,
    );
  }

  /** Reads the reviewer's experience and whether the statistics are current. */
  async function reviewer() {
    const [row] = await rows<{ experiencePoints: number; current: boolean }>(
      `select "experiencePoints", "reviewStatsComputedAt" is not null as current
      from open_review_duck_user`,
    );
    return row;
  }

  /** Lists the unique review-key indexes the migration built. */
  async function uniqueIndexes() {
    const found = await rows<{ name: string }>(
      `select index.relname as name
      from pg_index
      join pg_class index on index.oid = pg_index.indexrelid
      where index.relnamespace = pg_my_temp_schema()
        and pg_index.indisvalid
        and index.relname like '%review_key_unique_idx'
      order by index.relname`,
    );
    return found.map(({ name }) => name);
  }

  beforeEach(async () => {
    client = await db.$client.connect();
    await isolate(client);
    await client.query(
      `insert into open_review_duck_user
        (id, "experiencePoints", "reviewStatsComputedAt")
      values ($1, $2, now())`,
      [userId, startingExperience],
    );
  });

  afterEach(() => {
    // Ending the session drops its temporary tables.
    client.release(true);
  });

  it("keeps the original of copies signed off in the same millisecond, on the newest row", async () => {
    const units = [
      await unitRow(await snapshot(1)),
      await unitRow(await snapshot(2)),
      await unitRow(await snapshot(3)),
    ];
    const original = "2026-12-01 10:00:00.123456+00";
    await reviewEvent(original, 10);
    const originalId = await signOff(units[0] as string, original);
    // Publication copied the sign-off with its time cut to milliseconds.
    await signOff(units[1] as string, "2026-12-01 10:00:00.123+00");
    await signOff(units[2] as string, "2026-12-01 10:00:00.123+00");

    await migrate(client);

    expect(await activeSignOffs()).toEqual([
      { id: originalId, unitId: units[2], signedOffAt: original },
    ]);
    expect(
      await rows(`select "invalidatedAt" from open_review_duck_review_event`),
    ).toEqual([{ invalidatedAt: null }]);
    expect(await reviewer()).toEqual({
      experiencePoints: startingExperience,
      current: true,
    });
    expect(await uniqueIndexes()).toEqual([
      "review_wait_review_key_unique_idx",
      "sign_off_review_key_unique_idx",
    ]);
  });

  it("keeps the earliest of copies a millisecond apart and takes back the later review", async () => {
    const units = [
      await unitRow(await snapshot(1)),
      await unitRow(await snapshot(2)),
    ];
    const earliest = "2026-12-01 10:00:00.123456+00";
    const later = "2026-12-01 10:00:00.124+00";
    const kept = await reviewEvent(earliest, 10);
    const withdrawn = await reviewEvent(later, 7);
    const earliestId = await signOff(units[0] as string, earliest);
    await signOff(units[1] as string, later);

    await migrate(client);

    expect(await activeSignOffs()).toEqual([
      { id: earliestId, unitId: units[1], signedOffAt: earliest },
    ]);
    const events = await rows<{ id: string; withdrawn: boolean }>(
      `select id, "invalidatedAt" is not null as withdrawn
      from open_review_duck_review_event`,
    );
    expect(events).toEqual(
      expect.arrayContaining([
        { id: kept, withdrawn: false },
        { id: withdrawn, withdrawn: true },
      ]),
    );
    expect(await reviewer()).toEqual({
      experiencePoints: startingExperience - 7,
      current: false,
    });
  });

  it("takes back only the review of a copy signed off in the same millisecond at another microsecond", async () => {
    const units = [
      await unitRow(await snapshot(1)),
      await unitRow(await snapshot(2)),
    ];
    // Two reviews of one code within one millisecond, each with its event.
    const first = "2026-12-01 10:00:00.1231+00";
    const second = "2026-12-01 10:00:00.1239+00";
    const firstEvent = await reviewEvent(first, 10);
    const secondEvent = await reviewEvent(second, 7);
    await signOff(units[0] as string, first);
    const secondId = await signOff(units[1] as string, second);

    await migrate(client);

    // Of two copies of one millisecond that both record their review, the
    // newest sign-off is kept.
    expect(await activeSignOffs()).toEqual([
      { id: secondId, unitId: units[1], signedOffAt: second },
    ]);
    expect(
      await rows(
        `select id, "invalidatedAt" is not null as withdrawn
        from open_review_duck_review_event
        order by "signedOffAt"`,
      ),
    ).toEqual([
      { id: firstEvent, withdrawn: true },
      { id: secondEvent, withdrawn: false },
    ]);
    expect(await reviewer()).toEqual({
      experiencePoints: startingExperience - 10,
      current: false,
    });
  });

  it("takes back the review of a copy of the same millisecond and another duration", async () => {
    const units = [
      await unitRow(await snapshot(1)),
      await unitRow(await snapshot(2)),
    ];
    const signedOffAt = "2026-12-01 10:00:00.123456+00";
    await reviewEvent(signedOffAt, 10, 120);
    await reviewEvent(signedOffAt, 4, 30);
    await signOff(units[0] as string, signedOffAt, 120);
    // Both record their review exactly, so the one on the newest row is kept.
    const newestId = await signOff(units[1] as string, signedOffAt, 30);

    await migrate(client);

    expect(await activeSignOffs()).toEqual([
      { id: newestId, unitId: units[1], signedOffAt },
    ]);
    const withdrawn = await rows<{ experience: number }>(
      `select experience from open_review_duck_review_event
      where "invalidatedAt" is not null`,
    );
    expect(withdrawn).toEqual([{ experience: 10 }]);
    expect(await reviewer()).toEqual({
      experiencePoints: startingExperience - 10,
      current: false,
    });
  });

  it("moves the kept sign-off onto the newest row of a snapshot that is not retired", async () => {
    const units = [
      await unitRow(await snapshot(1)),
      await unitRow(await snapshot(2)),
      // Retention retires a snapshot by negating its version.
      await unitRow(await snapshot(-3)),
    ];
    const original = "2026-12-01 10:00:00.123456+00";
    await reviewEvent(original, 10);
    const originalId = await signOff(units[0] as string, original);
    await signOff(units[1] as string, "2026-12-01 10:00:00.123+00");
    await signOff(units[2] as string, "2026-12-01 10:00:00.123+00");

    await migrate(client);

    expect(await activeSignOffs()).toEqual([
      { id: originalId, unitId: units[1], signedOffAt: original },
    ]);
  });

  it("leaves the kept sign-off in place when the reviewer holds another sign-off on the newest row", async () => {
    const older = await unitRow(await snapshot(1));
    const newest = await unitRow(await snapshot(2));
    const original = "2026-12-01 10:00:00.123456+00";
    await reviewEvent(original, 10);
    const originalId = await signOff(older, original);
    await signOff(newest, "2026-12-01 10:00:00.123+00");
    await client.query(
      `insert into open_review_duck_sign_off
        ("userId", "unitId", "pullRequestId", "stableKey", "semanticHash",
          "signedOffAt", "durationSeconds")
      values ($1, $2, $3, 'k', 'other', now(), 60)`,
      [userId, newest, pullRequestId],
    );

    await migrate(client);

    const kept = await rows<{ id: string; unitId: string }>(
      `select id, "unitId" from open_review_duck_sign_off
      where "invalidatedAt" is null and "semanticHash" = 's'`,
    );
    expect(kept).toEqual([{ id: originalId, unitId: older }]);
  });

  it("merges copies of a wait onto the newest row and ends waits on code the newest snapshot no longer holds", async () => {
    const olderSnapshot = await snapshot(1);
    const newestSnapshot = await snapshot(2);
    const older = await unitRow(olderSnapshot);
    const newest = await unitRow(newestSnapshot);
    await listVersion(newestSnapshot);
    await wait(older, "2026-12-01 09:00:00+00", ["t1"], ["c1"]);
    const kept = await wait(
      newest,
      "2026-12-01 10:00:00+00",
      ["t2"],
      ["c1", "c2"],
    );
    const changed = await unitRow(olderSnapshot, "gone", "old");
    await wait(changed, "2026-12-01 09:00:00+00", [], [], {
      stableKey: "gone",
      contentHash: "old",
    });

    await migrate(client);

    expect(
      await rows(
        `select id, "unitId", "waitingSince"::text as "waitingSince",
          "providerThreadIds", "observedCommentIds"
        from open_review_duck_review_wait`,
      ),
    ).toEqual([
      {
        id: kept,
        unitId: newest,
        waitingSince: "2026-12-01 09:00:00+00",
        providerThreadIds: ["t1", "t2"],
        observedCommentIds: ["c1", "c2"],
      },
    ]);
  });

  it("returns before reading a row where both unique indexes exist", async () => {
    await client.query(
      `create unique index "sign_off_review_key_unique_idx"
        on open_review_duck_sign_off
        ("pullRequestId", "userId", "stableKey", "semanticHash")
        where "invalidatedAt" is null`,
    );
    await client.query(
      `create unique index "review_wait_review_key_unique_idx"
        on open_review_duck_review_wait
        ("pullRequestId", "userId", "stableKey", "contentHash")`,
    );
    const snapshotId = await snapshot(1);
    const unitId = await unitRow(snapshotId);
    await reviewEvent("2026-12-01 10:00:00.123456+00", 10);
    await signOff(unitId, "2026-12-01 10:00:00.123456+00");
    // The copy resolution would end this wait: no snapshot lists its code.
    await wait(unitId, "2026-12-01 09:00:00+00", ["t1"], []);
    /** Reads every row the copy resolution could change. */
    const state = () =>
      rows(
        `select
          (select jsonb_agg(row_to_json(row) order by id) from open_review_duck_sign_off row) as "signOffs",
          (select jsonb_agg(row_to_json(row) order by id) from open_review_duck_review_wait row) as waits,
          (select jsonb_agg(row_to_json(row) order by id) from open_review_duck_review_event row) as events,
          (select jsonb_agg(row_to_json(row) order by id) from open_review_duck_user row) as reviewers`,
      );
    const before = await state();
    let lockedTables: unknown[] = [];

    await migrate(client, async () => {
      lockedTables = await rows(
        `select class.relname, locks.mode
        from pg_locks locks
        join pg_class class on class.oid = locks.relation
        where locks.pid = pg_backend_pid()
          and class.relname in
            ('open_review_duck_sign_off', 'open_review_duck_review_wait')`,
      );
    });

    // The migration neither locked nor read either table.
    expect(lockedTables).toEqual([]);
    expect(await state()).toEqual(before);
  });

  it("changes nothing when there are no copies", async () => {
    const snapshotId = await snapshot(1);
    const unitId = await unitRow(snapshotId);
    const signedOffAt = "2026-12-01 10:00:00.123456+00";
    await reviewEvent(signedOffAt, 10);
    const signOffId = await signOff(unitId, signedOffAt);
    // A wait on code the newest snapshot no longer holds stays as it is.
    const waitId = await wait(unitId, "2026-12-01 09:00:00+00", ["t1"], []);

    await migrate(client);

    expect(await activeSignOffs()).toEqual([
      { id: signOffId, unitId, signedOffAt },
    ]);
    expect(await rows(`select id from open_review_duck_review_wait`)).toEqual([
      { id: waitId },
    ]);
    expect(await reviewer()).toEqual({
      experiencePoints: startingExperience,
      current: true,
    });
    expect(await uniqueIndexes()).toEqual([
      "review_wait_review_key_unique_idx",
      "sign_off_review_key_unique_idx",
    ]);
  });

  it("stops before anything else while a snapshot was never copied to unit versions", async () => {
    const units = [
      await unitRow(await snapshot(1, 1)),
      await unitRow(await snapshot(2)),
    ];
    await signOff(units[0] as string, "2026-12-01 10:00:00.123456+00");
    await signOff(units[1] as string, "2026-12-01 10:00:00.123+00");

    await expect(migrate(client)).rejects.toThrow(
      /never copied to unit versions.*release after v0\.5\.0/,
    );
    expect(await activeSignOffs()).toHaveLength(2);
    expect(await uniqueIndexes()).toEqual([]);
  });

  it("runs past a retired snapshot that was never copied to unit versions", async () => {
    // Retention retires a snapshot by negating its version.
    await unitRow(await snapshot(-1, 1));
    await unitRow(await snapshot(2));

    await migrate(client);

    expect(await uniqueIndexes()).toEqual([
      "review_wait_review_key_unique_idx",
      "sign_off_review_key_unique_idx",
    ]);
  });
});
