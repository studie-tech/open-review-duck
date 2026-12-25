-- Foreign keys are emitted after every index because drizzle-kit orders
-- composite keys ahead of the unique indexes they reference, which
-- Postgres rejects with 42830 on a fresh database.
ALTER TABLE "open_review_duck_ai_review_finding" ADD COLUMN "earlierFindingId" varchar(64);
--> statement-breakpoint
CREATE INDEX "ai_review_finding_earlier_idx" ON "open_review_duck_ai_review_finding" USING btree ("earlierFindingId") WHERE "open_review_duck_ai_review_finding"."earlierFindingId" is not null;
--> statement-breakpoint
ALTER TABLE "open_review_duck_ai_review_finding" ADD CONSTRAINT "ai_review_finding_earlier_fk" FOREIGN KEY ("earlierFindingId") REFERENCES "public"."open_review_duck_ai_review_finding"("id") ON DELETE set null ON UPDATE no action;
