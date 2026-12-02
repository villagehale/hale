-- A texted connect link names the family it was minted for, when the code sent to that
-- parent's own number was typed for it, and the Google consent that waits for their word in
-- their own thread. Additive only (rule #9): every column is nullable, so a link minted
-- before this migration stays readable until it expires.
ALTER TABLE "channel_signin_tokens"
  ADD COLUMN IF NOT EXISTS "family_id" uuid;
--> statement-breakpoint
ALTER TABLE "channel_signin_tokens"
  ADD COLUMN IF NOT EXISTS "confirmed_at" timestamp with time zone,
  ADD COLUMN IF NOT EXISTS "held_code_encrypted" text,
  ADD COLUMN IF NOT EXISTS "held_provider" text,
  ADD COLUMN IF NOT EXISTS "held_at" timestamp with time zone,
  ADD COLUMN IF NOT EXISTS "held_ask_id" uuid,
  ADD COLUMN IF NOT EXISTS "held_ask_encrypted" text,
  ADD COLUMN IF NOT EXISTS "held_reply_id" text;
--> statement-breakpoint
DO $$ BEGIN
  ALTER TABLE "channel_signin_tokens" ADD CONSTRAINT "channel_signin_tokens_family_id_families_id_fk" FOREIGN KEY ("family_id") REFERENCES "public"."families"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION
  WHEN duplicate_object OR duplicate_table THEN null;
END $$;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "channel_signin_tokens_family_idx" ON "channel_signin_tokens" ("family_id");
