-- Foreign keys are emitted after every index because drizzle-kit orders
-- composite keys ahead of the unique indexes they reference, which
-- Postgres rejects with 42830 on a fresh database.
CREATE TABLE "open_review_duck_review_unit_version" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"pullRequestId" uuid NOT NULL,
	"payloadDigest" "bytea" NOT NULL,
	"analysisVersion" integer NOT NULL,
	"stableKey" text NOT NULL,
	"path" text NOT NULL,
	"language" varchar(32) NOT NULL,
	"kind" "symbol_kind" NOT NULL,
	"name" text NOT NULL,
	"signature" text,
	"startLine" integer NOT NULL,
	"endLine" integer NOT NULL,
	"startByte" integer NOT NULL,
	"endByte" integer NOT NULL,
	"previousStartByte" integer,
	"previousEndByte" integer,
	"relatedRanges" jsonb,
	"contentHash" varchar(64) NOT NULL,
	"semanticHash" varchar(64) NOT NULL,
	"changeType" "source_change_type" NOT NULL,
	"complexity" integer NOT NULL,
	"changedLineCount" integer NOT NULL,
	"currentBlobId" uuid,
	"previousBlobId" uuid,
	"createdAt" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "open_review_duck_ai_job" ADD COLUMN "unitVersionId" uuid;
--> statement-breakpoint
ALTER TABLE "open_review_duck_ai_review_finding" ADD COLUMN "unitVersionId" uuid;
--> statement-breakpoint
ALTER TABLE "open_review_duck_review_comment" ADD COLUMN "pullRequestId" uuid;
--> statement-breakpoint
ALTER TABLE "open_review_duck_review_comment" ADD COLUMN "path" text;
--> statement-breakpoint
ALTER TABLE "open_review_duck_review_comment" ADD COLUMN "unitVersionId" uuid;
--> statement-breakpoint
ALTER TABLE "open_review_duck_review_concept_layout" ADD COLUMN "baseLayoutId" uuid;
--> statement-breakpoint
ALTER TABLE "open_review_duck_review_concept" ADD COLUMN "memberUnitIds" uuid[];
--> statement-breakpoint
ALTER TABLE "open_review_duck_review_snapshot" ADD COLUMN "unitStorage" smallint DEFAULT 1 NOT NULL;
--> statement-breakpoint
ALTER TABLE "open_review_duck_review_snapshot" ADD COLUMN "reviewableUnitCount" integer;
--> statement-breakpoint
ALTER TABLE "open_review_duck_review_snapshot" ADD COLUMN "changedUnitCount" integer;
--> statement-breakpoint
ALTER TABLE "open_review_duck_review_snapshot" ADD COLUMN "reviewableFileCount" integer;
--> statement-breakpoint
ALTER TABLE "open_review_duck_review_wait" ADD COLUMN "pullRequestId" uuid;
--> statement-breakpoint
ALTER TABLE "open_review_duck_review_wait" ADD COLUMN "stableKey" text;
--> statement-breakpoint
ALTER TABLE "open_review_duck_review_wait" ADD COLUMN "contentHash" varchar(64);
--> statement-breakpoint
ALTER TABLE "open_review_duck_sign_off" ADD COLUMN "pullRequestId" uuid;
--> statement-breakpoint
ALTER TABLE "open_review_duck_sign_off" ADD COLUMN "stableKey" text;
--> statement-breakpoint
ALTER TABLE "open_review_duck_sign_off" ADD COLUMN "unitVersionId" uuid;
--> statement-breakpoint
ALTER TABLE "open_review_duck_snapshot_file" ADD COLUMN "unitIds" uuid[];
--> statement-breakpoint
ALTER TABLE "open_review_duck_snapshot_file" ADD COLUMN "unitReviewOrders" integer[];
--> statement-breakpoint
ALTER TABLE "open_review_duck_snapshot_file" ADD COLUMN "unitDepths" integer[];
--> statement-breakpoint
ALTER TABLE "open_review_duck_snapshot_file" ADD COLUMN "unitFlags" smallint[];
--> statement-breakpoint
CREATE UNIQUE INDEX "review_unit_version_digest_idx" ON "open_review_duck_review_unit_version" USING btree ("pullRequestId","payloadDigest");
--> statement-breakpoint
CREATE INDEX "review_unit_version_review_key_idx" ON "open_review_duck_review_unit_version" USING btree ("pullRequestId","stableKey","semanticHash") INCLUDE ("id","contentHash");
--> statement-breakpoint
CREATE INDEX "review_unit_version_name_idx" ON "open_review_duck_review_unit_version" USING btree ("pullRequestId","name") WHERE "open_review_duck_review_unit_version"."kind" not in ('file', 'module', 'binary');
--> statement-breakpoint
-- Constraints on tables that already hold rows are added NOT VALID, so
-- Postgres records them without scanning those rows and enforces them on
-- every row written afterwards.
ALTER TABLE "open_review_duck_snapshot_file" ADD CONSTRAINT "snapshot_file_unit_arrays_check" CHECK (cardinality("open_review_duck_snapshot_file"."unitIds") = cardinality("open_review_duck_snapshot_file"."unitReviewOrders") and cardinality("open_review_duck_snapshot_file"."unitIds") = cardinality("open_review_duck_snapshot_file"."unitDepths") and cardinality("open_review_duck_snapshot_file"."unitIds") = cardinality("open_review_duck_snapshot_file"."unitFlags")) NOT VALID;
--> statement-breakpoint
ALTER TABLE "open_review_duck_review_unit_version" ADD CONSTRAINT "open_review_duck_review_unit_version_pullRequestId_open_review_duck_pull_request_id_fk" FOREIGN KEY ("pullRequestId") REFERENCES "public"."open_review_duck_pull_request"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "open_review_duck_ai_job" ADD CONSTRAINT "ai_job_unit_version_fk" FOREIGN KEY ("unitVersionId") REFERENCES "public"."open_review_duck_review_unit_version"("id") ON DELETE cascade ON UPDATE no action NOT VALID;
--> statement-breakpoint
ALTER TABLE "open_review_duck_ai_review_finding" ADD CONSTRAINT "ai_review_finding_unit_version_fk" FOREIGN KEY ("unitVersionId") REFERENCES "public"."open_review_duck_review_unit_version"("id") ON DELETE set null ON UPDATE no action NOT VALID;
--> statement-breakpoint
ALTER TABLE "open_review_duck_review_comment" ADD CONSTRAINT "review_comment_pull_request_fk" FOREIGN KEY ("pullRequestId") REFERENCES "public"."open_review_duck_pull_request"("id") ON DELETE cascade ON UPDATE no action NOT VALID;
--> statement-breakpoint
ALTER TABLE "open_review_duck_review_comment" ADD CONSTRAINT "review_comment_unit_version_fk" FOREIGN KEY ("unitVersionId") REFERENCES "public"."open_review_duck_review_unit_version"("id") ON DELETE set null ON UPDATE no action NOT VALID;
--> statement-breakpoint
ALTER TABLE "open_review_duck_review_concept_layout" ADD CONSTRAINT "review_concept_layout_base_fk" FOREIGN KEY ("baseLayoutId") REFERENCES "public"."open_review_duck_review_concept_layout"("id") ON DELETE cascade ON UPDATE no action NOT VALID;
--> statement-breakpoint
ALTER TABLE "open_review_duck_review_wait" ADD CONSTRAINT "review_wait_pull_request_fk" FOREIGN KEY ("pullRequestId") REFERENCES "public"."open_review_duck_pull_request"("id") ON DELETE cascade ON UPDATE no action NOT VALID;
--> statement-breakpoint
ALTER TABLE "open_review_duck_sign_off" ADD CONSTRAINT "sign_off_pull_request_fk" FOREIGN KEY ("pullRequestId") REFERENCES "public"."open_review_duck_pull_request"("id") ON DELETE cascade ON UPDATE no action NOT VALID;
