-- A reviewer holds at most one active sign-off and one wait on any code.
-- Where the unique review-key indexes exist already, nothing here runs: the
-- catalog is checked first, because CREATE INDEX IF NOT EXISTS locks its
-- table before it finds the index, and DROP INDEX IF EXISTS takes no lock
-- when there is no index. Elsewhere they are built before the indexes they
-- replace are dropped. A lock that is not granted within ten seconds fails
-- the migration rather than queueing every writer behind it.
--
-- A database whose snapshots were published with review_unit rows holds a
-- copy of each sign-off and wait for every snapshot that carried it. The
-- copies are resolved to one per code before this migration runs; it stops
-- with an error naming the table while any are left, and on an index a
-- failed concurrent build left invalid.
--
-- The review_unit, review_unit_dependency and review_concept_member tables
-- and the unitId columns that name review_unit rows are left in place: a
-- deployment running alongside this one may still write them. A later
-- migration drops them.
SET LOCAL lock_timeout = '10s';
--> statement-breakpoint
DO $$
DECLARE
  valid boolean;
BEGIN
  SELECT index.indisvalid INTO valid
  FROM pg_index index
  WHERE index.indexrelid = to_regclass('sign_off_review_key_unique_idx');
  IF valid IS NULL THEN
    IF EXISTS (
      SELECT 1 FROM "open_review_duck_sign_off"
      WHERE "invalidatedAt" IS NULL
        AND "pullRequestId" IS NOT NULL AND "stableKey" IS NOT NULL
      GROUP BY "pullRequestId", "userId", "stableKey", "semanticHash"
      HAVING count(*) > 1
    ) THEN
      RAISE EXCEPTION 'open_review_duck_sign_off holds more than one active sign-off of a reviewer on the same code; keep one per (pullRequestId, userId, stableKey, semanticHash) and run the migrations again';
    END IF;
    CREATE UNIQUE INDEX "sign_off_review_key_unique_idx" ON "open_review_duck_sign_off" USING btree ("pullRequestId","userId","stableKey","semanticHash") WHERE "open_review_duck_sign_off"."invalidatedAt" is null;
  ELSIF NOT valid THEN
    RAISE EXCEPTION 'sign_off_review_key_unique_idx is invalid; drop it with DROP INDEX CONCURRENTLY and run the migrations again';
  END IF;
END $$;
--> statement-breakpoint
DO $$
DECLARE
  valid boolean;
BEGIN
  SELECT index.indisvalid INTO valid
  FROM pg_index index
  WHERE index.indexrelid = to_regclass('review_wait_review_key_unique_idx');
  IF valid IS NULL THEN
    IF EXISTS (
      SELECT 1 FROM "open_review_duck_review_wait"
      WHERE "pullRequestId" IS NOT NULL AND "stableKey" IS NOT NULL
        AND "contentHash" IS NOT NULL
      GROUP BY "pullRequestId", "userId", "stableKey", "contentHash"
      HAVING count(*) > 1
    ) THEN
      RAISE EXCEPTION 'open_review_duck_review_wait holds more than one wait of a reviewer on the same code; keep one per (pullRequestId, userId, stableKey, contentHash) and run the migrations again';
    END IF;
    CREATE UNIQUE INDEX "review_wait_review_key_unique_idx" ON "open_review_duck_review_wait" USING btree ("pullRequestId","userId","stableKey","contentHash");
  ELSIF NOT valid THEN
    RAISE EXCEPTION 'review_wait_review_key_unique_idx is invalid; drop it with DROP INDEX CONCURRENTLY and run the migrations again';
  END IF;
END $$;
--> statement-breakpoint
DROP INDEX IF EXISTS "sign_off_review_key_idx";
--> statement-breakpoint
DROP INDEX IF EXISTS "review_wait_review_key_idx";
--> statement-breakpoint
-- A snapshot stores its units as versions alone unless it says otherwise.
-- The default is changed only where it differs, since the change locks the
-- snapshot table.
DO $$
BEGIN
  IF (
    SELECT pg_get_expr(d.adbin, d.adrelid)
    FROM pg_attrdef d
    JOIN pg_attribute a ON a.attrelid = d.adrelid AND a.attnum = d.adnum
    WHERE d.adrelid = 'open_review_duck_review_snapshot'::regclass
      AND a.attname = 'unitStorage'
  ) IS DISTINCT FROM '3' THEN
    ALTER TABLE "open_review_duck_review_snapshot" ALTER COLUMN "unitStorage" SET DEFAULT 3;
  END IF;
END $$;
