-- INBOUND only: signup already took this text. A claimed field answer can send
-- nothing, and a later replay must not read those words as an onboarding answer.
-- Additive (rule #9). Re-runnable: add the column if missing.
ALTER TABLE "channel_messages" ADD COLUMN IF NOT EXISTS "signup_consumed_at" timestamp with time zone;
