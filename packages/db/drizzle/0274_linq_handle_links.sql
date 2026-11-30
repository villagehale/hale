-- VIL-777 · one row per 1:1 iMessage sender that is an Apple ID email and not a phone
-- number: that it wrote, whether it was asked for a number, and whether it said stop and
-- was told so. The handle is kept only as its blind index. No email, phone number, name,
-- message text, chat id, user or family id (rule #1). A pending row is deleted a day after
-- its last text and a stopped one a year after the stop, whatever the flag says.
-- Additive (rule #9). New table only. Re-runnable. Reversible:
--   DROP TABLE IF EXISTS linq_handle_links;

CREATE TABLE IF NOT EXISTS "linq_handle_links" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"handle_hash" text NOT NULL,
	"state" text DEFAULT 'pending' NOT NULL,
	"last_inbound_at" timestamp with time zone NOT NULL,
	"ask_sent_at" timestamp with time zone,
	"owed_provider_id" text,
	"owed_claimed_at" timestamp with time zone,
	"state_said_at" timestamp with time zone,
	"stop_confirmed_at" timestamp with time zone,
	CONSTRAINT "linq_handle_links_state_check" CHECK ("state" IN ('pending', 'stopped'))
);--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "linq_handle_links_handle_uniq" ON "linq_handle_links" USING btree ("handle_hash");--> statement-breakpoint
ALTER TABLE "linq_handle_links" ENABLE ROW LEVEL SECURITY;
