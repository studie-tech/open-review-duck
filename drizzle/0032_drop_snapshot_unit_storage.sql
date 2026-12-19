-- Drops review_snapshot."unitStorage". Migration 0031 left every snapshot
-- at 3 (units stored as versions alone), and the application no longer
-- reads or writes the column. Dropping a column changes only the catalog,
-- but it needs a brief ACCESS EXCLUSIVE lock; a lock not granted within ten
-- seconds fails the migration rather than queueing every reader behind it.
SET LOCAL lock_timeout = '10s';
--> statement-breakpoint
ALTER TABLE "open_review_duck_review_snapshot" DROP COLUMN IF EXISTS "unitStorage";
