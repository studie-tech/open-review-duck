-- Every lock below is taken on a table writers use. A lock that is not
-- granted within ten seconds fails the migration rather than queueing every
-- writer behind it, for example behind a long snapshot publication.
SET LOCAL lock_timeout = '10s';
--> statement-breakpoint
-- Review state written on a snapshot published as versions alone names no
-- review_unit row. Dropping NOT NULL only changes the catalog.
ALTER TABLE "open_review_duck_review_comment" ALTER COLUMN "unitId" DROP NOT NULL;
--> statement-breakpoint
ALTER TABLE "open_review_duck_review_wait" ALTER COLUMN "unitId" DROP NOT NULL;
--> statement-breakpoint
ALTER TABLE "open_review_duck_sign_off" ALTER COLUMN "unitId" DROP NOT NULL;
--> statement-breakpoint
-- A reviewer holds at most one active sign-off and one wait on any code. A
-- table that holds review state may hold copies of one review on several
-- snapshots, so there the copies are resolved and the unique indexes built
-- CONCURRENTLY afterwards, by scripts/review-state-unique-indexes.sql. An
-- empty table gets them here, and loses the indexes they replace.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM "open_review_duck_review_wait" LIMIT 1) THEN
    CREATE UNIQUE INDEX IF NOT EXISTS "review_wait_review_key_unique_idx" ON "open_review_duck_review_wait" USING btree ("pullRequestId","userId","stableKey","contentHash");
    DROP INDEX IF EXISTS "review_wait_review_key_idx";
  END IF;
  IF NOT EXISTS (SELECT 1 FROM "open_review_duck_sign_off" WHERE "invalidatedAt" IS NULL LIMIT 1) THEN
    CREATE UNIQUE INDEX IF NOT EXISTS "sign_off_review_key_unique_idx" ON "open_review_duck_sign_off" USING btree ("pullRequestId","userId","stableKey","semanticHash") WHERE "open_review_duck_sign_off"."invalidatedAt" is null;
    DROP INDEX IF EXISTS "sign_off_review_key_idx";
  END IF;
END $$;
--> statement-breakpoint
-- The checks are added NOT VALID, so Postgres records them without scanning
-- the rows that predate them and enforces them on every row written
-- afterwards. They are validated separately.
ALTER TABLE "open_review_duck_review_wait" ADD CONSTRAINT "review_wait_review_key_check" CHECK ("open_review_duck_review_wait"."pullRequestId" is not null and "open_review_duck_review_wait"."stableKey" is not null and "open_review_duck_review_wait"."contentHash" is not null) NOT VALID;
--> statement-breakpoint
ALTER TABLE "open_review_duck_sign_off" ADD CONSTRAINT "sign_off_review_key_check" CHECK ("open_review_duck_sign_off"."pullRequestId" is not null and "open_review_duck_sign_off"."stableKey" is not null) NOT VALID;
