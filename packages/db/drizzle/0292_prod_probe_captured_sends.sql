-- Production probe door. Replies, alerts, and digests to a fictional
-- +1 437-555 number are written here instead of being sent. A real number
-- is refused before insert. A failed write must not fall through to a provider.
-- Reversible:
--   DROP TABLE "prod_probe_captured_sends";
CREATE TABLE IF NOT EXISTS "prod_probe_captured_sends" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"to_e164" text NOT NULL,
	"body" text NOT NULL,
	"media_urls" jsonb,
	"decorations" jsonb,
	"provider_message_id" text NOT NULL,
	"captured_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "prod_probe_captured_sends_to_idx" ON "prod_probe_captured_sends" USING btree ("to_e164","captured_at");
--> statement-breakpoint
ALTER TABLE "prod_probe_captured_sends" ENABLE ROW LEVEL SECURITY;
