-- Structured find fields for an activity follow-up: window, weekday, time of
-- day, and catalog level. Additive (rule #9). Re-runnable: add the column if missing.
ALTER TABLE "agent_commitments" ADD COLUMN IF NOT EXISTS "find_constraints" jsonb;
