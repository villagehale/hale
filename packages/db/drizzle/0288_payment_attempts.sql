-- A parent paying on the provider's page after a signup stops there.
-- Confirmation number, amount, child and status live here. activity_bookings
-- has no column for them (rule #1). No raw mail body and no live-view URL.
--
-- Additive (rule #9). Reversible: DROP TABLE IF EXISTS payment_attempts;
CREATE TABLE IF NOT EXISTS "payment_attempts" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "family_id" uuid NOT NULL REFERENCES "families"("id") ON DELETE cascade,
  "parent_user_id" uuid NOT NULL REFERENCES "users"("id") ON DELETE cascade,
  "offer_id" uuid REFERENCES "authorized_signup_offers"("id") ON DELETE set null,
  "child_id" uuid REFERENCES "children"("id") ON DELETE set null,
  "lane" text NOT NULL,
  "provider_host" text NOT NULL,
  "program_label" text,
  "registration_url" text,
  "status" text NOT NULL,
  "confirmation_number" text,
  "amount_cents" integer,
  "currency" text,
  "quoted_cents" integer,
  "login_link_id" uuid REFERENCES "provider_login_links"("id") ON DELETE set null,
  "browser_id" text,
  "session_id" text,
  "run_id" text,
  "hold_expires_at" timestamp with time zone NOT NULL,
  "opened_at" timestamp with time zone,
  "engaged_at" timestamp with time zone,
  "nudge_sent_at" timestamp with time zone,
  "paid_at" timestamp with time zone,
  "detected_at" timestamp with time zone,
  "detection" jsonb,
  "mail_due_at" timestamp with time zone,
  "mail_checks" smallint NOT NULL DEFAULT 0,
  "last_mail_message_id" text,
  "last_mail_outcome" text,
  "family_event_id" uuid REFERENCES "family_events"("id") ON DELETE set null,
  "calendar_url" text,
  "booking_id" uuid REFERENCES "activity_bookings"("id") ON DELETE set null,
  "session_starts_at" timestamp with time zone,
  "session_ends_at" timestamp with time zone,
  "rerun_at" timestamp with time zone,
  "rerun_result" text,
  "created_at" timestamp with time zone NOT NULL DEFAULT now(),
  "updated_at" timestamp with time zone NOT NULL DEFAULT now(),
  CONSTRAINT "payment_attempts_lane_chk" CHECK ("lane" IN ('dry_run', 'plan')),
  CONSTRAINT "payment_attempts_status_chk" CHECK (
    "status" IN ('ready', 'paying', 'paid', 'expired', 'full', 'failed')
  ),
  CONSTRAINT "payment_attempts_currency_chk" CHECK (
    "currency" IS NULL OR "currency" IN ('cad', 'usd')
  ),
  CONSTRAINT "payment_attempts_amount_chk" CHECK (
    "amount_cents" IS NULL OR "amount_cents" >= 0
  ),
  CONSTRAINT "payment_attempts_quoted_chk" CHECK (
    "quoted_cents" IS NULL OR "quoted_cents" >= 0
  ),
  CONSTRAINT "payment_attempts_mail_checks_chk" CHECK ("mail_checks" BETWEEN 0 AND 3),
  CONSTRAINT "payment_attempts_rerun_chk" CHECK (
    "rerun_result" IS NULL OR "rerun_result" IN (
      'queued', 'skipped_mode', 'skipped_idle', 'no_offer', 'offer_moved', 'charged'
    )
  )
);--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "payment_attempts_one_open_offer"
  ON "payment_attempts" ("offer_id")
  WHERE "offer_id" IS NOT NULL AND "status" IN ('ready', 'paying');--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "payment_attempts_open_hold_idx"
  ON "payment_attempts" ("hold_expires_at")
  WHERE "status" IN ('ready', 'paying');--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "payment_attempts_mail_due_idx"
  ON "payment_attempts" ("mail_due_at")
  WHERE "mail_due_at" IS NOT NULL AND "status" IN ('ready', 'paying');--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "payment_attempts_family_parent_idx"
  ON "payment_attempts" ("family_id", "parent_user_id", "created_at");--> statement-breakpoint
ALTER TABLE "payment_attempts" ENABLE ROW LEVEL SECURITY;
