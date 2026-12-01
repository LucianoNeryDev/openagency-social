ALTER TABLE "jobs" ADD COLUMN "auto_reconcile_count" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "jobs" ADD COLUMN "auto_reconcile_at" timestamp with time zone;--> statement-breakpoint
CREATE INDEX "jobs_uncertain" ON "jobs" USING btree ("updated_at") WHERE state = 'uncertain';