-- How many times YouTube's daily share held a job back until it starts over,
-- counted apart from its attempts and capped (src/jobs/worker.ts).
-- Expand-only: a column with a default, which the code before this never
-- reads; the table's grants cover it.
ALTER TABLE "jobs" ADD COLUMN "share_deferrals" integer DEFAULT 0 NOT NULL;
