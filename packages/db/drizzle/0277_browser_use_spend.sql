-- VIL-870 · what Browser Use registrations cost or hold: one row per reservation, so a run that
-- was killed, parked or run again is never overwritten by the next one. A row counts in the
-- Toronto month of its reserved_at. No family id: an ops ledger. The offer is only there to find
-- the row a run settles; erasing the family clears it and keeps the amount.
--
-- Additive (rule #9). New table only. Re-runnable: IF NOT EXISTS. Reversible:
--   DROP TABLE IF EXISTS browser_use_spend;
CREATE TABLE IF NOT EXISTS "browser_use_spend" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY,
	"kind" text NOT NULL,
	"offer_id" uuid REFERENCES "authorized_signup_offers"("id") ON DELETE set null,
	"reserved_at" timestamp with time zone DEFAULT now() NOT NULL,
	"cost_usd" numeric(12, 6) NOT NULL,
	"session_id" text,
	"ended_at" timestamp with time zone,
	"settled_at" timestamp with time zone,
	CONSTRAINT "browser_use_spend_kind_chk" CHECK ("kind" IN ('registration', 'probe')),
	CONSTRAINT "browser_use_spend_cost_chk" CHECK ("cost_usd" >= 0 AND "cost_usd" <> 'NaN')
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "browser_use_spend_reserved_at_idx" ON "browser_use_spend" ("reserved_at");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "browser_use_spend_offer_idx" ON "browser_use_spend" ("offer_id");
--> statement-breakpoint
-- Server-only (no app policy): RLS on, like every table since the frozen legacy list.
ALTER TABLE "browser_use_spend" ENABLE ROW LEVEL SECURITY;
