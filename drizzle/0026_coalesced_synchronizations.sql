ALTER TABLE "open_review_duck_repository_branch_sync_run" ADD COLUMN "deferredUntil" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "open_review_duck_sync_run" ADD COLUMN "deferredUntil" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "open_review_duck_sync_run" ADD COLUMN "followUpRequestedAt" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "open_review_duck_sync_run" ADD COLUMN "reviewerRequestedAt" timestamp with time zone;