-- Foreign keys are emitted after every index because drizzle-kit orders
-- composite keys ahead of the unique indexes they reference, which
-- Postgres rejects with 42830 on a fresh database.
-- Adds invitations and the workspace a person works in. The new user column is
-- nullable, so no table is rewritten, but it needs a brief lock; one not
-- granted within ten seconds fails the migration rather than queueing every
-- reader behind it.
SET LOCAL lock_timeout = '10s';
--> statement-breakpoint
CREATE TABLE "open_review_duck_workspace_invitation" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspaceId" uuid NOT NULL,
	"tokenHash" varchar(64) NOT NULL,
	"role" varchar(24) NOT NULL,
	"createdBy" text NOT NULL,
	"expiresAt" timestamp with time zone NOT NULL,
	"acceptedAt" timestamp with time zone,
	"createdAt" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "open_review_duck_workspace_invitation_tokenHash_unique" UNIQUE("tokenHash")
);
--> statement-breakpoint
ALTER TABLE "open_review_duck_user" ADD COLUMN "activeWorkspaceId" uuid;
--> statement-breakpoint
CREATE INDEX "workspace_invitation_workspace_idx" ON "open_review_duck_workspace_invitation" USING btree ("workspaceId");
--> statement-breakpoint
CREATE INDEX "workspace_invitation_creator_idx" ON "open_review_duck_workspace_invitation" USING btree ("createdBy");
--> statement-breakpoint
ALTER TABLE "open_review_duck_workspace_invitation" ADD CONSTRAINT "open_review_duck_workspace_invitation_workspaceId_open_review_duck_workspace_id_fk" FOREIGN KEY ("workspaceId") REFERENCES "public"."open_review_duck_workspace"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "open_review_duck_workspace_invitation" ADD CONSTRAINT "open_review_duck_workspace_invitation_createdBy_open_review_duck_user_id_fk" FOREIGN KEY ("createdBy") REFERENCES "public"."open_review_duck_user"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "open_review_duck_user" ADD CONSTRAINT "open_review_duck_user_activeWorkspaceId_open_review_duck_workspace_id_fk" FOREIGN KEY ("activeWorkspaceId") REFERENCES "public"."open_review_duck_workspace"("id") ON DELETE set null ON UPDATE no action;
