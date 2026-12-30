import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { POST } from './route';

const BEFORE = new Date('2026-12-31T23:59:59-05:00');
const AFTER = new Date('2027-01-01T00:00:00-05:00');
const TAP = `${BEFORE.getTime()}${'cd'.repeat(16)}`;

const ENV = {
  HOLIDAY_PROMO_ENABLED: 'true',
  CHECKOUT_SERVER_CURRENCY_ENABLED: 'true',
  STRIPE_SECRET_KEY: 'sk_test_example',
  STRIPE_PRICE_PROMO_PLUS_ANNUAL_CAD: 'price_plus_cad',
  STRIPE_PRICE_PROMO_PLUS_ANNUAL_USD: 'price_plus_usd',
  STRIPE_PRICE_PROMO_MAX_ANNUAL_CAD: 'price_max_cad',
  STRIPE_PRICE_PROMO_MAX_ANNUAL_USD: 'price_max_usd',
  STRIPE_PRICE_V2_FAMILY_MONTHLY_CAD: 'price_family_mo_cad',
  STRIPE_PRICE_V2_FAMILY_MONTHLY_USD: 'price_family_mo_usd',
  STRIPE_PRICE_V2_FAMILY_ANNUAL_CAD: 'price_family_yr_cad',
  STRIPE_PRICE_V2_FAMILY_ANNUAL_USD: 'price_family_yr_usd',
};

function post(search: string, country: string) {
  return POST(
    new Request(`https://preview.villagehale.com/api/checkout?${search}`, {
      method: 'POST',
      headers: { 'x-vercel-ip-country': country },
      body: new URLSearchParams({ tap: TAP }).toString(),
    }),
  );
}

describe('POST /api/checkout Family sale', () => {
  const bodies: string[] = [];

  beforeEach(() => {
    bodies.length = 0;
    vi.useFakeTimers({ toFake: ['Date'] });
    for (const [key, value] of Object.entries(ENV)) vi.stubEnv(key, value);
    vi.stubEnv('CHECKOUT_NEEDS_TAP_ENABLED', '');
    vi.stubEnv('PRICING_V2_ENABLED', undefined);
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init: RequestInit) => {
        bodies.push(String(init.body));
        return new Response(
          JSON.stringify({
            url: 'https://checkout.stripe.com/c/pay/cs_family',
            amount_total: 12900,
          }),
          { status: 200 },
        );
      }),
    );
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it('does not sell plan=family before the cutoff', async () => {
    vi.setSystemTime(BEFORE);
    const res = await post('plan=family', 'CA');
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'not_found' });
    expect(bodies).toHaveLength(0);
  });

  it('still sells the holiday Plus price before the cutoff', async () => {
    vi.setSystemTime(BEFORE);
    const res = await post('tier=plus', 'CA');
    expect(res.status).toBe(303);
    expect(new URLSearchParams(bodies[0]).get('line_items[0][price]')).toBe('price_plus_cad');
  });

  it.each([
    ['CA', 'annual', 'price_family_yr_cad', 'family_annual'],
    ['CA', 'monthly', 'price_family_mo_cad', 'family_monthly'],
    ['US', 'annual', 'price_family_yr_usd', 'family_annual'],
    ['US', 'monthly', 'price_family_mo_usd', 'family_monthly'],
  ] as const)('charges Family %s %s after the cutoff', async (country, interval, priceId, sku) => {
    vi.setSystemTime(AFTER);
    const search = interval === 'monthly' ? 'plan=family&interval=monthly' : 'plan=family';
    const res = await post(search, country);
    expect(res.status).toBe(303);
    const form = new URLSearchParams(bodies[0]);
    expect(form.get('line_items[0][price]')).toBe(priceId);
    expect(form.get('metadata[sku]')).toBe(sku);
    expect(form.get('metadata[plan]')).toBe('family');
    expect(form.get('metadata[interval]')).toBe(interval);
  });

  it('refuses Plus and Max after the cutoff', async () => {
    vi.setSystemTime(AFTER);
    const plus = await post('tier=plus', 'CA');
    expect(plus.status).toBe(409);
    expect(await plus.json()).toEqual({ error: 'sku_retired' });
    expect(bodies).toHaveLength(0);
  });

  it('fails closed after the cutoff when the Family id is missing', async () => {
    vi.setSystemTime(AFTER);
    vi.stubEnv('STRIPE_PRICE_V2_FAMILY_ANNUAL_USD', '');
    const res = await post('plan=family', 'US');
    expect(res.status).toBe(501);
    expect(await res.json()).toEqual({ error: 'stripe_billing_not_live', reason: 'no_price' });
    expect(bodies).toHaveLength(0);
  });

  it('does not sell Family after the cutoff when pricing v2 is killed', async () => {
    vi.setSystemTime(AFTER);
    vi.stubEnv('PRICING_V2_ENABLED', 'false');
    const res = await post('plan=family', 'CA');
    expect(res.status).toBe(501);
    expect(await res.json()).toEqual({ error: 'stripe_billing_not_live', reason: 'flag_off' });
    expect(bodies).toHaveLength(0);
  });
});
