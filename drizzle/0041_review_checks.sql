-- Foreign keys are emitted after every index because drizzle-kit orders
-- composite keys ahead of the unique indexes they reference, which
-- Postgres rejects with 42830 on a fresh database.
-- Adds the checks a repository holds its pull requests against and what each
-- review concluded about them. The new column has a constant default, so no
-- table is rewritten, but it needs a brief lock; one not granted within ten
-- seconds fails the migration rather than queueing every reader behind it.
SET LOCAL lock_timeout = '10s';
--> statement-breakpoint
CREATE TYPE "public"."review_check_outcome" AS ENUM('passed', 'failed', 'inconclusive');
--> statement-breakpoint
CREATE TABLE "open_review_duck_review_check_result" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspaceId" uuid NOT NULL,
	"jobId" uuid NOT NULL,
	"checkId" uuid,
	"position" integer NOT NULL,
	"outcome" "review_check_outcome" NOT NULL,
	"encryptedContent" text NOT NULL,
	"acceptedAt" timestamp with time zone,
	"acceptedBy" text
);
--> statement-breakpoint
CREATE TABLE "open_review_duck_review_check" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspaceId" uuid NOT NULL,
	"repositoryId" uuid NOT NULL,
	"encryptedContent" text NOT NULL,
	"createdAt" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "open_review_duck_repository" ADD COLUMN "mergeCheckReviewChecks" boolean DEFAULT false NOT NULL;
--> statement-breakpoint
CREATE UNIQUE INDEX "review_check_result_position_unique" ON "open_review_duck_review_check_result" USING btree ("jobId","position");
--> statement-breakpoint
CREATE INDEX "review_check_result_check_idx" ON "open_review_duck_review_check_result" USING btree ("checkId");
--> statement-breakpoint
CREATE INDEX "review_check_result_workspace_idx" ON "open_review_duck_review_check_result" USING btree ("workspaceId");
--> statement-breakpoint
CREATE INDEX "review_check_result_accepter_idx" ON "open_review_duck_review_check_result" USING btree ("acceptedBy");
--> statement-breakpoint
CREATE INDEX "review_check_repository_idx" ON "open_review_duck_review_check" USING btree ("repositoryId","createdAt");
--> statement-breakpoint
CREATE INDEX "review_check_workspace_idx" ON "open_review_duck_review_check" USING btree ("workspaceId");
--> statement-breakpoint
ALTER TABLE "open_review_duck_review_check_result" ADD CONSTRAINT "open_review_duck_review_check_result_workspaceId_open_review_duck_workspace_id_fk" FOREIGN KEY ("workspaceId") REFERENCES "public"."open_review_duck_workspace"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "open_review_duck_review_check_result" ADD CONSTRAINT "open_review_duck_review_check_result_jobId_open_review_duck_ai_job_id_fk" FOREIGN KEY ("jobId") REFERENCES "public"."open_review_duck_ai_job"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "open_review_duck_review_check_result" ADD CONSTRAINT "open_review_duck_review_check_result_checkId_open_review_duck_review_check_id_fk" FOREIGN KEY ("checkId") REFERENCES "public"."open_review_duck_review_check"("id") ON DELETE set null ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "open_review_duck_review_check_result" ADD CONSTRAINT "open_review_duck_review_check_result_acceptedBy_open_review_duck_user_id_fk" FOREIGN KEY ("acceptedBy") REFERENCES "public"."open_review_duck_user"("id") ON DELETE set null ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "open_review_duck_review_check" ADD CONSTRAINT "open_review_duck_review_check_workspaceId_open_review_duck_workspace_id_fk" FOREIGN KEY ("workspaceId") REFERENCES "public"."open_review_duck_workspace"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "open_review_duck_review_check" ADD CONSTRAINT "open_review_duck_review_check_repositoryId_open_review_duck_repository_id_fk" FOREIGN KEY ("repositoryId") REFERENCES "public"."open_review_duck_repository"("id") ON DELETE cascade ON UPDATE no action;
