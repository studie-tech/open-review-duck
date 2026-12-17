// Gives snapshots published as versions alone (`unitStorage = 3`) their
// `review_unit` rows again, so that REVIEW_UNIT_STORAGE=legacy reads them
// from rows.
//
// For each snapshot it writes one `review_unit` row per member its
// `snapshot_file` unit arrays list, from the member's version and the
// snapshot's own review order, depth and flags; the concept member rows of
// every layout with concepts of its own; and points the review state on the
// snapshot's code at those rows: active sign-offs and those without a row
// (by stable key and semantic hash), waits (by stable key and content hash),
// and comments, AI jobs and findings written on its versions. It then marks
// the snapshot `unitStorage = 2`. The dependency graph is stored per snapshot
// already and serves rows and versions alike.
//
// Each snapshot is one transaction under its publication lock, and running
// it again changes nothing. Snapshots of one pull request are given their
// rows oldest first, so review state ends on the newest row with its code.
// A read of rows looks at earlier snapshots' rows too, for the units new in
// a snapshot and for sign-offs on code that changed since, so `--all`, which
// gives every snapshot stored as versions alone its rows, reads exactly as
// versions do; `--latest` gives only the newest snapshot of each pull
// request and branch its rows.
//
//   DATABASE_URL=... node scripts/materialize-review-units.mjs --all
//   DATABASE_URL=... node scripts/materialize-review-units.mjs --latest
//   DATABASE_URL=... node scripts/materialize-review-units.mjs --snapshot <id> [--snapshot <id> ...]
//   add --dry-run to list the snapshots and their member counts only
import { pathToFileURL } from "node:url";
import pg from "pg";

/** @typedef {import("pg").ClientBase} Client */

/**
 * Quotes one of the application's tables by its unprefixed name.
 * @param {string} name
 */
function table(name) {
  return `"open_review_duck_${name}"`;
}

/**
 * Lists every published snapshot stored as versions alone, each pull
 * request's oldest first.
 * @param {Client} client
 * @returns {Promise<string[]>}
 */
export async function versionOnlySnapshots(client) {
  const { rows } = await client.query(`
    select id from ${table("review_snapshot")}
    where version > 0 and "unitStorage" >= 3
    order by "pullRequestId", version`);
  return rows.map(({ id }) => id);
}

/**
 * Lists the newest published snapshot of every pull request and monitored
 * branch that is stored as versions alone.
 * @param {Client} client
 * @returns {Promise<string[]>}
 */
export async function latestVersionOnlySnapshots(client) {
  const { rows } = await client.query(`
    select id from (
      select distinct on ("pullRequestId") id, "unitStorage"
      from ${table("review_snapshot")}
      where version > 0
      order by "pullRequestId", version desc
    ) latest
    where "unitStorage" >= 3`);
  return rows.map(({ id }) => id);
}

/**
 * Counts the members one snapshot's unit arrays list.
 * @param {Client} client
 * @param {string} snapshotId
 * @returns {Promise<number>}
 */
export async function listedMemberCount(client, snapshotId) {
  const { rows } = await client.query(
    `select coalesce(sum(cardinality("unitIds")), 0)::int as count
     from ${table("snapshot_file")} where "snapshotId" = $1`,
    [snapshotId],
  );
  return rows[0]?.count ?? 0;
}

/**
 * Writes the rows of one snapshot stored as versions alone and marks it
 * `unitStorage = 2`, in one transaction on `client`. Returns what it wrote,
 * or `skipped` when the snapshot is missing or already has rows.
 * @param {Client} client
 * @param {string} snapshotId
 */
export async function materializeSnapshot(client, snapshotId) {
  await client.query("begin");
  try {
    const result = await materializeInTransaction(client, snapshotId);
    await client.query("commit");
    return result;
  } catch (error) {
    await client.query("rollback");
    throw error;
  }
}

/**
 * A condition that the `review_unit` row `unitColumn` names belongs to a
 * snapshot newer than the version `versionParameter` holds. A retired
 * snapshot's negative version is older than every published one.
 * @param {string} unitColumn
 * @param {string} versionParameter
 */
function heldByNewerSnapshot(unitColumn, versionParameter) {
  return `exists (
    select 1 from ${table("review_unit")} held
    join ${table("review_snapshot")} held_snapshot
      on held_snapshot.id = held."snapshotId"
    where held.id = ${unitColumn}
      and held_snapshot.version > ${versionParameter}
  )`;
}

/** Matches a snapshot id as Postgres prints a uuid. */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Does the work of {@link materializeSnapshot} inside its transaction.
 * @param {Client} client
 * @param {string} snapshotId
 */
async function materializeInTransaction(client, snapshotId) {
  const { rows: subjects } = await client.query(
    `select snapshot."pullRequestId" as pull_request_id,
       case when pull_request."externalId" like 'repository-branch:%'
         then pull_request."externalId"
         else pull_request."repositoryId"::text || ':' || pull_request.number
       end as lock_key
     from ${table("review_snapshot")} snapshot
     join ${table("pull_request")} pull_request
       on pull_request.id = snapshot."pullRequestId"
     where snapshot.id = $1`,
    [snapshotId],
  );
  const subject = subjects[0];
  if (!subject) return { snapshotId, skipped: "missing" };
  // Publication, retention and version collection take the same lock, so
  // the snapshot neither changes nor goes away while its rows are written.
  await client.query("select pg_advisory_xact_lock(hashtext($1))", [
    subject.lock_key,
  ]);
  const { rows: snapshots } = await client.query(
    `select "unitStorage" as unit_storage, version
     from ${table("review_snapshot")} where id = $1 for update`,
    [snapshotId],
  );
  const snapshot = snapshots[0];
  if (!snapshot) return { snapshotId, skipped: "missing" };
  if (snapshot.unit_storage < 3) return { snapshotId, skipped: "has rows" };
  if (snapshot.version <= 0) return { snapshotId, skipped: "retired" };
  const pullRequestId = subject.pull_request_id;

  const units = await client.query(
    `insert into ${table("review_unit")} (
       "snapshotId", "snapshotFileId", "currentBlobId", "previousBlobId",
       "stableKey", path, language, kind, name, signature,
       "startLine", "endLine", "startByte", "endByte",
       "previousStartByte", "previousEndByte", "relatedRanges",
       "contentHash", "semanticHash", "changeType", depth, "reviewOrder",
       complexity, "changedLineCount", "requiresReReview", "createdAt"
     )
     select file."snapshotId", file.id, version."currentBlobId",
       version."previousBlobId", version."stableKey", version.path,
       version.language, version.kind, version.name, version.signature,
       version."startLine", version."endLine", version."startByte",
       version."endByte", version."previousStartByte",
       version."previousEndByte", version."relatedRanges",
       version."contentHash", version."semanticHash", version."changeType",
       member.depth, member.review_order, version.complexity,
       version."changedLineCount", (member.flags & 1) <> 0,
       snapshot."createdAt"
     from ${table("snapshot_file")} file
     join ${table("review_snapshot")} snapshot on snapshot.id = file."snapshotId"
     cross join lateral unnest(
       file."unitIds", file."unitReviewOrders", file."unitDepths",
       file."unitFlags"
     ) as member(version_id, review_order, depth, flags)
     join ${table("review_unit_version")} version
       on version.id = member.version_id
     where file."snapshotId" = $1
     on conflict ("snapshotId", "stableKey") do nothing`,
    [snapshotId],
  );
  const members = await client.query(
    `insert into ${table("review_concept_member")} (
       "layoutId", "conceptId", "unitId", "snapshotId", "memberOrder"
     )
     select concept."layoutId", concept.id, unit.id, layout."snapshotId",
       (member.ordinality - 1)::int
     from ${table("review_concept_layout")} layout
     join ${table("review_concept")} concept on concept."layoutId" = layout.id
     cross join lateral unnest(concept."memberUnitIds")
       with ordinality as member(version_id, ordinality)
     join ${table("review_unit_version")} version
       on version.id = member.version_id
     join ${table("review_unit")} unit
       on unit."snapshotId" = layout."snapshotId"
       and unit."stableKey" = version."stableKey"
     where layout."snapshotId" = $1
     on conflict do nothing`,
    [snapshotId],
  );
  // A reviewer holds one active sign-off on any code, so it moves onto this
  // snapshot's row, where a read of the rows finds it, unless it is on the
  // row of a newer snapshot already.
  const signOffs = await client.query(
    `update ${table("sign_off")} sign_off set "unitId" = unit.id
     from ${table("review_unit")} unit
     where unit."snapshotId" = $1
       and sign_off."pullRequestId" = $2
       and sign_off."stableKey" = unit."stableKey"
       and sign_off."semanticHash" = unit."semanticHash"
       and (
         sign_off."unitId" is null
         or (
           sign_off."invalidatedAt" is null
           and not ${heldByNewerSnapshot('sign_off."unitId"', "$3")}
         )
       )
       and sign_off."unitId" is distinct from unit.id`,
    [snapshotId, pullRequestId, snapshot.version],
  );
  // A row holds one wait a reviewer: the newest on its code, unless the row
  // already holds one. A wait on the row of a newer snapshot stays there.
  const waits = await client.query(
    `update ${table("review_wait")} wait set "unitId" = chosen.unit_id
     from (
       select distinct on (unit.id, candidate."userId")
         candidate.id, unit.id as unit_id
       from ${table("review_wait")} candidate
       join ${table("review_unit")} unit
         on unit."snapshotId" = $1
         and unit."stableKey" = candidate."stableKey"
         and unit."contentHash" = candidate."contentHash"
       where candidate."pullRequestId" = $2
         and candidate."unitId" is distinct from unit.id
         and not ${heldByNewerSnapshot('candidate."unitId"', "$3")}
         and not exists (
           select 1 from ${table("review_wait")} held
           where held."unitId" = unit.id and held."userId" = candidate."userId"
         )
       order by unit.id, candidate."userId", candidate."waitingSince" desc
     ) chosen
     where wait.id = chosen.id`,
    [snapshotId, pullRequestId, snapshot.version],
  );
  /**
   * Points the records written on this snapshot's versions at its rows.
   * @param {string} records
   * @param {string} scope
   */
  const onVersions = (records, scope) =>
    client.query(
      `update ${table(records)} record set "unitId" = unit.id
       from ${table("review_unit")} unit
       join ${table("snapshot_file")} file on file.id = unit."snapshotFileId"
       join ${table("review_unit_version")} version
         on version."stableKey" = unit."stableKey"
         and version.id = any(file."unitIds")
       where unit."snapshotId" = $1
         and record."unitId" is null
         and record."unitVersionId" = version.id
         and ${scope}`,
      [snapshotId],
    );
  const comments = await onVersions(
    "review_comment",
    `record."pullRequestId" = version."pullRequestId"`,
  );
  const jobs = await onVersions("ai_job", `record."snapshotId" = $1`);
  const findings = await onVersions(
    "ai_review_finding",
    `record."jobId" in (
       select id from ${table("ai_job")} where "snapshotId" = $1
     )`,
  );
  await client.query(
    `update ${table("review_snapshot")} set "unitStorage" = 2 where id = $1`,
    [snapshotId],
  );
  return {
    snapshotId,
    units: units.rowCount ?? 0,
    conceptMembers: members.rowCount ?? 0,
    signOffs: signOffs.rowCount ?? 0,
    waits: waits.rowCount ?? 0,
    comments: comments.rowCount ?? 0,
    aiJobs: jobs.rowCount ?? 0,
    aiFindings: findings.rowCount ?? 0,
  };
}

/**
 * Reads the command line: the snapshots to materialize and the mode.
 * @param {string[]} argv
 */
function parseArguments(argv) {
  /** @type {string[]} */
  const snapshotIds = [];
  let latest = false;
  let all = false;
  let dryRun = false;
  for (let index = 0; index < argv.length; index++) {
    const argument = argv[index];
    if (argument === "--latest") latest = true;
    else if (argument === "--all") all = true;
    else if (argument === "--dry-run") dryRun = true;
    else if (argument === "--snapshot") {
      const id = argv[++index];
      if (!id || !UUID.test(id)) {
        throw new Error("--snapshot requires a snapshot id");
      }
      snapshotIds.push(id);
    } else throw new Error(`Unknown argument ${argument}`);
  }
  if (Number(latest) + Number(all) + Number(snapshotIds.length > 0) !== 1) {
    throw new Error(
      "Pass one of --all, --latest or one or more --snapshot ids",
    );
  }
  return { snapshotIds, latest, all, dryRun };
}

/** Connects with DATABASE_URL, as the application does. */
function connectionUrl() {
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) throw new Error("DATABASE_URL is required");
  const url = new URL(connectionString);
  if (url.searchParams.get("sslrootcert") === "system") {
    url.searchParams.delete("sslrootcert");
  }
  return url.toString();
}

/** Runs the command line. */
async function main() {
  const { snapshotIds, latest, all, dryRun } = parseArguments(
    process.argv.slice(2),
  );
  const client = new pg.Client({
    connectionString: connectionUrl(),
    connectionTimeoutMillis: 15_000,
  });
  await client.connect();
  try {
    await client.query("set lock_timeout = '10s'");
    const targets = all
      ? await versionOnlySnapshots(client)
      : latest
        ? await latestVersionOnlySnapshots(client)
        : snapshotIds;
    for (const snapshotId of targets) {
      if (dryRun) {
        const members = await listedMemberCount(client, snapshotId);
        process.stdout.write(`${snapshotId}\t${members} members\n`);
        continue;
      }
      const result = await materializeSnapshot(client, snapshotId);
      process.stdout.write(`${JSON.stringify(result)}\n`);
    }
    process.stdout.write(
      `${dryRun ? "Would materialize" : "Processed"} ${targets.length} snapshots.\n`,
    );
  } finally {
    await client.end();
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  await main();
}
