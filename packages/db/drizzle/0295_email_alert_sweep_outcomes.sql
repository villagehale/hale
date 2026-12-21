-- Email-alert sweep outcomes. Ids and the named alert/booking/going result only.
-- Never a subject, sender, snippet, or body (rule #1). item_key is the Gmail
-- message id already stored on email_alert_holds. Append-only.
--
-- Additive (rule #9). Reversible: DROP TABLE IF EXISTS email_alert_sweep_outcomes;
CREATE TABLE IF NOT EXISTS "email_alert_sweep_outcomes" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "family_id" uuid NOT NULL REFERENCES "families"("id") ON DELETE cascade,
  "integration_id" uuid NOT NULL,
  "item_key" text NOT NULL,
  "pass" text NOT NULL,
  "alert" text NOT NULL,
  "booking" text,
  "going" text,
  "recorded_at" timestamp with time zone NOT NULL,
  CONSTRAINT "email_alert_sweep_outcomes_pass_chk" CHECK (
    "pass" IN ('incremental', 'backfill')
  )
);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "email_alert_sweep_outcomes_family_recorded_idx"
  ON "email_alert_sweep_outcomes" ("family_id", "recorded_at");--> statement-breakpoint
ALTER TABLE "email_alert_sweep_outcomes" ENABLE ROW LEVEL SECURITY;
