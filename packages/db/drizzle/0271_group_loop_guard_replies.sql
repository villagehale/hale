-- VIL-767 · the group loop guard counts Hale's replies to unseated senders on the run itself,
-- so a slow bot reaches the cap and a reminder never counts. A number only: no phone number,
-- name, message text or family id (rule #1).
-- Additive (rule #9). New column with a default. Re-runnable: IF NOT EXISTS. Reversible:
--   ALTER TABLE linq_group_loop_guards DROP COLUMN IF EXISTS hale_replies;

ALTER TABLE "linq_group_loop_guards"
  ADD COLUMN IF NOT EXISTS "hale_replies" integer DEFAULT 0 NOT NULL;
