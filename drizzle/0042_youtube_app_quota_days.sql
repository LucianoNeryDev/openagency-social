-- YouTube's daily read share, counted per provider app as well as per Pacific
-- day (src/budget.ts), so one app's reads cannot use up another's.
-- Expand-only: a new table, which the code before this never reads, so that
-- code can be deployed again; "youtube_quota_days" stays for it and is no
-- longer written. No backfill: on the day of the release each app's count
-- starts from zero, on top of the at most 2,500 units already counted there,
-- within the project's 10,000.
CREATE TABLE "youtube_app_quota_days" (
	"day" date NOT NULL,
	"provider_app_id" text,
	"units" integer DEFAULT 0 NOT NULL,
	CONSTRAINT "youtube_app_quota_days_app_day" UNIQUE NULLS NOT DISTINCT("provider_app_id","day")
);
--> statement-breakpoint
ALTER TABLE "youtube_app_quota_days" ADD CONSTRAINT "youtube_app_quota_days_provider_app_id_provider_apps_id_fk" FOREIGN KEY ("provider_app_id") REFERENCES "public"."provider_apps"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
-- Same role checks as 0001_runtime_grants.sql. Erasing a tenant deletes the
-- rows of the provider apps it owns, so the runtime role gets DELETE too.
DO $$
DECLARE
  migrator_role text := nullif(current_setting('openagency.migrator_role', true), '');
  runtime_role text := nullif(current_setting('openagency.runtime_role', true), '');
  backup_role text := nullif(current_setting('openagency.backup_role', true), '');
BEGIN
  IF migrator_role IS NULL THEN
    RAISE EXCEPTION 'database setting openagency.migrator_role is not set'
      USING HINT = 'As a superuser: ALTER DATABASE <database> SET openagency.migrator_role = ''<role>''; see docs/deploy.md';
  END IF;
  IF current_user::text <> migrator_role THEN
    RAISE EXCEPTION 'migrations run as % (openagency.migrator_role), not as %', migrator_role, current_user;
  END IF;
  IF runtime_role IS NULL THEN
    RAISE EXCEPTION 'database setting openagency.runtime_role is not set'
      USING HINT = 'As a superuser: ALTER DATABASE <database> SET openagency.runtime_role = ''<role>''; see docs/deploy.md';
  END IF;
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = runtime_role) THEN
    RAISE EXCEPTION 'runtime role % (openagency.runtime_role) does not exist', runtime_role;
  END IF;
  IF backup_role IS NOT NULL AND NOT EXISTS (SELECT FROM pg_roles WHERE rolname = backup_role) THEN
    RAISE EXCEPTION 'backup role % (openagency.backup_role) does not exist', backup_role;
  END IF;
  EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON public.youtube_app_quota_days TO %I', runtime_role);
  IF backup_role IS NOT NULL THEN
    EXECUTE format('GRANT SELECT ON public.youtube_app_quota_days TO %I', backup_role);
  END IF;
END
$$;
