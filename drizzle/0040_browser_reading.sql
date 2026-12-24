CREATE TABLE "browser_pacing" (
	"browser_account_id" uuid PRIMARY KEY NOT NULL,
	"organization_id" text NOT NULL,
	"day" date NOT NULL,
	"reads" integer DEFAULT 0 NOT NULL,
	"next_read_at" timestamp with time zone,
	"blocked_until" timestamp with time zone,
	"blocked_count" integer DEFAULT 0 NOT NULL,
	"problem" text,
	"problem_at" timestamp with time zone,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "browser_pacing_problem" CHECK (problem in ('challenge', 'signed_out', 'rate_limited', 'layout_changed', 'runner_outdated')),
	CONSTRAINT "browser_pacing_counts" CHECK (reads >= 0 and blocked_count >= 0)
);
--> statement-breakpoint
ALTER TABLE "conversations" DROP CONSTRAINT "conversations_platform";--> statement-breakpoint
ALTER TABLE "browser_pacing" ADD CONSTRAINT "browser_pacing_browser_account_id_browser_accounts_id_fk" FOREIGN KEY ("browser_account_id") REFERENCES "public"."browser_accounts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "browser_pacing_organization" ON "browser_pacing" USING btree ("organization_id");--> statement-breakpoint
ALTER TABLE "conversations" ADD CONSTRAINT "conversations_platform" CHECK (platform in ('messenger', 'instagram', 'whatsapp', 'tiktok', 'linkedin', 'threads', 'pinterest', 'reddit'));--> statement-breakpoint
DO $$
DECLARE
  migrator_role text := nullif(current_setting('openagency.migrator_role', true), '');
  runtime_role text := nullif(current_setting('openagency.runtime_role', true), '');
  backup_role text := nullif(current_setting('openagency.backup_role', true), '');
  target text;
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
  FOREACH target IN ARRAY ARRAY['browser_pacing'] LOOP
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON public.%I TO %I', target, runtime_role);
    IF backup_role IS NOT NULL THEN
      EXECUTE format('GRANT SELECT ON public.%I TO %I', target, backup_role);
    END IF;
  END LOOP;
END
$$;
