-- Foreign keys are emitted after every index because drizzle-kit orders
-- composite keys ahead of the unique indexes they reference, which
-- Postgres rejects with 42830 on a fresh database.
-- Adds the automatic-review setting to repositories and marks the reviews it
-- starts. Every column is nullable or has a constant default, so no table is
-- rewritten, but each statement needs a brief lock; one not granted within ten
-- seconds fails the migration rather than queueing every reader behind it.
SET LOCAL lock_timeout = '10s';
--> statement-breakpoint
ALTER TABLE "open_review_duck_ai_job" ADD COLUMN "automatic" boolean DEFAULT false NOT NULL;
--> statement-breakpoint
ALTER TABLE "open_review_duck_repository" ADD COLUMN "automaticReviewUserId" text;
--> statement-breakpoint
ALTER TABLE "open_review_duck_repository" ADD COLUMN "automaticReviewEnabledAt" timestamp with time zone;
--> statement-breakpoint
ALTER TABLE "open_review_duck_repository" ADD COLUMN "automaticReviewLastError" text;
--> statement-breakpoint
ALTER TABLE "open_review_duck_repository" ADD CONSTRAINT "open_review_duck_repository_automaticReviewUserId_open_review_duck_user_id_fk" FOREIGN KEY ("automaticReviewUserId") REFERENCES "public"."open_review_duck_user"("id") ON DELETE set null ON UPDATE no action;
