-- Drops the review_unit, review_unit_dependency and review_concept_member
-- tables and the unitId columns that named review_unit rows. Every snapshot
-- stores its units as the review_unit_version rows its snapshot_file arrays
-- list, and review state names its code by version and review key.
--
-- Every table a statement below locks is locked together first, in one
-- statement, so the migration never holds one lock while it queues for
-- another behind a writer that holds that one and waits for the first. The
-- tables the dropped ones reference are among them, since dropping a
-- foreign key locks the table it points at too. A lock that is not granted
-- within ten seconds fails the migration rather than queueing every reader
-- and writer behind it. Nothing below rewrites a table: dropping a column or
-- a table only changes the catalog, so the locks are held briefly.
SET LOCAL lock_timeout = '10s';
--> statement-breakpoint
LOCK TABLE "open_review_duck_ai_job", "open_review_duck_ai_review_finding", "open_review_duck_review_comment", "open_review_duck_review_wait", "open_review_duck_sign_off", "open_review_duck_review_concept_member", "open_review_duck_review_unit_dependency", "open_review_duck_review_unit", "open_review_duck_review_concept", "open_review_duck_review_concept_layout", "open_review_duck_review_snapshot", "open_review_duck_snapshot_file", "open_review_duck_source_blob" IN ACCESS EXCLUSIVE MODE;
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
-- Every snapshot stores its units as versions alone.
UPDATE "open_review_duck_review_snapshot" SET "unitStorage" = 3 WHERE "unitStorage" <> 3;
--> statement-breakpoint
ALTER TABLE "open_review_duck_review_snapshot" ALTER COLUMN "unitStorage" SET DEFAULT 3;
