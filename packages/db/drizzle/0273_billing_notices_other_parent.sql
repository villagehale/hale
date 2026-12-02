-- VIL-729: the parent who did not pay is told when the plan they have goes down. That text
-- is its own billing_notices row, so it has its own Linq key, retries and audit rows, in a
-- lane of its own, so it never merges with the payer's row or takes its open slot.
-- Additive (rule #9): the CHECK only widens, so every existing row already satisfies it.
-- Re-runnable. Reversible once no row has the new lane:
--   ALTER TABLE "billing_notices" DROP CONSTRAINT "billing_notices_lane_check";
--   ALTER TABLE "billing_notices" ADD CONSTRAINT "billing_notices_lane_check"
--     CHECK ("lane" IN ('payment', 'plan_change'));
DO $$ BEGIN
  ALTER TABLE "billing_notices" DROP CONSTRAINT IF EXISTS "billing_notices_lane_check";
  ALTER TABLE "billing_notices" ADD CONSTRAINT "billing_notices_lane_check"
    CHECK ("lane" IN ('payment', 'plan_change', 'other_parent'));
END $$;
