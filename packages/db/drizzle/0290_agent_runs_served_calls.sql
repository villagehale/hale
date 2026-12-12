-- Who actually served each model call on a turn, after routing and failover.
-- model_used stays the skill's configured id. These columns are the proof a
-- SELECT can read: Gemini versus Bedrock. NULL when the turn made no model call.
--
-- Additive (rule #9). Reversible:
-- ALTER TABLE agent_runs DROP COLUMN IF EXISTS served_provider;
-- ALTER TABLE agent_runs DROP COLUMN IF EXISTS served_model;
-- ALTER TABLE agent_runs DROP COLUMN IF EXISTS served_calls;
ALTER TABLE "agent_runs" ADD COLUMN IF NOT EXISTS "served_provider" text;
ALTER TABLE "agent_runs" ADD COLUMN IF NOT EXISTS "served_model" text;
ALTER TABLE "agent_runs" ADD COLUMN IF NOT EXISTS "served_calls" jsonb;
