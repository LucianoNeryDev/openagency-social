-- Why and when a job failed, kept apart from `last_error` (which also carries
-- retryable codes and the `retries_exhausted:` prefix): the base failure code
-- and the instant the job ended failed. Expand-only: nullable columns the
-- code before this never reads; the table's grants cover them.
ALTER TABLE "jobs" ADD COLUMN "failure_code" text;--> statement-breakpoint
ALTER TABLE "jobs" ADD COLUMN "failed_at" timestamp with time zone;