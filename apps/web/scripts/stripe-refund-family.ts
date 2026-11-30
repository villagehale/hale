#!/usr/bin/env tsx
// Ops path: full refund of a family's latest paid Stripe charge (no amount,
// no window), then cancel the subscription it paid for. Dry-run unless --apply is passed.
// Prints ids, named outcomes and the operator's next step — no parent-facing copy, no
// secrets. A run first finishes a refund an earlier run left open and then refunds nothing;
// it never refunds an older charge. Exits 1 when something is left for the operator.
//
//   pnpm stripe:refund-family -- --family <family-uuid>
//   pnpm stripe:refund-family -- --family <family-uuid> --apply
//
// Needs DATABASE_URL and STRIPE_SECRET_KEY. A restricted key needs Charges and Refunds write,
// Invoices read, Payment Intents read and Subscriptions write.

import { createDb } from '@hale/db';
import {
  refundFamilyLatestPayment,
  refundNeedsOperator,
  refundNextStep,
  stripeRefundApiFromEnv,
} from '../lib/billing/refund-family';

const url = process.env.DATABASE_URL;
if (!url) {
  console.error('DATABASE_URL is not set.');
  process.exit(1);
}

const familyAt = process.argv.indexOf('--family');
const familyId = familyAt === -1 ? null : process.argv[familyAt + 1];
if (!familyId) {
  console.error('usage: pnpm stripe:refund-family -- --family <family-uuid> [--apply]');
  process.exit(1);
}

const database = createDb({ connectionString: url });
const result = await refundFamilyLatestPayment({
  familyId,
  apply: process.argv.includes('--apply'),
  database,
  stripe: stripeRefundApiFromEnv(),
  actor: 'ops',
});
console.info(JSON.stringify(result));
console.info(refundNextStep(result));
process.exit(refundNeedsOperator(result) ? 1 : 0);
