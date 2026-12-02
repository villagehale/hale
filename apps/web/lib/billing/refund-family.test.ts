import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Database } from '@hale/db';
import { describe, expect, it } from 'vitest';
import { refundFamilyLatestPayment, stripeRefundApiFromEnv } from './refund-family.js';

const here = dirname(fileURLToPath(import.meta.url));

// What a refund does is refund-family.pglite.test.ts, on real Postgres and the fake Stripe.
describe('refundFamilyLatestPayment', () => {
  it('skips not_configured when Stripe is absent', async () => {
    expect(stripeRefundApiFromEnv({})).toBeNull();
    expect(
      await refundFamilyLatestPayment({
        familyId: 'fam-1',
        apply: true,
        database: {} as Database,
        stripe: null,
      }),
    ).toEqual({ status: 'skipped', reason: 'not_configured' });
  });

  it('posts a full refund of the charge and never sends amount', async () => {
    const bodies: string[] = [];
    const fetchImpl = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      if (typeof init?.body === 'string') bodies.push(init.body);
      return new Response(JSON.stringify({ id: 're_1', status: 'succeeded' }), { status: 200 });
    }) as typeof fetch;
    const api = stripeRefundApiFromEnv({ STRIPE_SECRET_KEY: 'sk_test' }, fetchImpl);
    expect(api).not.toBeNull();
    await api?.refundCharge('ch_paid', 'fam-1');
    expect(bodies).toHaveLength(1);
    const params = new URLSearchParams(bodies[0]);
    expect(params.get('charge')).toBe('ch_paid');
    expect(params.get('metadata[familyId]')).toBe('fam-1');
    expect(params.has('amount')).toBe(false);
  });

  it('documents a full refund with no window on the ops script', () => {
    const script = readFileSync(join(here, '../../scripts/stripe-refund-family.ts'), 'utf8');
    expect(script).toMatch(/full refund/i);
    expect(script).toMatch(/no amount/);
    expect(script).not.toMatch(/pro-rat/i);
  });

  it('prints the next step and fails the command when the operator still has something to do', () => {
    const script = readFileSync(join(here, '../../scripts/stripe-refund-family.ts'), 'utf8');
    expect(script).toContain('console.info(refundNextStep(result));');
    expect(script).toContain('process.exit(refundNeedsOperator(result) ? 1 : 0);');
  });
});
