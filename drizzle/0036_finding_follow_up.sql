-- Foreign keys are emitted after every index because drizzle-kit orders
-- composite keys ahead of the unique indexes they reference, which
-- Postgres rejects with 42830 on a fresh database.
-- Records what a later review made of the findings of an earlier one. Every
-- column is nullable or has a constant default, so no table is rewritten, and
-- both indexes start out empty, but each statement needs a brief lock; one not
-- granted within ten seconds fails the migration rather than queueing every
-- reader behind it.
SET LOCAL lock_timeout = '10s';
--> statement-breakpoint
CREATE TYPE "public"."finding_follow_up" AS ENUM('open', 'addressed', 'outdated');
--> statement-breakpoint
ALTER TABLE "open_review_duck_ai_review_finding" ADD COLUMN "reportedBefore" boolean DEFAULT false NOT NULL;
--> statement-breakpoint
ALTER TABLE "open_review_duck_ai_review_finding" ADD COLUMN "commentId" uuid;
--> statement-breakpoint
ALTER TABLE "open_review_duck_ai_review_finding" ADD COLUMN "followUp" "finding_follow_up";
--> statement-breakpoint
ALTER TABLE "open_review_duck_ai_review_finding" ADD COLUMN "followUpJobId" uuid;
--> statement-breakpoint
CREATE INDEX "ai_review_finding_follow_up_idx" ON "open_review_duck_ai_review_finding" USING btree ("followUpJobId") WHERE "open_review_duck_ai_review_finding"."followUpJobId" is not null;
--> statement-breakpoint
CREATE INDEX "ai_review_finding_comment_idx" ON "open_review_duck_ai_review_finding" USING btree ("commentId") WHERE "open_review_duck_ai_review_finding"."commentId" is not null;
--> statement-breakpoint
ALTER TABLE "open_review_duck_ai_review_finding" ADD CONSTRAINT "ai_review_finding_follow_up_fk" FOREIGN KEY ("followUpJobId") REFERENCES "public"."open_review_duck_ai_job"("id") ON DELETE set null ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "open_review_duck_ai_review_finding" ADD CONSTRAINT "ai_review_finding_comment_fk" FOREIGN KEY ("commentId") REFERENCES "public"."open_review_duck_review_comment"("id") ON DELETE set null ON UPDATE no action;
