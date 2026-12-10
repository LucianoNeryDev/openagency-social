ALTER TABLE "inbound_drafts" ADD COLUMN "received_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "inbound_drafts" ADD COLUMN "received_at_source" text;--> statement-breakpoint
ALTER TABLE "inbound_drafts" ADD CONSTRAINT "inbound_drafts_received_at" CHECK ((received_at is null) = (received_at_source is null));--> statement-breakpoint
ALTER TABLE "inbound_drafts" ADD CONSTRAINT "inbound_drafts_received_at_source" CHECK (received_at_source in ('platform', 'fetched'));