-- Foreign keys are emitted after every index because drizzle-kit orders
-- composite keys ahead of the unique indexes they reference, which
-- Postgres rejects with 42830 on a fresh database.
-- Every lock below is taken on a table writers use. A lock that is not
-- granted within ten seconds fails the migration rather than queueing every
-- writer behind it, for example behind a long snapshot publication.
SET LOCAL lock_timeout = '10s';
--> statement-breakpoint
-- Each index supports a cascade below or a lookup by review subject. On a
-- database that already holds rows they are built CONCURRENTLY before this
-- migration runs, and IF NOT EXISTS leaves them in place.
CREATE INDEX IF NOT EXISTS "ai_job_unit_version_idx" ON "open_review_duck_ai_job" USING btree ("unitVersionId") WHERE "open_review_duck_ai_job"."unitVersionId" is not null;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "ai_review_finding_unit_version_idx" ON "open_review_duck_ai_review_finding" USING btree ("unitVersionId") WHERE "open_review_duck_ai_review_finding"."unitVersionId" is not null;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "review_comment_pull_request_comment_idx" ON "open_review_duck_review_comment" USING btree ("pullRequestId","providerCommentExternalId");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "review_comment_unit_version_idx" ON "open_review_duck_review_comment" USING btree ("unitVersionId","createdAt");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "review_concept_layout_base_layout_idx" ON "open_review_duck_review_concept_layout" USING btree ("baseLayoutId");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "review_wait_review_key_idx" ON "open_review_duck_review_wait" USING btree ("pullRequestId","userId","stableKey","contentHash");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "sign_off_pull_request_idx" ON "open_review_duck_sign_off" USING btree ("pullRequestId");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "sign_off_review_key_idx" ON "open_review_duck_sign_off" USING btree ("pullRequestId","userId","stableKey","semanticHash") WHERE "open_review_duck_sign_off"."invalidatedAt" is null;
--> statement-breakpoint
-- The keys are added NOT VALID, so Postgres records them without scanning the
-- rows that predate them and enforces them on every row written afterwards.
ALTER TABLE "open_review_duck_review_comment" ADD CONSTRAINT "review_comment_pull_request_fk" FOREIGN KEY ("pullRequestId") REFERENCES "public"."open_review_duck_pull_request"("id") ON DELETE cascade ON UPDATE no action NOT VALID;
--> statement-breakpoint
ALTER TABLE "open_review_duck_review_concept_layout" ADD CONSTRAINT "review_concept_layout_base_layout_fk" FOREIGN KEY ("baseLayoutId") REFERENCES "public"."open_review_duck_review_concept_layout"("id") ON DELETE cascade ON UPDATE no action NOT VALID;
--> statement-breakpoint
ALTER TABLE "open_review_duck_review_wait" ADD CONSTRAINT "review_wait_pull_request_fk" FOREIGN KEY ("pullRequestId") REFERENCES "public"."open_review_duck_pull_request"("id") ON DELETE cascade ON UPDATE no action NOT VALID;
--> statement-breakpoint
ALTER TABLE "open_review_duck_sign_off" ADD CONSTRAINT "sign_off_pull_request_fk" FOREIGN KEY ("pullRequestId") REFERENCES "public"."open_review_duck_pull_request"("id") ON DELETE cascade ON UPDATE no action NOT VALID;
