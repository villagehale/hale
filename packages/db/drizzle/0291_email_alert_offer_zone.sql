-- The IANA zone an email-alert occasion was read in, when the email named one.
-- Null on older rows and when the email named none: those instants stay in the
-- family's zone, which is how they were written.
--
-- Additive (rule #9). Reversible:
-- ALTER TABLE email_alert_offers DROP COLUMN IF EXISTS event_time_zone;
ALTER TABLE "email_alert_offers" ADD COLUMN IF NOT EXISTS "event_time_zone" text;
