-- Posts made outside the engine, stored as published jobs so that their
-- comments are read (src/outside-posts.ts, off unless OUTSIDE_POSTS is true).
-- Expand-only: every job there is keeps 'engine', which the code before this
-- also writes by default, so that code can be deployed again. That code
-- would count a 'platform' job in the daily limit of its day.
ALTER TABLE "jobs" ADD COLUMN "origin" text DEFAULT 'engine' NOT NULL;--> statement-breakpoint
CREATE INDEX "jobs_outside" ON "jobs" USING btree ("organization_id","publish_at") WHERE origin = 'platform';--> statement-breakpoint
ALTER TABLE "jobs" ADD CONSTRAINT "jobs_origin" CHECK (origin = 'engine' or (origin = 'platform' and state = 'published'));
