-- Hand-promised VIP watches: an explicit mark that this row may be swept and
-- alerted without a proactive_watch grant. Additive (rule #9). Default false, so
-- every existing watch still requires that grant. STOP / opt-out still block.
-- Re-runnable: IF NOT EXISTS. Reversible:
--   ALTER TABLE watched_spots DROP COLUMN IF EXISTS hand_promised;

ALTER TABLE "watched_spots" ADD COLUMN IF NOT EXISTS "hand_promised" boolean DEFAULT false NOT NULL;
