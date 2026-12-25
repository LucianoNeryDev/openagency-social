ALTER TABLE "outgoing_messages" DROP CONSTRAINT "outgoing_messages_text_length";--> statement-breakpoint
ALTER TABLE "outgoing_messages" ADD COLUMN "media_id" uuid;--> statement-breakpoint
CREATE INDEX "outgoing_messages_media" ON "outgoing_messages" USING btree ("media_id") WHERE media_id is not null;--> statement-breakpoint
ALTER TABLE "outgoing_messages" ADD CONSTRAINT "outgoing_messages_text_length" CHECK (case when media_id is null then char_length(text) between 1 and 5000 else text = '' and draft_id is null end);