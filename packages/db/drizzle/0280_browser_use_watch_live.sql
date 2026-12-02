-- VIL-901. A watch run's browser is invisible to the orphan reaper until the
-- reading is written at the end, and the reaper overlaps the hourly watch.
-- live_* is the ownership record: set before the run is waited on, cleared
-- after the stop attempt. A crash leaves it until live_until, then the reaper
-- stops the browser. browser_id on a reading is which browser that run used.
-- It is not ownership: a finished reading must not keep a browser billing.
-- Additive (rule #9). Nullable, no default. Re-runnable: IF NOT EXISTS.
-- Reversible:
--   ALTER TABLE provider_watch_targets DROP COLUMN IF EXISTS live_browser_id;
--   ALTER TABLE provider_watch_targets DROP COLUMN IF EXISTS live_session_id;
--   ALTER TABLE provider_watch_targets DROP COLUMN IF EXISTS live_until;
--   ALTER TABLE provider_watch_readings DROP COLUMN IF EXISTS browser_id;
ALTER TABLE "provider_watch_targets" ADD COLUMN IF NOT EXISTS "live_browser_id" text;
--> statement-breakpoint
ALTER TABLE "provider_watch_targets" ADD COLUMN IF NOT EXISTS "live_session_id" text;
--> statement-breakpoint
ALTER TABLE "provider_watch_targets" ADD COLUMN IF NOT EXISTS "live_until" timestamp with time zone;
--> statement-breakpoint
ALTER TABLE "provider_watch_readings" ADD COLUMN IF NOT EXISTS "browser_id" text;
