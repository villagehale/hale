#!/usr/bin/env tsx
// Ops path: full refund of a family's latest paid Stripe charge (no amount,
// no window), then cancel the subscription it paid for. Dry-run unless --apply is passed.
// Prints ids, named outcomes and the operator's next step — no parent-facing copy, no
// secrets. Safe to run again: it never refunds an older charge, and a run after a failed
// cancel only cancels.
//
//   pnpm stripe:refund-family -- --family <family-uuid>
//   pnpm stripe:refund-family -- --family <family-uuid> --apply
//
// Needs DATABASE_URL and STRIPE_SECRET_KEY.

import { createDb } from '@hale/db';
import {
  refundFamilyLatestPayment,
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
const NEEDS_OPERATOR: ReadonlySet<string> = new Set([
  'failed',
  'refunded_cancel_failed',
  'refunded_no_subscription',
  'cancel_failed',
]);
process.exit(NEEDS_OPERATOR.has(result.status) ? 1 : 0);
