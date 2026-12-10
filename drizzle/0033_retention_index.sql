-- Retention (docs/deploy.md#retention): the hourly pass deletes settled jobs
-- JOBS_RETENTION_DAYS after their publishAt, the oldest first, 1 000 at a
-- time; this index serves that predicate. Expand-only: one index.
CREATE INDEX "jobs_settled_publish" ON "jobs" USING btree ("publish_at") WHERE state in ('published', 'failed', 'cancelled');