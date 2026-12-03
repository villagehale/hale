#!/usr/bin/env tsx
// Idempotent Stripe TEST-mode bootstrap for the plan_v2 prices:
//   Family monthly CAD 1500 / USD 1200, annual CAD 12900 / USD 9900
//   Family+ monthly CAD 2900 / USD 2400, annual CAD 24900 / USD 19900
//   Founding Family annual CAD 5900 / USD 3900 (its own Price, not a coupon)
//
// Dry-run unless --apply. Prints ENV=price_… for every resolved id.
// A missing STRIPE_SECRET_KEY, or any key that is not sk_test_ / rk_test_,
// exits before Stripe is called. Never prints the secret. Never charges a card.
//
//   pnpm stripe:create-plan-v2-prices
//   pnpm stripe:create-plan-v2-prices -- --apply

import {
  ensurePlanV2Prices,
  formatPlanV2PriceIds,
  stripeCatalogApiFromSecret,
  stripeSecretIsTestMode,
} from '../lib/billing/create-prices';

const secret = process.env.STRIPE_SECRET_KEY;
const apply = process.argv.includes('--apply');

if (!secret) {
  console.error('STRIPE_SECRET_KEY is not set.');
  process.exit(1);
}
if (!stripeSecretIsTestMode(secret)) {
  console.error('STRIPE_SECRET_KEY is not a test-mode key. Refusing to create prices.');
  process.exit(1);
}

const result = await ensurePlanV2Prices(stripeCatalogApiFromSecret(secret), { apply });
const lines = formatPlanV2PriceIds(result);
if (lines) process.stdout.write(`${lines}\n`);
if (!apply) {
  process.stderr.write(
    `dry-run: ${result.wouldCreate.length} price(s) would be created. Pass --apply to create.\n`,
  );
  if (result.wouldCreate.length > 0) {
    process.stderr.write(`${result.wouldCreate.join('\n')}\n`);
  }
}
process.exit(0);
