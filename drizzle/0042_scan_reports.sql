-- Foreign keys are emitted after every index because drizzle-kit orders
-- composite keys ahead of the unique indexes they reference, which
-- Postgres rejects with 42830 on a fresh database.
-- Adds the reports a team's linters and scanners upload about a revision.
CREATE TABLE "open_review_duck_scan_report" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspaceId" uuid NOT NULL,
	"repositoryId" uuid NOT NULL,
	"commitSha" varchar(64) NOT NULL,
	"tool" varchar(120) NOT NULL,
	"category" varchar(200) NOT NULL,
	"encryptedResults" text NOT NULL,
	"createdAt" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX "scan_report_revision_idx" ON "open_review_duck_scan_report" USING btree ("repositoryId","commitSha","tool","category");
--> statement-breakpoint
CREATE INDEX "scan_report_workspace_idx" ON "open_review_duck_scan_report" USING btree ("workspaceId");
--> statement-breakpoint
CREATE INDEX "scan_report_created_idx" ON "open_review_duck_scan_report" USING btree ("createdAt");
--> statement-breakpoint
ALTER TABLE "open_review_duck_scan_report" ADD CONSTRAINT "open_review_duck_scan_report_workspaceId_open_review_duck_workspace_id_fk" FOREIGN KEY ("workspaceId") REFERENCES "public"."open_review_duck_workspace"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "open_review_duck_scan_report" ADD CONSTRAINT "open_review_duck_scan_report_repositoryId_open_review_duck_repository_id_fk" FOREIGN KEY ("repositoryId") REFERENCES "public"."open_review_duck_repository"("id") ON DELETE cascade ON UPDATE no action;
