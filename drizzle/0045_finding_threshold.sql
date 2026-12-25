-- Adds the mildest finding a repository's AI reviews report. The new column has
-- a constant default, so no table is rewritten, but it needs a brief lock; one
-- not granted within ten seconds fails the migration rather than queueing every
-- reader behind it.
SET LOCAL lock_timeout = '10s';
--> statement-breakpoint
ALTER TABLE "open_review_duck_repository" ADD COLUMN "reviewMinimumSeverity" "finding_severity" DEFAULT 'low' NOT NULL;
