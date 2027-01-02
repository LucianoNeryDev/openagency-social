CREATE TABLE "post_imports" (
	"channel_id" uuid PRIMARY KEY NOT NULL,
	"organization_id" text NOT NULL,
	"state" text DEFAULT 'queued' NOT NULL,
	"cursor" text,
	"listed" integer DEFAULT 0 NOT NULL,
	"added" integer DEFAULT 0 NOT NULL,
	"capped" boolean DEFAULT false NOT NULL,
	"requested_at" timestamp with time zone NOT NULL,
	"finished_at" timestamp with time zone,
	"next_attempt_at" timestamp with time zone NOT NULL,
	"failure_count" integer DEFAULT 0 NOT NULL,
	"last_error" text,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "post_imports_state" CHECK (state in ('queued', 'running', 'done', 'failed')),
	CONSTRAINT "post_imports_counts" CHECK (listed >= 0 and added >= 0 and failure_count >= 0)
);
--> statement-breakpoint
DROP INDEX "jobs_settled_publish";--> statement-breakpoint
ALTER TABLE "jobs" ADD COLUMN "totals_only" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "post_imports" ADD CONSTRAINT "post_imports_channel_id_channels_id_fk" FOREIGN KEY ("channel_id") REFERENCES "public"."channels"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "post_imports_due" ON "post_imports" USING btree ("next_attempt_at") WHERE state in ('queued', 'running');--> statement-breakpoint
CREATE INDEX "post_imports_organization" ON "post_imports" USING btree ("organization_id");--> statement-breakpoint
CREATE INDEX "jobs_totals_only" ON "jobs" USING btree ("channel_id") WHERE totals_only;--> statement-breakpoint
CREATE INDEX "jobs_settled_publish" ON "jobs" USING btree ("publish_at") WHERE state in ('published', 'failed', 'cancelled') and not totals_only;--> statement-breakpoint
ALTER TABLE "jobs" ADD CONSTRAINT "jobs_totals_only" CHECK (not totals_only or state = 'published');--> statement-breakpoint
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
  EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON public.post_imports TO %I', runtime_role);
  IF backup_role IS NOT NULL THEN
    EXECUTE format('GRANT SELECT ON public.post_imports TO %I', backup_role);
  END IF;
END
$$;
