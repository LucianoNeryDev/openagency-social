ALTER TABLE "channels" DROP CONSTRAINT "channels_platform";--> statement-breakpoint
ALTER TABLE "channels" DROP CONSTRAINT "channels_kind";--> statement-breakpoint
ALTER TABLE "mentions" DROP CONSTRAINT "mentions_kind";--> statement-breakpoint
ALTER TABLE "provider_apps" DROP CONSTRAINT "provider_apps_platform";--> statement-breakpoint
ALTER TABLE "mentions" ADD COLUMN "rating" integer;--> statement-breakpoint
ALTER TABLE "mentions" ADD COLUMN "answered_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "oauth_states" ADD COLUMN "account_ids" text[];--> statement-breakpoint
ALTER TABLE "oauth_states" ADD COLUMN "offered_accounts" jsonb;--> statement-breakpoint
ALTER TABLE "channels" ADD CONSTRAINT "channels_platform" CHECK (platform in ('meta', 'tiktok', 'youtube', 'instagram', 'x', 'linkedin', 'threads', 'pinterest', 'reddit', 'whatsapp', 'bluesky', 'google_business'));--> statement-breakpoint
ALTER TABLE "channels" ADD CONSTRAINT "channels_kind" CHECK (kind in ('facebook_page', 'instagram_account', 'tiktok_account', 'youtube_channel', 'x_account', 'linkedin_profile', 'linkedin_page', 'threads_account', 'pinterest_account', 'reddit_account', 'whatsapp_number', 'whatsapp_linked', 'threads_profile', 'linkedin_member', 'bluesky_account', 'tiktok_display', 'google_location'));--> statement-breakpoint
ALTER TABLE "mentions" ADD CONSTRAINT "mentions_rating" CHECK (rating between 1 and 5);--> statement-breakpoint
ALTER TABLE "mentions" ADD CONSTRAINT "mentions_kind" CHECK (kind in ('tag', 'mention', 'quote', 'review'));--> statement-breakpoint
ALTER TABLE "provider_apps" ADD CONSTRAINT "provider_apps_platform" CHECK (platform in ('meta', 'tiktok', 'youtube', 'instagram', 'x', 'linkedin', 'threads', 'pinterest', 'reddit', 'whatsapp', 'bluesky', 'google_business'));