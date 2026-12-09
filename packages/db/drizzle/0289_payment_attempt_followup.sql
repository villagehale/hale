-- The nudge repeats the parent-facing /l link, and a paid row is not finished
-- until the booking and the confirmation text both exist. pay_url is that
-- /l link, never the live view. city and day_time are the class facts the
-- first text says. paid_told_at stays null until the confirmation goes out,
-- so the poller can retry. paid_booking names a deliberate skip.
--
-- Additive (rule #9). Re-runnable: ADD COLUMN IF NOT EXISTS, and the checks
-- sit inside a duplicate-object guard.
ALTER TABLE "payment_attempts" ADD COLUMN IF NOT EXISTS "pay_url" text;--> statement-breakpoint
ALTER TABLE "payment_attempts" ADD COLUMN IF NOT EXISTS "city" text;--> statement-breakpoint
ALTER TABLE "payment_attempts" ADD COLUMN IF NOT EXISTS "day_time" text;--> statement-breakpoint
ALTER TABLE "payment_attempts" ADD COLUMN IF NOT EXISTS "paid_told_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "payment_attempts" ADD COLUMN IF NOT EXISTS "paid_finish_tries" smallint NOT NULL DEFAULT 0;--> statement-breakpoint
ALTER TABLE "payment_attempts" ADD COLUMN IF NOT EXISTS "paid_paged_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "payment_attempts" ADD COLUMN IF NOT EXISTS "paid_booking" text;--> statement-breakpoint
DO $$ BEGIN
  ALTER TABLE "payment_attempts" ADD CONSTRAINT "payment_attempts_paid_booking_chk" CHECK (
    "paid_booking" IS NULL OR "paid_booking" IN ('teen', 'no_session')
  );
EXCEPTION WHEN duplicate_object THEN null;
END $$;--> statement-breakpoint
DO $$ BEGIN
  ALTER TABLE "payment_attempts" ADD CONSTRAINT "payment_attempts_paid_finish_tries_chk" CHECK (
    "paid_finish_tries" >= 0
  );
EXCEPTION WHEN duplicate_object THEN null;
END $$;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "payment_attempts_paid_finish_idx"
  ON "payment_attempts" ("paid_at")
  WHERE "status" = 'paid' AND "paid_told_at" IS NULL;
