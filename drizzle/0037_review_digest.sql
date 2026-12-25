-- Foreign keys are emitted after every index because drizzle-kit orders
-- composite keys ahead of the unique indexes they reference, which
-- Postgres rejects with 42830 on a fresh database.
-- Adds the daily digests. The new table's foreign keys need a brief lock on the
-- tables they reference; one not granted within ten seconds fails the migration
-- rather than queueing every reader behind it.
SET LOCAL lock_timeout = '10s';
--> statement-breakpoint
CREATE TABLE "open_review_duck_review_digest" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspaceId" uuid NOT NULL,
	"userId" text NOT NULL,
	"encryptedWebhookUrl" text NOT NULL,
	"webhookHost" varchar(255) NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"hour" integer NOT NULL,
	"timeZone" varchar(64) NOT NULL,
	"lastRunOn" date,
	"lastSentAt" timestamp with time zone,
	"lastError" varchar(300),
	"createdAt" timestamp with time zone DEFAULT now() NOT NULL,
	"updatedAt" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "open_review_duck_review_digest_userId_unique" UNIQUE("userId"),
	CONSTRAINT "review_digest_hour_check" CHECK ("open_review_duck_review_digest"."hour" between 0 and 23)
);
--> statement-breakpoint
CREATE INDEX "review_digest_workspace_idx" ON "open_review_duck_review_digest" USING btree ("workspaceId");
--> statement-breakpoint
ALTER TABLE "open_review_duck_review_digest" ADD CONSTRAINT "open_review_duck_review_digest_workspaceId_open_review_duck_workspace_id_fk" FOREIGN KEY ("workspaceId") REFERENCES "public"."open_review_duck_workspace"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "open_review_duck_review_digest" ADD CONSTRAINT "open_review_duck_review_digest_userId_open_review_duck_user_id_fk" FOREIGN KEY ("userId") REFERENCES "public"."open_review_duck_user"("id") ON DELETE cascade ON UPDATE no action;
