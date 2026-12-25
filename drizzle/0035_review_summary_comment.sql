-- Adds the review-summary preference and remembers the comment it keeps up to
-- date. Nullable columns and a constant default rewrite no table, but each
-- statement needs a brief lock; one not granted within ten seconds fails the
-- migration rather than queueing every reader behind it.
SET LOCAL lock_timeout = '10s';
--> statement-breakpoint
ALTER TABLE "open_review_duck_ai_preference" ADD COLUMN "publishReviewSummary" boolean DEFAULT false NOT NULL;
--> statement-breakpoint
ALTER TABLE "open_review_duck_pull_request" ADD COLUMN "summaryCommentExternalId" text;
--> statement-breakpoint
ALTER TABLE "open_review_duck_pull_request" ADD COLUMN "summaryCommentPublishedAs" varchar(24);
