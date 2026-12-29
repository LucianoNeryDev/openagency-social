-- Telegram channels: a bot is told each post and comment once, so the engine keeps what it needs of them.
CREATE TABLE "telegram_comments" (
	"channel_id" uuid NOT NULL,
	"external_id" text NOT NULL,
	"organization_id" text NOT NULL,
	"post_message_id" bigint NOT NULL,
	"parent_external_id" text,
	"author_name" text,
	"author_handle" text,
	"text" text NOT NULL,
	"url" text,
	"from_channel" boolean NOT NULL,
	"published_at" timestamp with time zone NOT NULL,
	CONSTRAINT "telegram_comments_channel_id_external_id_pk" PRIMARY KEY("channel_id","external_id")
);
--> statement-breakpoint
CREATE TABLE "telegram_posts" (
	"channel_id" uuid NOT NULL,
	"message_id" bigint NOT NULL,
	"organization_id" text NOT NULL,
	"media_group_id" text,
	"type" text NOT NULL,
	"text" text,
	"url" text NOT NULL,
	"published_at" timestamp with time zone NOT NULL,
	"group_chat_id" text,
	"group_message_id" bigint,
	"reactions" integer DEFAULT 0 NOT NULL,
	"poll_id" text,
	"poll" jsonb,
	CONSTRAINT "telegram_posts_channel_id_message_id_pk" PRIMARY KEY("channel_id","message_id")
);
--> statement-breakpoint
ALTER TABLE "channels" DROP CONSTRAINT "channels_platform";--> statement-breakpoint
ALTER TABLE "channels" DROP CONSTRAINT "channels_kind";--> statement-breakpoint
ALTER TABLE "conversations" DROP CONSTRAINT "conversations_platform";--> statement-breakpoint
ALTER TABLE "provider_apps" DROP CONSTRAINT "provider_apps_platform";--> statement-breakpoint
ALTER TABLE "telegram_comments" ADD CONSTRAINT "telegram_comments_channel_id_channels_id_fk" FOREIGN KEY ("channel_id") REFERENCES "public"."channels"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "telegram_posts" ADD CONSTRAINT "telegram_posts_channel_id_channels_id_fk" FOREIGN KEY ("channel_id") REFERENCES "public"."channels"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "telegram_comments_post" ON "telegram_comments" USING btree ("channel_id","post_message_id","published_at");--> statement-breakpoint
CREATE INDEX "telegram_comments_organization" ON "telegram_comments" USING btree ("organization_id");--> statement-breakpoint
CREATE INDEX "telegram_comments_published" ON "telegram_comments" USING btree ("published_at");--> statement-breakpoint
CREATE UNIQUE INDEX "telegram_posts_thread" ON "telegram_posts" USING btree ("channel_id","group_chat_id","group_message_id");--> statement-breakpoint
CREATE INDEX "telegram_posts_poll" ON "telegram_posts" USING btree ("channel_id","poll_id") WHERE poll_id is not null;--> statement-breakpoint
CREATE INDEX "telegram_posts_organization" ON "telegram_posts" USING btree ("organization_id");--> statement-breakpoint
CREATE INDEX "telegram_posts_published" ON "telegram_posts" USING btree ("published_at");--> statement-breakpoint
CREATE UNIQUE INDEX "channels_telegram_bot" ON "channels" USING btree ("parent_external_id") WHERE kind = 'telegram_channel' and status <> 'disabled';--> statement-breakpoint
ALTER TABLE "channels" ADD CONSTRAINT "channels_platform" CHECK (platform in ('meta', 'tiktok', 'youtube', 'instagram', 'x', 'linkedin', 'threads', 'pinterest', 'reddit', 'whatsapp', 'bluesky', 'google_business', 'telegram'));--> statement-breakpoint
ALTER TABLE "channels" ADD CONSTRAINT "channels_kind" CHECK (kind in ('facebook_page', 'instagram_account', 'tiktok_account', 'youtube_channel', 'x_account', 'linkedin_profile', 'linkedin_page', 'threads_account', 'pinterest_account', 'reddit_account', 'whatsapp_number', 'whatsapp_linked', 'threads_profile', 'linkedin_member', 'bluesky_account', 'tiktok_display', 'google_location', 'telegram_channel'));--> statement-breakpoint
ALTER TABLE "conversations" ADD CONSTRAINT "conversations_platform" CHECK (platform in ('messenger', 'instagram', 'whatsapp', 'tiktok', 'linkedin', 'threads', 'pinterest', 'reddit', 'bluesky', 'telegram'));--> statement-breakpoint
ALTER TABLE "provider_apps" ADD CONSTRAINT "provider_apps_platform" CHECK (platform in ('meta', 'tiktok', 'youtube', 'instagram', 'x', 'linkedin', 'threads', 'pinterest', 'reddit', 'whatsapp', 'bluesky', 'google_business', 'telegram'));--> statement-breakpoint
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
  EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON public.telegram_posts, public.telegram_comments TO %I', runtime_role);
  IF backup_role IS NOT NULL THEN
    EXECUTE format('GRANT SELECT ON public.telegram_posts, public.telegram_comments TO %I', backup_role);
  END IF;
END
$$;
