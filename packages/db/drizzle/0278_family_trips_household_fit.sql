-- VIL-894 · a family lodging or flight the kid judge calls a family trip can be stored
-- when the confirmation names no child. A solo work trip still has no row. Additive
-- (rule #9): one more allowed value. Re-runnable: drop if present, then add.
ALTER TABLE "family_trips" DROP CONSTRAINT IF EXISTS "family_trips_child_evidence_check";
--> statement-breakpoint
DO $$ BEGIN
  ALTER TABLE "family_trips" ADD CONSTRAINT "family_trips_child_evidence_check"
    CHECK ("child_evidence" IN ('named_traveller', 'child_fare', 'household_fit'));
EXCEPTION WHEN duplicate_object THEN null;
END $$;
