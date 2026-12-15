ALTER TABLE "open_review_duck_repository" ADD COLUMN "syncMaintenanceDueAt" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "open_review_duck_repository_branch_sync_run" ADD COLUMN "deferredUntil" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "open_review_duck_sync_run" ADD COLUMN "deferredUntil" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "open_review_duck_sync_run" ADD COLUMN "followUpRequestedAt" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "open_review_duck_sync_run" ADD COLUMN "reviewerRequestedAt" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "open_review_duck_sync_run" ADD COLUMN "followUpCount" integer;--> statement-breakpoint
CREATE INDEX "sync_run_pending_follow_up_idx" ON "open_review_duck_sync_run" USING btree ("repositoryId") WHERE "open_review_duck_sync_run"."followUpRequestedAt" is not null;