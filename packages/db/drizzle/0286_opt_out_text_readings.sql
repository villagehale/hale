-- A previous opt-out reading of the same words, keyed by the hash of the text,
-- the language, and the region. The words themselves are not stored. A later
-- text with the same hash is one primary-key read instead of another model call.
-- The confirmation, when there is one, is ciphertext.
--
-- Additive (rule #9). Reversible: DROP TABLE IF EXISTS opt_out_text_readings;
CREATE TABLE IF NOT EXISTS "opt_out_text_readings" (
  "text_hash" text PRIMARY KEY,
  "intent" text NOT NULL,
  "language" text,
  "situation" text,
  "who" text,
  "confirmation_encrypted" text,
  "read_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "opt_out_text_readings_intent_chk" CHECK (
    "intent" IN (
      'stop',
      'start',
      'crisis_emergency',
      'crisis_mental',
      'identity',
      'leave_group',
      'none'
    )
  )
);
ALTER TABLE "opt_out_text_readings" ENABLE ROW LEVEL SECURITY;
