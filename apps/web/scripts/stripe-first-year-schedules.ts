#!/usr/bin/env tsx
// Sweep: every live subscription on a sale price (promo or Black Friday) gets
// its first-year schedule — the sale price for year one, then the regular
// annual price. The webhook does this for each new subscription; this script
// catches any it missed (for example while a regular price id was unset).
//
// Dry-run by default. Pass --apply to attach schedules. Prints subscription and
// schedule ids only. Does not print the secret key.
//
//   pnpm stripe:first-year-schedules
//   pnpm stripe:first-year-schedules -- --apply
//
// Needs STRIPE_SECRET_KEY and the STRIPE_PRICE_* ids for the environment.

import {
  ensureFirstYearSchedule,
  planFirstYearSchedule,
  readFirstYearSubscription,
} from '../lib/billing/first-year-schedule';

const secret = process.env.STRIPE_SECRET_KEY;
if (!secret) {
  console.error('STRIPE_SECRET_KEY is not set.');
  process.exit(1);
}
const apply = process.argv.includes('--apply');

async function listSubscriptions(): Promise<unknown[]> {
  const all: unknown[] = [];
  let after: string | null = null;
  for (;;) {
    const query = new URLSearchParams({ status: 'all', limit: '100' });
    if (after) query.set('starting_after', after);
    const res = await fetch(`https://api.stripe.com/v1/subscriptions?${query}`, {
      headers: { authorization: `Bearer ${secret}` },
    });
    if (!res.ok) throw new Error(`stripe subscriptions list failed: ${res.status}`);
    const page = (await res.json()) as { data: Array<{ id: string }>; has_more: boolean };
    all.push(...page.data);
    if (!page.has_more || page.data.length === 0) return all;
    after = page.data[page.data.length - 1]?.id ?? null;
  }
}

let needed = 0;
for (const raw of await listSubscriptions()) {
  const subscription = readFirstYearSubscription(raw);
  if (!subscription) continue;
  const plan = planFirstYearSchedule(subscription);
  if (plan.action === 'skip') continue;
  if (plan.action === 'missing_regular_price') {
    console.log(`${subscription.id}: missing ${plan.envVar}; nothing scheduled`);
    continue;
  }
  if (!apply) {
    needed += 1;
    console.log(
      `${subscription.id}: would ensure ${plan.salePriceId} -> ${plan.regularPriceId} at ${new Date(plan.firstYearEnds * 1000).toISOString()} (schedule ${subscription.scheduleId ?? 'none'})`,
    );
    continue;
  }
  const outcome = await ensureFirstYearSchedule(subscription.id, { secret });
  console.log(`${subscription.id}: ${JSON.stringify(outcome)}`);
}
if (!apply) process.stderr.write(`dry-run: ${needed} subscription(s) to check. Pass --apply.\n`);
process.exit(0);
