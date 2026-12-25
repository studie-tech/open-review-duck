-- Adds the merge conditions of a repository and the status last reported on
-- each pull request. Every column is nullable or has a constant default, so no
-- table is rewritten, but both need a brief lock; one not granted within ten
-- seconds fails the migration rather than queueing every reader behind it.
SET LOCAL lock_timeout = '10s';
--> statement-breakpoint
CREATE TYPE "public"."merge_check_severity" AS ENUM('critical', 'high');--> statement-breakpoint
ALTER TABLE "open_review_duck_pull_request" ADD COLUMN "mergeCheckReported" jsonb;--> statement-breakpoint
ALTER TABLE "open_review_duck_repository" ADD COLUMN "mergeCheckSeverity" "merge_check_severity";--> statement-breakpoint
ALTER TABLE "open_review_duck_repository" ADD COLUMN "mergeCheckSignOffs" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "open_review_duck_repository" ADD COLUMN "mergeCheckLastError" text;