-- Drops the review_unit, review_unit_dependency and review_concept_member
-- tables and the unitId columns that named review_unit rows. Every snapshot
-- stores its units as the review_unit_version rows its snapshot_file arrays
-- list, and review state names its code by version and review key.
--
-- The checks, the rewrite of stored AI groupings and the update of
-- snapshots to unitStorage 3 come first, before any table is locked against
-- writers. They read under ACCESS SHARE locks, validating a check takes
-- SHARE UPDATE EXCLUSIVE, and the updates take row locks on the rows they
-- change, none of which block the application's reads and writes. What the
-- checks look for is data the running application never writes: it
-- publishes snapshots as versions with unitStorage 3, concepts with version
-- members and dependency graphs without unit dependency rows, writes no
-- unitId, and every sign-off or wait it writes passes migration 0029's
-- review-key checks. So nothing the checks found can change before the
-- tables are dropped. The migration stops, with nothing changed, when the
-- unique review-key indexes of migration 0030 are missing or invalid; on a
-- published snapshot that never named its units by version; on a concept
-- of a published snapshot without version members; on an AI job, finding
-- or comment that names a unit row but no version; on a published snapshot
-- whose dependencies never reached its dependency graph; and on review
-- state without a review key where 0029's checks are not yet validated.
-- Retired snapshots (version 0 or below) are left out: no reader lists
-- their units and retention deletes them.
--
-- Then every table a statement below locks is locked together, in one
-- statement, so the migration never holds one lock while it queues for
-- another behind a writer that holds that one and waits for the first. The
-- tables the dropped ones reference are among them, since dropping a
-- foreign key locks the table it points at too. They are taken in the order
-- writers take them: snapshots, their files and blobs first, as publication
-- writes them, then concept layouts and concepts, waits, sign-offs and the
-- records about units, and the dropped tables, which nothing writes, last.
-- Readers and writers of these tables wait until the migration commits.
-- Under the locks only the catalog changes: dropping a constraint, a
-- column, a table or an index rewrites no table, and the files of the
-- dropped tables are removed at commit. A lock that is not granted within
-- ten seconds fails the migration rather than queueing every reader and
-- writer behind it.
SET LOCAL lock_timeout = '10s';
--> statement-breakpoint
DO $$
DECLARE
  valid boolean;
BEGIN
  SELECT index.indisvalid INTO valid
  FROM pg_index index
  WHERE index.indexrelid = to_regclass('sign_off_review_key_unique_idx');
  IF valid IS NOT TRUE THEN
    RAISE EXCEPTION 'sign_off_review_key_unique_idx is missing or invalid. Migration 0030 builds it; run it first, and drop an invalid index with DROP INDEX CONCURRENTLY before running the migrations again.';
  END IF;
  SELECT index.indisvalid INTO valid
  FROM pg_index index
  WHERE index.indexrelid = to_regclass('review_wait_review_key_unique_idx');
  IF valid IS NOT TRUE THEN
    RAISE EXCEPTION 'review_wait_review_key_unique_idx is missing or invalid. Migration 0030 builds it; run it first, and drop an invalid index with DROP INDEX CONCURRENTLY before running the migrations again.';
  END IF;
END $$;
--> statement-breakpoint
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM "open_review_duck_review_snapshot"
    WHERE "unitStorage" < 2 AND version > 0
  ) THEN
    RAISE EXCEPTION 'Published review snapshots were never copied to unit versions (open_review_duck_review_snapshot."unitStorage" < 2 and version > 0). Upgrade to the release after v0.5.0, which runs the unit storage backfill, let the backfill finish, and then upgrade to this release.';
  END IF;
  IF EXISTS (
    SELECT 1
    FROM "open_review_duck_review_concept" concept
    JOIN "open_review_duck_review_concept_layout" layout
      ON layout.id = concept."layoutId"
    JOIN "open_review_duck_review_snapshot" snapshot
      ON snapshot.id = layout."snapshotId"
    WHERE concept."memberUnitIds" IS NULL AND snapshot.version > 0
  ) THEN
    RAISE EXCEPTION 'Review concepts of published snapshots name their members only as review_unit rows (open_review_duck_review_concept."memberUnitIds" is null). Run the unit storage backfill of the release after v0.5.0 to completion first.';
  END IF;
  IF EXISTS (
    SELECT 1 FROM "open_review_duck_ai_job"
    WHERE "unitId" IS NOT NULL AND "unitVersionId" IS NULL
  ) OR EXISTS (
    SELECT 1 FROM "open_review_duck_ai_review_finding"
    WHERE "unitId" IS NOT NULL AND "unitVersionId" IS NULL
  ) OR EXISTS (
    SELECT 1 FROM "open_review_duck_review_comment"
    WHERE "unitId" IS NOT NULL AND "unitVersionId" IS NULL
  ) THEN
    RAISE EXCEPTION 'AI jobs, AI findings or review comments name a review_unit row but no unit version ("unitId" set, "unitVersionId" null). Run the unit storage backfill of the release after v0.5.0 to completion first.';
  END IF;
  IF EXISTS (
    SELECT 1
    FROM "open_review_duck_review_snapshot" snapshot
    WHERE snapshot.version > 0
      AND NOT EXISTS (
        SELECT 1 FROM "open_review_duck_review_snapshot_dependency_graph" graph
        WHERE graph."snapshotId" = snapshot.id
      )
      AND EXISTS (
        SELECT 1
        FROM "open_review_duck_review_unit" unit
        JOIN "open_review_duck_review_unit_dependency" dependency
          ON dependency."unitId" = unit.id
        WHERE unit."snapshotId" = snapshot.id
      )
  ) THEN
    RAISE EXCEPTION 'Published review snapshots hold unit dependencies only as review_unit_dependency rows, without a dependency graph. Run the unit storage backfill of the release after v0.5.0 to completion first.';
  END IF;
END $$;
--> statement-breakpoint
-- Review state without a review key cannot be read once the unitId columns
-- are gone. Where migration 0029's checks are not yet validated, rows that
-- lack a key stop the migration, and the checks are validated; where they
-- are, nothing is read.
DO $$
BEGIN
  IF NOT (
    SELECT convalidated FROM pg_constraint
    WHERE conname = 'sign_off_review_key_check'
      AND conrelid = '"open_review_duck_sign_off"'::regclass
  ) THEN
    IF EXISTS (
      SELECT 1 FROM "open_review_duck_sign_off"
      WHERE "pullRequestId" IS NULL OR "stableKey" IS NULL
    ) THEN
      RAISE EXCEPTION 'Sign-offs without a review key remain (open_review_duck_sign_off."pullRequestId" or "stableKey" is null). Run the unit storage backfill of the release after v0.5.0 to completion first.';
    END IF;
    ALTER TABLE "open_review_duck_sign_off" VALIDATE CONSTRAINT "sign_off_review_key_check";
  END IF;
  IF NOT (
    SELECT convalidated FROM pg_constraint
    WHERE conname = 'review_wait_review_key_check'
      AND conrelid = '"open_review_duck_review_wait"'::regclass
  ) THEN
    IF EXISTS (
      SELECT 1 FROM "open_review_duck_review_wait"
      WHERE "pullRequestId" IS NULL OR "stableKey" IS NULL
        OR "contentHash" IS NULL
    ) THEN
      RAISE EXCEPTION 'Waits without a review key remain (open_review_duck_review_wait."pullRequestId", "stableKey" or "contentHash" is null). Run the unit storage backfill of the release after v0.5.0 to completion first.';
    END IF;
    ALTER TABLE "open_review_duck_review_wait" VALIDATE CONSTRAINT "review_wait_review_key_check";
  END IF;
END $$;
--> statement-breakpoint
-- A stored AI grouping, which only semantic clustering jobs write, names the
-- units it groups by the ids the reviewer's workspace showed, which were
-- review_unit rows on snapshots read by rows.
-- Each such id becomes the version its snapshot lists with the same stable
-- key; an id that names no row, or a row without a listed version, stays.
UPDATE "open_review_duck_ai_job" job
SET "result" = jsonb_set(job."result", '{concepts}', (
  SELECT jsonb_agg(
    CASE
      WHEN jsonb_typeof(concept.value -> 'memberUnitIds') = 'array' THEN
        jsonb_set(concept.value, '{memberUnitIds}', (
          SELECT coalesce(
            jsonb_agg(coalesce(to_jsonb(version.id::text), member.value) ORDER BY member.ordinality),
            '[]'::jsonb
          )
          FROM jsonb_array_elements(concept.value -> 'memberUnitIds')
            WITH ORDINALITY AS member(value, ordinality)
          LEFT JOIN "open_review_duck_review_unit" unit
            ON unit.id = CASE
              WHEN member.value #>> '{}' ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
              THEN (member.value #>> '{}')::uuid
            END
          LEFT JOIN LATERAL (
            SELECT listed.id
            FROM "open_review_duck_snapshot_file" file
            JOIN "open_review_duck_review_unit_version" listed
              ON listed.id = ANY (file."unitIds")
              AND listed.path = file.path
            WHERE file."snapshotId" = unit."snapshotId"
              AND file.path = unit.path
              AND listed."stableKey" = unit."stableKey"
            LIMIT 1
          ) version ON true
        ))
      ELSE concept.value
    END
    ORDER BY concept.ordinality
  )
  FROM jsonb_array_elements(job."result" -> 'concepts')
    WITH ORDINALITY AS concept(value, ordinality)
))
WHERE job.kind = 'semantic_cluster'
  AND jsonb_typeof(job."result" -> 'concepts') = 'array'
  AND EXISTS (
    SELECT 1
    FROM jsonb_array_elements(job."result" -> 'concepts') concept
    CROSS JOIN LATERAL jsonb_array_elements_text(
      CASE
        WHEN jsonb_typeof(concept -> 'memberUnitIds') = 'array'
        THEN concept -> 'memberUnitIds'
        ELSE '[]'::jsonb
      END
    ) member
    JOIN "open_review_duck_review_unit" unit
      ON unit.id = CASE
        WHEN member ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
        THEN member::uuid
      END
  );
--> statement-breakpoint
-- Every snapshot stores its units as versions alone.
UPDATE "open_review_duck_review_snapshot" SET "unitStorage" = 3 WHERE "unitStorage" <> 3;
--> statement-breakpoint
LOCK TABLE "open_review_duck_review_snapshot", "open_review_duck_snapshot_file", "open_review_duck_source_blob", "open_review_duck_review_concept_layout", "open_review_duck_review_concept", "open_review_duck_review_wait", "open_review_duck_sign_off", "open_review_duck_review_comment", "open_review_duck_ai_job", "open_review_duck_ai_review_finding", "open_review_duck_review_unit", "open_review_duck_review_unit_dependency", "open_review_duck_review_concept_member" IN ACCESS EXCLUSIVE MODE;
--> statement-breakpoint
ALTER TABLE "open_review_duck_ai_job" DROP CONSTRAINT "open_review_duck_ai_job_unitId_open_review_duck_review_unit_id_";
--> statement-breakpoint
ALTER TABLE "open_review_duck_ai_review_finding" DROP CONSTRAINT "open_review_duck_ai_review_finding_unitId_open_review_duck_revi";
--> statement-breakpoint
ALTER TABLE "open_review_duck_review_comment" DROP CONSTRAINT "open_review_duck_review_comment_unitId_open_review_duck_review_";
--> statement-breakpoint
ALTER TABLE "open_review_duck_review_wait" DROP CONSTRAINT "open_review_duck_review_wait_unitId_open_review_duck_review_uni";
--> statement-breakpoint
ALTER TABLE "open_review_duck_sign_off" DROP CONSTRAINT "open_review_duck_sign_off_unitId_open_review_duck_review_unit_i";
--> statement-breakpoint
-- The indexes on these columns go with them.
ALTER TABLE "open_review_duck_ai_job" DROP COLUMN "unitId";
--> statement-breakpoint
ALTER TABLE "open_review_duck_ai_review_finding" DROP COLUMN "unitId";
--> statement-breakpoint
ALTER TABLE "open_review_duck_review_comment" DROP COLUMN "unitId";
--> statement-breakpoint
ALTER TABLE "open_review_duck_review_wait" DROP COLUMN "unitId";
--> statement-breakpoint
ALTER TABLE "open_review_duck_sign_off" DROP COLUMN "unitId";
--> statement-breakpoint
DROP TABLE "open_review_duck_review_concept_member";
--> statement-breakpoint
DROP TABLE "open_review_duck_review_unit_dependency";
--> statement-breakpoint
DROP TABLE "open_review_duck_review_unit";
--> statement-breakpoint
-- Concept members referenced a layout by its id and snapshot together, and
-- nothing else does.
DROP INDEX "review_concept_layout_scope_idx";
--> statement-breakpoint
ALTER TABLE "open_review_duck_review_snapshot" ALTER COLUMN "unitStorage" SET DEFAULT 3;
