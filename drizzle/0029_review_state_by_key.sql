-- Every table this migration changes is one writers use. Its locks are taken
-- together, in one statement, so the migration never holds one of them while
-- it queues for another behind a writer that holds that one and waits for the
-- first. A lock that is not granted within ten seconds fails the migration
-- rather than queueing every writer behind it, for example behind a long
-- snapshot publication.
SET LOCAL lock_timeout = '10s';
--> statement-breakpoint
LOCK TABLE "open_review_duck_review_comment", "open_review_duck_review_wait", "open_review_duck_sign_off" IN ACCESS EXCLUSIVE MODE;
--> statement-breakpoint
-- Review state written on a snapshot published as versions alone names no
-- review_unit row. Dropping NOT NULL only changes the catalog.
ALTER TABLE "open_review_duck_review_comment" ALTER COLUMN "unitId" DROP NOT NULL;
--> statement-breakpoint
ALTER TABLE "open_review_duck_review_wait" ALTER COLUMN "unitId" DROP NOT NULL;
--> statement-breakpoint
ALTER TABLE "open_review_duck_sign_off" ALTER COLUMN "unitId" DROP NOT NULL;
--> statement-breakpoint
-- The checks are added NOT VALID, so Postgres records them without scanning
-- the rows that predate them and enforces them on every row written
-- afterwards. They are validated separately.
ALTER TABLE "open_review_duck_review_wait" ADD CONSTRAINT "review_wait_review_key_check" CHECK ("open_review_duck_review_wait"."pullRequestId" is not null and "open_review_duck_review_wait"."stableKey" is not null and "open_review_duck_review_wait"."contentHash" is not null) NOT VALID;
--> statement-breakpoint
ALTER TABLE "open_review_duck_sign_off" ADD CONSTRAINT "sign_off_review_key_check" CHECK ("open_review_duck_sign_off"."pullRequestId" is not null and "open_review_duck_sign_off"."stableKey" is not null) NOT VALID;
