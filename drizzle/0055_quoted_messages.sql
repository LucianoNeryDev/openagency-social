ALTER TABLE "direct_messages" ADD COLUMN "reply_to_external_id" text;--> statement-breakpoint
ALTER TABLE "outgoing_messages" ADD COLUMN "reply_to_id" uuid;--> statement-breakpoint
ALTER TABLE "outgoing_messages" ADD COLUMN "reply_to_external_id" text;--> statement-breakpoint
ALTER TABLE "direct_messages" ADD CONSTRAINT "direct_messages_reply_to_length" CHECK (char_length(reply_to_external_id) <= 400);--> statement-breakpoint
ALTER TABLE "outgoing_messages" ADD CONSTRAINT "outgoing_messages_reply_to" CHECK ((reply_to_id is null) = (reply_to_external_id is null) and (reply_to_id is null or (media_id is null and draft_id is null)));