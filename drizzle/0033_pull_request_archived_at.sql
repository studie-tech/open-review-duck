-- Adds pull_request."archivedAt". A nullable column without a default changes
-- only the catalog, but it needs a brief ACCESS EXCLUSIVE lock; a lock not
-- granted within ten seconds fails the migration rather than queueing every
-- reader behind it.
SET LOCAL lock_timeout = '10s';
--> statement-breakpoint
ALTER TABLE "open_review_duck_pull_request" ADD COLUMN "archivedAt" timestamp with time zone;
