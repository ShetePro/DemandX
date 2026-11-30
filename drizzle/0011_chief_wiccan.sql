DROP INDEX "case_ideas_slug_key";--> statement-breakpoint
ALTER TABLE "case_ideas" ADD COLUMN "source" text DEFAULT 'starterstory' NOT NULL;--> statement-breakpoint
ALTER TABLE "case_studies" ADD COLUMN "source" text DEFAULT 'starterstory' NOT NULL;--> statement-breakpoint
ALTER TABLE "case_studies" ADD COLUMN "founders" integer;--> statement-breakpoint
ALTER TABLE "case_studies" ADD COLUMN "customers" integer;--> statement-breakpoint
ALTER TABLE "case_studies" ADD COLUMN "alternatives" text[];--> statement-breakpoint
ALTER TABLE "case_studies" ADD COLUMN "channels" text[];--> statement-breakpoint
CREATE UNIQUE INDEX "case_ideas_source_slug_key" ON "case_ideas" USING btree ("source","slug");--> statement-breakpoint
CREATE INDEX "case_studies_source_idx" ON "case_studies" USING btree ("source");