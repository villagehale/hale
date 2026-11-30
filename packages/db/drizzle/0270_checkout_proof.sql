ALTER TABLE "pricing_checkout_payments"
  ADD COLUMN IF NOT EXISTS "checkout_proof_hash" text;
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "pricing_checkout_payments_ref_uniq"
  ON "pricing_checkout_payments" (left(encode(sha256(decode("stripe_session_id", 'escape')), 'hex'), 32));
