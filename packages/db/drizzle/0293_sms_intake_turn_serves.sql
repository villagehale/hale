-- Which provider served each onboarding turn, after routing and failover.
-- Pre-family intake has no agent_runs row. This is the SELECT that can read
-- Gemini versus Bedrock for those turns. No phone, name, or reply text.
--
-- Additive (rule #9). Reversible:
-- DROP TABLE "sms_intake_turn_serves";
CREATE TABLE IF NOT EXISTS "sms_intake_turn_serves" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"provider_message_id" text NOT NULL,
	"served_provider" text NOT NULL,
	"served_model" text NOT NULL,
	"served_calls" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "sms_intake_turn_serves_provider_msg_uniq" ON "sms_intake_turn_serves" USING btree ("provider_message_id");
--> statement-breakpoint
ALTER TABLE "sms_intake_turn_serves" ENABLE ROW LEVEL SECURITY;
