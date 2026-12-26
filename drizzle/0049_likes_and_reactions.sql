ALTER TABLE "direct_messages" ADD COLUMN "reaction" text;--> statement-breakpoint
ALTER TABLE "post_responses" ADD COLUMN "liked_at" timestamp with time zone;