-- VIL-874. The ending notice, stored with the status change so a killed sweep can still tell
-- the parent. Cleared once plan_finished is audited. Codes only.
ALTER TABLE "authorized_signup_offers" ADD COLUMN IF NOT EXISTS "plan_pending_notice" jsonb;
--> statement-breakpoint
-- VIL-873. One booking for a registration Hale confirmed from the provider's page. The
-- city's confirmation email updates this row instead of inserting another.
ALTER TABLE "activity_bookings" ADD COLUMN IF NOT EXISTS "signup_offer_id" uuid;
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "activity_bookings_signup_offer_uniq"
  ON "activity_bookings" ("signup_offer_id")
  WHERE "signup_offer_id" IS NOT NULL;
