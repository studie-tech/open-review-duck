-- Foreign keys are emitted after every index because drizzle-kit orders
-- composite keys ahead of the unique indexes they reference, which
-- Postgres rejects with 42830 on a fresh database.
CREATE TABLE "open_review_duck_review_snapshot_dependency_graph" (
	"snapshotId" uuid PRIMARY KEY NOT NULL,
	"unitCount" integer NOT NULL,
	"edgeCount" integer NOT NULL,
	"graph" bytea NOT NULL,
	"createdAt" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "open_review_duck_review_snapshot_dependency_graph" ALTER COLUMN "graph" SET STORAGE EXTERNAL;
--> statement-breakpoint
ALTER TABLE "open_review_duck_review_snapshot_dependency_graph" ADD CONSTRAINT "open_review_duck_review_snapshot_dependency_graph_snapshotId_open_review_duck_review_snapshot_id_fk" FOREIGN KEY ("snapshotId") REFERENCES "public"."open_review_duck_review_snapshot"("id") ON DELETE cascade ON UPDATE no action;
