-- A reviewer holds at most one active sign-off and one wait on any code.
-- Where the unique review-key indexes exist already, nothing here runs: the
-- catalog is checked first, because CREATE INDEX IF NOT EXISTS locks its
-- table before it finds the index, and DROP INDEX IF EXISTS takes no lock
-- when there is no index. Elsewhere they are built before the indexes they
-- replace are dropped.
--
-- The review_unit, review_unit_dependency and review_concept_member tables
-- and the unitId columns that name review_unit rows are left in place: a
-- deployment running alongside this one may still write them. A later
-- migration drops them.
DO $$
BEGIN
  IF to_regclass('sign_off_review_key_unique_idx') IS NULL THEN
    CREATE UNIQUE INDEX "sign_off_review_key_unique_idx" ON "open_review_duck_sign_off" USING btree ("pullRequestId","userId","stableKey","semanticHash") WHERE "open_review_duck_sign_off"."invalidatedAt" is null;
  END IF;
END $$;
--> statement-breakpoint
DO $$
BEGIN
  IF to_regclass('review_wait_review_key_unique_idx') IS NULL THEN
    CREATE UNIQUE INDEX "review_wait_review_key_unique_idx" ON "open_review_duck_review_wait" USING btree ("pullRequestId","userId","stableKey","contentHash");
  END IF;
END $$;
--> statement-breakpoint
DROP INDEX IF EXISTS "sign_off_review_key_idx";
--> statement-breakpoint
DROP INDEX IF EXISTS "review_wait_review_key_idx";
--> statement-breakpoint
-- A snapshot stores its units as versions alone unless it says otherwise.
-- The default is changed only where it differs, since the change locks the
-- snapshot table; a lock not granted within ten seconds fails the migration
-- rather than queueing every writer behind it.
DO $$
BEGIN
  IF (
    SELECT pg_get_expr(d.adbin, d.adrelid)
    FROM pg_attrdef d
    JOIN pg_attribute a ON a.attrelid = d.adrelid AND a.attnum = d.adnum
    WHERE d.adrelid = 'open_review_duck_review_snapshot'::regclass
      AND a.attname = 'unitStorage'
  ) IS DISTINCT FROM '3' THEN
    PERFORM set_config('lock_timeout', '10s', true);
    ALTER TABLE "open_review_duck_review_snapshot" ALTER COLUMN "unitStorage" SET DEFAULT 3;
  END IF;
END $$;
