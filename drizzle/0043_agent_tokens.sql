-- Foreign keys are emitted after every index because drizzle-kit orders
-- composite keys ahead of the unique indexes they reference, which
-- Postgres rejects with 42830 on a fresh database.
-- Adds the tokens a person's coding agents read their reviews with.
CREATE TABLE "open_review_duck_agent_token" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"userId" text NOT NULL,
	"label" varchar(160) NOT NULL,
	"tokenHash" varchar(64) NOT NULL,
	"lastUsedAt" timestamp with time zone,
	"createdAt" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "open_review_duck_agent_token_tokenHash_unique" UNIQUE("tokenHash")
);
--> statement-breakpoint
CREATE INDEX "agent_token_user_idx" ON "open_review_duck_agent_token" USING btree ("userId","createdAt");
--> statement-breakpoint
ALTER TABLE "open_review_duck_agent_token" ADD CONSTRAINT "open_review_duck_agent_token_userId_open_review_duck_user_id_fk" FOREIGN KEY ("userId") REFERENCES "public"."open_review_duck_user"("id") ON DELETE cascade ON UPDATE no action;
