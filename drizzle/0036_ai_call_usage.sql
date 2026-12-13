-- What each item's decision and drafting calls took, on the row the answer already writes (src/answering/ai-calls.ts).
-- Expand-only: nullable columns with no default, so PostgreSQL changes the catalog only and rewrites, scans and backfills
-- no row; the code before this never reads them, and rows decided before it keep null (no call recorded).
ALTER TABLE "inbound_drafts" ADD COLUMN "decision_call_ms" integer;--> statement-breakpoint
ALTER TABLE "inbound_drafts" ADD COLUMN "decision_call_outcome" text;--> statement-breakpoint
ALTER TABLE "inbound_drafts" ADD COLUMN "draft_call_ms" integer;--> statement-breakpoint
ALTER TABLE "inbound_drafts" ADD COLUMN "draft_call_outcome" text;--> statement-breakpoint
ALTER TABLE "inbound_drafts" ADD COLUMN "draft_input_tokens" integer;--> statement-breakpoint
ALTER TABLE "inbound_drafts" ADD COLUMN "draft_output_tokens" integer;