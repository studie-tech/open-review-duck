-- Foreign keys are emitted after every index because drizzle-kit orders
-- composite keys ahead of the unique indexes they reference, which
-- Postgres rejects with 42830 on a fresh database.
CREATE TABLE "open_review_duck_review_event" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"userId" text NOT NULL,
	"semanticHash" varchar(64) NOT NULL,
	"signedOffAt" timestamp with time zone NOT NULL,
	"durationSeconds" integer NOT NULL,
	"complexity" integer NOT NULL,
	"experience" integer NOT NULL,
	"carriedOver" boolean DEFAULT false NOT NULL,
	"invalidatedAt" timestamp with time zone
);
--> statement-breakpoint
CREATE UNIQUE INDEX "review_event_key_idx" ON "open_review_duck_review_event" USING btree ("userId","signedOffAt","semanticHash","durationSeconds");
--> statement-breakpoint
CREATE INDEX "review_event_active_idx" ON "open_review_duck_review_event" USING btree ("userId","signedOffAt","durationSeconds","experience") WHERE "open_review_duck_review_event"."invalidatedAt" is null and not "open_review_duck_review_event"."carriedOver";
--> statement-breakpoint
INSERT INTO "open_review_duck_review_event" ("userId", "semanticHash", "signedOffAt", "durationSeconds", "complexity", "experience")
SELECT DISTINCT ON (s."userId", s."signedOffAt", s."semanticHash", s."durationSeconds")
	s."userId", s."semanticHash", s."signedOffAt", s."durationSeconds", u."complexity",
	least(75, 5 + u."complexity" * 3 + round(least(s."durationSeconds", 600) / 30.0))::integer
FROM "open_review_duck_sign_off" s
INNER JOIN "open_review_duck_review_unit" u ON u."id" = s."unitId"
WHERE s."invalidatedAt" IS NULL
ORDER BY s."userId", s."signedOffAt", s."semanticHash", s."durationSeconds", u."createdAt"
ON CONFLICT DO NOTHING;
--> statement-breakpoint
INSERT INTO "open_review_duck_review_event" ("userId", "semanticHash", "signedOffAt", "durationSeconds", "complexity", "experience", "carriedOver")
SELECT r."id", '', now(), 0, 0, r."experiencePoints" - coalesce(sum(e."experience"), 0)::integer, true
FROM "open_review_duck_user" r
LEFT JOIN "open_review_duck_review_event" e ON e."userId" = r."id" AND e."invalidatedAt" IS NULL
GROUP BY r."id", r."experiencePoints"
HAVING r."experiencePoints" > coalesce(sum(e."experience"), 0)
ON CONFLICT DO NOTHING;
--> statement-breakpoint
ALTER TABLE "open_review_duck_review_event" ADD CONSTRAINT "open_review_duck_review_event_userId_open_review_duck_user_id_fk" FOREIGN KEY ("userId") REFERENCES "public"."open_review_duck_user"("id") ON DELETE cascade ON UPDATE no action;
