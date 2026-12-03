-- VIL-927 · the iMessage ask a yes has to match.
--
-- A like or love tapback approves only the outbound Linq message stored here, and only
-- for the session and price that message showed. A later price or session clears the
-- yes and these ids. reply_by is when silence stops counting; reminder_at is the one
-- reminder. Nothing here is a person, a message body, or a link.
--
-- Additive (rule #9). Re-runnable: IF NOT EXISTS. Reversible:
--   DROP INDEX IF EXISTS authorized_signup_offers_ask_messages_idx;
--   ALTER TABLE authorized_signup_offers
--     DROP COLUMN IF EXISTS ask_provider_message_ids,
--     DROP COLUMN IF EXISTS proposed_session_id,
--     DROP COLUMN IF EXISTS shown_price_cents,
--     DROP COLUMN IF EXISTS reply_by,
--     DROP COLUMN IF EXISTS reminder_at,
--     DROP COLUMN IF EXISTS reminded_at,
--     DROP COLUMN IF EXISTS authorizing_parent_user_id,
--     DROP COLUMN IF EXISTS asked_in_group;
ALTER TABLE "authorized_signup_offers" ADD COLUMN IF NOT EXISTS "ask_provider_message_ids" text[] NOT NULL DEFAULT '{}';
ALTER TABLE "authorized_signup_offers" ADD COLUMN IF NOT EXISTS "proposed_session_id" text;
ALTER TABLE "authorized_signup_offers" ADD COLUMN IF NOT EXISTS "shown_price_cents" integer;
ALTER TABLE "authorized_signup_offers" ADD COLUMN IF NOT EXISTS "reply_by" timestamp with time zone;
ALTER TABLE "authorized_signup_offers" ADD COLUMN IF NOT EXISTS "reminder_at" timestamp with time zone;
ALTER TABLE "authorized_signup_offers" ADD COLUMN IF NOT EXISTS "reminded_at" timestamp with time zone;
ALTER TABLE "authorized_signup_offers" ADD COLUMN IF NOT EXISTS "authorizing_parent_user_id" uuid REFERENCES "users"("id") ON DELETE SET NULL;
ALTER TABLE "authorized_signup_offers" ADD COLUMN IF NOT EXISTS "asked_in_group" boolean NOT NULL DEFAULT false;
CREATE INDEX IF NOT EXISTS "authorized_signup_offers_ask_messages_idx" ON "authorized_signup_offers" USING gin ("ask_provider_message_ids");
