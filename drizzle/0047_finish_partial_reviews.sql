-- A database whose enum lacks these values cannot record a review that covered
-- only some files, or none.
ALTER TYPE "public"."ai_completion_reason" ADD VALUE IF NOT EXISTS 'deep_review_partial';
--> statement-breakpoint
ALTER TYPE "public"."ai_completion_reason" ADD VALUE IF NOT EXISTS 'deep_review_skipped';
--> statement-breakpoint
ALTER TABLE "open_review_duck_pull_request" ADD COLUMN "automaticReviewsInRow" integer DEFAULT 0 NOT NULL;