-- Finished steps of one inbound turn, keyed by that inbound message.
-- A timed-out retry reuses a completed find, search, or context read.
-- The payload is encrypted family data (rule #1). The step key is a name,
-- never the parent's words.
--
-- Additive (rule #9). Reversible: DROP TABLE IF EXISTS channel_turn_checkpoints;
CREATE TABLE IF NOT EXISTS "channel_turn_checkpoints" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"family_id" uuid NOT NULL REFERENCES "families"("id") ON DELETE cascade,
	"channel_message_id" uuid NOT NULL,
	"step_key" text NOT NULL,
	"payload_ciphertext" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "channel_turn_checkpoints_message_step_uniq" ON "channel_turn_checkpoints" USING btree ("channel_message_id","step_key");
--> statement-breakpoint
ALTER TABLE "channel_turn_checkpoints" ENABLE ROW LEVEL SECURITY;
