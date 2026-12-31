-- Hold-expiry ask results on payment_attempts. Additive (rule #9): the check
-- grows, and no row is deleted. Re-runnable.
ALTER TABLE "payment_attempts" DROP CONSTRAINT IF EXISTS "payment_attempts_rerun_chk";
ALTER TABLE "payment_attempts" ADD CONSTRAINT "payment_attempts_rerun_chk" CHECK (
  "rerun_result" IS NULL OR "rerun_result" IN (
    'queued', 'skipped_mode', 'skipped_idle', 'no_offer', 'offer_moved', 'charged',
    'ask_pending', 'ask_unsent', 'asked'
  )
);
