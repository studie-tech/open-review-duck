-- Foreign keys are emitted after every index because drizzle-kit orders
-- composite keys ahead of the unique indexes they reference, which
-- Postgres rejects with 42830 on a fresh database.
-- Records why a finding was dismissed and what later reviews learn from it. The
-- new column is nullable, so no table is rewritten, but it needs a brief lock;
-- one not granted within ten seconds fails the migration rather than queueing
-- every reader behind it.
SET LOCAL lock_timeout = '10s';
--> statement-breakpoint
CREATE TYPE "public"."finding_dismissal" AS ENUM('incorrect', 'intended', 'minor');
--> statement-breakpoint
CREATE TABLE "open_review_duck_repository_learning" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspaceId" uuid NOT NULL,
	"repositoryId" uuid NOT NULL,
	"findingId" varchar(64),
	"dismissal" "finding_dismissal" NOT NULL,
	"path" text,
	"encryptedContent" text NOT NULL,
	"createdBy" text,
	"createdAt" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "open_review_duck_ai_review_finding" ADD COLUMN "dismissal" "finding_dismissal";
--> statement-breakpoint
CREATE UNIQUE INDEX "repository_learning_finding_unique" ON "open_review_duck_repository_learning" USING btree ("findingId");
--> statement-breakpoint
CREATE INDEX "repository_learning_repository_idx" ON "open_review_duck_repository_learning" USING btree ("repositoryId","createdAt");
--> statement-breakpoint
CREATE INDEX "repository_learning_workspace_idx" ON "open_review_duck_repository_learning" USING btree ("workspaceId");
--> statement-breakpoint
CREATE INDEX "repository_learning_creator_idx" ON "open_review_duck_repository_learning" USING btree ("createdBy");
--> statement-breakpoint
ALTER TABLE "open_review_duck_repository_learning" ADD CONSTRAINT "open_review_duck_repository_learning_workspaceId_open_review_duck_workspace_id_fk" FOREIGN KEY ("workspaceId") REFERENCES "public"."open_review_duck_workspace"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "open_review_duck_repository_learning" ADD CONSTRAINT "open_review_duck_repository_learning_repositoryId_open_review_duck_repository_id_fk" FOREIGN KEY ("repositoryId") REFERENCES "public"."open_review_duck_repository"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "open_review_duck_repository_learning" ADD CONSTRAINT "open_review_duck_repository_learning_findingId_open_review_duck_ai_review_finding_id_fk" FOREIGN KEY ("findingId") REFERENCES "public"."open_review_duck_ai_review_finding"("id") ON DELETE set null ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "open_review_duck_repository_learning" ADD CONSTRAINT "open_review_duck_repository_learning_createdBy_open_review_duck_user_id_fk" FOREIGN KEY ("createdBy") REFERENCES "public"."open_review_duck_user"("id") ON DELETE set null ON UPDATE no action;
