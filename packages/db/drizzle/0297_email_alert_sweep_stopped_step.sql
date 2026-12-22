-- Which pipeline step stopped an email-alert sweep envelope that produced no
-- alert. Null when the alert was sent. Ids and named results only; never a
-- subject, sender, snippet, or body (rule #1).
--
-- Additive (rule #9). Re-runnable: add the column if missing, then add the check
-- only when it is not already there.
ALTER TABLE "email_alert_sweep_outcomes" ADD COLUMN IF NOT EXISTS "stopped_step" text;--> statement-breakpoint
DO $$ BEGIN
  ALTER TABLE "email_alert_sweep_outcomes"
    ADD CONSTRAINT "email_alert_sweep_outcomes_stopped_step_chk"
    CHECK ("stopped_step" IS NULL OR "stopped_step" IN ('family_screen', 'extraction', 'notice_writer', 'calendar', 'appointment', 'schedule', 'outbound_gate', 'send', 'dedupe', 'mailbox', 'lane', 'hold', 'alert_pass'));
EXCEPTION
  WHEN duplicate_object OR duplicate_table THEN null;
END $$;
