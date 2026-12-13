ALTER TABLE "open_review_duck_user" ADD COLUMN "reviewStatsComputedAt" timestamp with time zone;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "ai_job_evidence_snapshot_file_idx" ON "open_review_duck_ai_job_evidence" USING btree ("snapshotFileId");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "ai_job_evidence_source_blob_idx" ON "open_review_duck_ai_job_evidence" USING btree ("sourceBlobId");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "ai_review_finding_unit_idx" ON "open_review_duck_ai_review_finding" USING btree ("unitId") WHERE "open_review_duck_ai_review_finding"."unitId" is not null;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "review_concept_dependency_layout_idx" ON "open_review_duck_review_concept_dependency" USING btree ("layoutId");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "review_concept_layout_snapshot_idx" ON "open_review_duck_review_concept_layout" USING btree ("snapshotId");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "review_session_snapshot_idx" ON "open_review_duck_review_session" USING btree ("snapshotId");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "review_unit_progress_idx" ON "open_review_duck_review_unit" USING btree ("snapshotId","id","createdAt","requiresReReview","snapshotFileId") WHERE "open_review_duck_review_unit"."kind" <> 'file';--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "semantic_artifact_source_blob_idx" ON "open_review_duck_semantic_artifact" USING btree ("sourceBlobId");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "source_blob_updated_idx" ON "open_review_duck_source_blob" USING btree ("updatedAt");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "sync_run_result_snapshot_idx" ON "open_review_duck_sync_run" USING btree ("resultSnapshotId") WHERE "open_review_duck_sync_run"."resultSnapshotId" is not null;
