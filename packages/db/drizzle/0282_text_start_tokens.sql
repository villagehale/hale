-- VIL-918: one opaque text-start token per click. The row joins a browser
-- distinct id to the phone that first texted the token. Only the SHA-256 of
-- the token is stored. No family exists yet, so there is no audit_log row.
-- Erasure deletes these rows with the intake session they resolved to.
--
-- Additive (rule #9). Re-runnable: IF NOT EXISTS throughout. Reversible:
--   DROP TABLE IF EXISTS text_start_tokens;
CREATE TABLE IF NOT EXISTS "text_start_tokens" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"token_hash" text NOT NULL,
	"distinct_id" text NOT NULL,
	"source_code" text,
	"expires_at" timestamp with time zone NOT NULL,
	"resolved_at" timestamp with time zone,
	"session_id" uuid REFERENCES "sms_intake_sessions"("id") ON DELETE SET NULL,
	"phone_hash" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "text_start_tokens_token_hash_unique" UNIQUE("token_hash")
);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "text_start_tokens_session_idx" ON "text_start_tokens" ("session_id");--> statement-breakpoint
ALTER TABLE "text_start_tokens" ENABLE ROW LEVEL SECURITY;
