-- VIL-945: the Linq webhook body, encrypted, so the door can ack before the
-- intake turn. event_id is Linq's id. A retry of the same delivery inserts
-- nothing. The body is the parent's message and is nulled when the turn
-- finishes. sender_phone_hash is a blind index, never the number.
--
-- Additive (rule #9). Re-runnable: IF NOT EXISTS throughout. Reversible:
--   DROP TABLE IF EXISTS linq_inbound_events;
CREATE TABLE IF NOT EXISTS "linq_inbound_events" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"event_id" text NOT NULL,
	"provider_message_id" text,
	"sender_phone_hash" text,
	"body_encrypted" text,
	"enqueued_at" timestamp with time zone,
	"attempted_at" timestamp with time zone,
	"finished_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "linq_inbound_events_event_id_unique" UNIQUE("event_id")
);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "linq_inbound_events_provider_msg_idx" ON "linq_inbound_events" ("provider_message_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "linq_inbound_events_unqueued_idx" ON "linq_inbound_events" ("created_at") WHERE "enqueued_at" IS NULL;--> statement-breakpoint
ALTER TABLE "linq_inbound_events" ENABLE ROW LEVEL SECURITY;
