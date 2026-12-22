-- Which step produced an unclear email-alert sweep outcome: extraction, or the
-- notice writer. Null on every other alert. Ids and named results only; never
-- a subject, sender, snippet, or body (rule #1).
--
-- Additive (rule #9). Re-runnable: add the column if missing, then replace the check.
ALTER TABLE "email_alert_sweep_outcomes" ADD COLUMN IF NOT EXISTS "unclear_step" text;--> statement-breakpoint
ALTER TABLE "email_alert_sweep_outcomes" DROP CONSTRAINT IF EXISTS "email_alert_sweep_outcomes_unclear_step_chk";--> statement-breakpoint
ALTER TABLE "email_alert_sweep_outcomes"
  ADD CONSTRAINT "email_alert_sweep_outcomes_unclear_step_chk"
  CHECK ("unclear_step" IS NULL OR "unclear_step" IN ('extraction', 'notice_writer'));
