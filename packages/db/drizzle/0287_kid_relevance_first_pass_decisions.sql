-- Hybrid first-pass decisions for the kid-relevance judge. Ids, label, model and
-- confidence only. Never a title, a place, a sender or a body (rule #1).
-- item_key is the connector id already stored on kid_relevance_verdicts.
-- Append-only. A daily review reads the newest rows.
--
-- Additive (rule #9). Reversible: DROP TABLE IF EXISTS kid_relevance_first_pass_decisions;
CREATE TABLE IF NOT EXISTS "kid_relevance_first_pass_decisions" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "family_id" uuid NOT NULL REFERENCES "families"("id") ON DELETE cascade,
  "verdict_id" uuid REFERENCES "kid_relevance_verdicts"("id") ON DELETE set null,
  "source" text NOT NULL,
  "item_key" text NOT NULL,
  "label" text NOT NULL,
  "model" text NOT NULL,
  "confidence_millis" integer NOT NULL,
  "escalated" boolean NOT NULL,
  "latency_ms" integer NOT NULL,
  "decided_at" timestamp with time zone NOT NULL,
  CONSTRAINT "kid_relevance_first_pass_decisions_source_chk" CHECK (
    "source" IN ('google_calendar', 'gmail', 'group')
  ),
  CONSTRAINT "kid_relevance_first_pass_decisions_label_chk" CHECK (
    "label" IN ('kid', 'adult', 'unsure')
  ),
  CONSTRAINT "kid_relevance_first_pass_decisions_confidence_chk" CHECK (
    "confidence_millis" BETWEEN 0 AND 1000
  ),
  CONSTRAINT "kid_relevance_first_pass_decisions_latency_chk" CHECK ("latency_ms" >= 0)
);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "kid_relevance_first_pass_decisions_decided_idx"
  ON "kid_relevance_first_pass_decisions" ("decided_at");--> statement-breakpoint
ALTER TABLE "kid_relevance_first_pass_decisions" ENABLE ROW LEVEL SECURITY;
