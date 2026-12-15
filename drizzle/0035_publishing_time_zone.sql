-- The time zone a tenant's daily limit counts in; null means Europe/Rome.
-- Expand-only: the code before this never reads the column.
ALTER TABLE "publishing_controls" ADD COLUMN "time_zone" text;
