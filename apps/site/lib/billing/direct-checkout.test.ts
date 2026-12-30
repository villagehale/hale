import { createHash } from 'node:crypto';
import { MONTHLY_PRICE_DISPLAY, PROMO_PRICE_DISPLAY, checkoutEventId } from '@hale/types';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GET, POST } from '../../app/api/checkout/route';
import {
  directCheckoutForm,
  directCheckoutSubmitMessage,
  directMonthlyPricesReady,
  selectDirectCheckoutPrice,
  selectDirectMonthlyPrice,
} from './direct-checkout';

const NOW = new Date('2026-11-25T18:00:00.000Z');
const TAP = `${NOW.getTime()}${'ab'.repeat(16)}`;
/** One millisecond after 2027-01-01 00:00 America/Toronto. */
const JUST_AFTER = new Date('2027-01-01T00:00:00.001-05:00');

const PROMO = {
  HOLIDAY_PROMO_ENABLED: 'true',
  CHECKOUT_SERVER_CURRENCY_ENABLED: 'true',
  STRIPE_PRICE_PROMO_PLUS_ANNUAL_CAD: 'price_plus_cad',
  STRIPE_PRICE_PROMO_PLUS_ANNUAL_USD: 'price_plus_usd',
  STRIPE_PRICE_PROMO_MAX_ANNUAL_CAD: 'price_max_cad',
  STRIPE_PRICE_PROMO_MAX_ANNUAL_USD: 'price_max_usd',
  STRIPE_PRICE_PLUS_ANNUAL: 'price_plus_list_cad',
  STRIPE_PRICE_PLUS_ANNUAL_USD: 'price_plus_list_usd',
  STRIPE_PRICE_MAX_ANNUAL_CAD: 'price_max_list_cad',
  STRIPE_PRICE_MAX_ANNUAL_USD: 'price_max_list_usd',
};

describe('direct checkout price', () => {
  it('charges the promo price id for CA and US, Plus and Max, and keeps display amounts beside it', () => {
    expect(PROMO_PRICE_DISPLAY.plus.CAD.amount).toBe(59);
    expect(PROMO_PRICE_DISPLAY.family.CAD.amount).toBe(99);
    expect(PROMO_PRICE_DISPLAY.plus.USD.amount).toBe(39);
    expect(PROMO_PRICE_DISPLAY.family.USD.amount).toBe(79);
    expect(
      selectDirectCheckoutPrice({ tier: 'plus', currency: 'CAD', now: NOW, env: PROMO }),
    ).toMatchObject({
      priceId: 'price_plus_cad',
      sku: 'promo_plus_annual',
      tier: 'plus',
      currency: 'CAD',
    });
    expect(
      selectDirectCheckoutPrice({ tier: 'family', currency: 'CAD', now: NOW, env: PROMO }),
    ).toMatchObject({
      priceId: 'price_max_cad',
      sku: 'promo_max_annual',
    });
    expect(
      selectDirectCheckoutPrice({ tier: 'plus', currency: 'USD', now: NOW, env: PROMO }),
    ).toMatchObject({
      priceId: 'price_plus_usd',
      sku: 'promo_plus_annual',
    });
    expect(
      selectDirectCheckoutPrice({ tier: 'family', currency: 'USD', now: NOW, env: PROMO }),
    ).toMatchObject({
      priceId: 'price_max_usd',
      sku: 'promo_max_annual',
      tier: 'family',
    });
  });

  it('refuses a missing promo id instead of charging the list price', () => {
    const env = { ...PROMO, STRIPE_PRICE_PROMO_MAX_ANNUAL_USD: '' };
    expect(
      selectDirectCheckoutPrice({ tier: 'family', currency: 'USD', now: NOW, env }).status,
    ).toBe('unavailable');
  });

  it('charges the monthly v2 ids and does not fall through to a list price', () => {
    expect(MONTHLY_PRICE_DISPLAY.plus.CAD.amount).toBe(15);
    expect(MONTHLY_PRICE_DISPLAY.plus.USD.amount).toBe(12);
    expect(MONTHLY_PRICE_DISPLAY.family.CAD.amount).toBe(29);
    expect(MONTHLY_PRICE_DISPLAY.family.USD.amount).toBe(24);
    const env = {
      ...PROMO,
      HOLIDAY_PROMO_ENABLED: 'false',
      PRICING_V2_ENABLED: 'true',
      STRIPE_PRICE_PLUS_MONTHLY: 'price_list_mo',
      STRIPE_PRICE_V2_FAMILY_ANNUAL_CAD: 'price_v2_year_cad',
      STRIPE_PRICE_V2_FAMILY_MONTHLY_CAD: 'price_v2_plus_cad',
      STRIPE_PRICE_V2_FAMILY_MONTHLY_USD: 'price_v2_plus_usd',
      STRIPE_PRICE_V2_FAMILY_PLUS_MONTHLY_CAD: 'price_v2_max_cad',
      STRIPE_PRICE_V2_FAMILY_PLUS_MONTHLY_USD: 'price_v2_max_usd',
    };
    expect(selectDirectMonthlyPrice({ tier: 'plus', currency: 'CAD', env })).toMatchObject({
      priceId: 'price_v2_plus_cad',
      sku: 'family_monthly',
      tier: 'plus',
    });
    expect(selectDirectMonthlyPrice({ tier: 'plus', currency: 'USD', env })).toMatchObject({
      priceId: 'price_v2_plus_usd',
      sku: 'family_monthly',
    });
    expect(selectDirectMonthlyPrice({ tier: 'family', currency: 'CAD', env })).toMatchObject({
      priceId: 'price_v2_max_cad',
      sku: 'family_plus_monthly',
      tier: 'family',
    });
    expect(selectDirectMonthlyPrice({ tier: 'family', currency: 'USD', env })).toMatchObject({
      priceId: 'price_v2_max_usd',
      sku: 'family_plus_monthly',
    });
    expect(
      selectDirectMonthlyPrice({
        tier: 'plus',
        currency: 'CAD',
        env: { ...env, STRIPE_PRICE_V2_FAMILY_MONTHLY_CAD: '' },
      }),
    ).toEqual({ status: 'unavailable', reason: 'no_price' });
    expect(directMonthlyPricesReady('CAD', env)).toBe(true);
    expect(
      directMonthlyPricesReady('CAD', { ...env, STRIPE_PRICE_V2_FAMILY_MONTHLY_CAD: ' ' }),
    ).toBe(false);
    const form = directCheckoutForm({
      priceId: 'price_v2_plus_cad',
      tier: 'plus',
      sku: 'family_monthly',
      currency: 'CAD',
      successUrl: 'https://www.villagehale.com/checkout/success?session_id={CHECKOUT_SESSION_ID}',
      cancelUrl: 'https://www.villagehale.com/pricing?checkout=cancelled',
      proofHash: 'a'.repeat(64),
      locale: 'en',
    });
    expect(form.get('metadata[plan]')).toBe('plus');
    expect(form.get('metadata[sku]')).toBe('family_monthly');
    expect(form.get('metadata[interval]')).toBe('monthly');
    expect(form.get('subscription_data[metadata][plan]')).toBe('plus');
    expect(form.get('subscription_data[metadata][interval]')).toBe('monthly');
    expect(form.get('custom_text[submit][message]')).toBe(
      "Full refund anytime if it's not for you. Hale texts you here.",
    );
    expect(
      selectDirectCheckoutPrice({ tier: 'plus', currency: 'CAD', now: JUST_AFTER, env: PROMO }),
    ).toEqual({ status: 'unavailable', reason: 'flag_off' });
  });

  it('does not sell promo ids just after 2027-01-01 00:00 America/Toronto', () => {
    const env = { ...PROMO, PRICING_V2_ENABLED: 'false' };
    expect(
      selectDirectCheckoutPrice({ tier: 'plus', currency: 'USD', now: JUST_AFTER, env }),
    ).toEqual({ status: 'unavailable', reason: 'flag_off' });
    expect(
      selectDirectCheckoutPrice({ tier: 'family', currency: 'CAD', now: JUST_AFTER, env }),
    ).toEqual({ status: 'unavailable', reason: 'flag_off' });
    expect(
      selectDirectCheckoutPrice({
        tier: 'plus',
        currency: 'USD',
        now: JUST_AFTER,
        env: {
          ...env,
          STRIPE_PRICE_PROMO_PLUS_ANNUAL_USD: '',
        },
      }),
    ).toEqual({ status: 'unavailable', reason: 'flag_off' });
    expect(
      selectDirectCheckoutPrice({
        tier: 'plus',
        currency: 'CAD',
        now: NOW,
        env: { ...PROMO, HOLIDAY_PROMO_ENABLED: 'false' },
      }),
    ).toEqual({ status: 'unavailable', reason: 'flag_off' });
  });

  it('charges the BF price inside the window and the regular price on either side', () => {
    const env = {
      ...PROMO,
      STRIPE_PRICE_BF_PLUS_ANNUAL_CAD: 'price_bf_plus_cad',
      STRIPE_PRICE_BF_PLUS_ANNUAL_USD: 'price_bf_plus_usd',
      STRIPE_PRICE_BF_MAX_ANNUAL_CAD: 'price_bf_max_cad',
      STRIPE_PRICE_BF_MAX_ANNUAL_USD: 'price_bf_max_usd',
    };
    const before = new Date('2026-11-27T04:59:59.000Z');
    const start = new Date('2026-11-27T05:00:00.000Z');
    const last = new Date('2026-12-01T07:59:59.000Z');
    const end = new Date('2026-12-01T08:00:00.000Z');
    expect(
      selectDirectCheckoutPrice({ tier: 'plus', currency: 'CAD', now: before, env }),
    ).toMatchObject({
      priceId: 'price_plus_cad',
      sku: 'promo_plus_annual',
    });
    expect(
      selectDirectCheckoutPrice({ tier: 'plus', currency: 'CAD', now: start, env }),
    ).toMatchObject({
      priceId: 'price_bf_plus_cad',
      sku: 'bf_plus_annual',
    });
    expect(
      selectDirectCheckoutPrice({ tier: 'family', currency: 'USD', now: last, env }),
    ).toMatchObject({
      priceId: 'price_bf_max_usd',
      sku: 'bf_max_annual',
    });
    expect(
      selectDirectCheckoutPrice({ tier: 'plus', currency: 'USD', now: end, env }),
    ).toMatchObject({
      priceId: 'price_plus_usd',
      sku: 'promo_plus_annual',
    });
  });

  it('falls back to the regular promo price when a BF id is missing', () => {
    const env = { ...PROMO, STRIPE_PRICE_BF_MAX_ANNUAL_CAD: 'price_bf_max_cad' };
    const now = new Date('2026-11-27T12:00:00.000Z');
    expect(selectDirectCheckoutPrice({ tier: 'plus', currency: 'CAD', now, env })).toMatchObject({
      priceId: 'price_plus_cad',
      sku: 'promo_plus_annual',
    });
    expect(selectDirectCheckoutPrice({ tier: 'family', currency: 'CAD', now, env })).toMatchObject({
      priceId: 'price_bf_max_cad',
      sku: 'bf_max_annual',
    });
  });

  it('asks Stripe for a required phone, card and Link, and no family', () => {
    const form = directCheckoutForm({
      priceId: 'price_plus_cad',
      tier: 'plus',
      sku: 'promo_plus_annual',
      currency: 'CAD',
      successUrl: 'https://www.villagehale.com/checkout/success?session_id={CHECKOUT_SESSION_ID}',
      cancelUrl: 'https://www.villagehale.com/pricing?checkout=cancelled',
      proofHash: 'a'.repeat(64),
      locale: 'en',
      attribution: { gclid: 'click' },
    });
    expect(form.get('metadata[checkout_proof_sha256]')).toBe('a'.repeat(64));
    expect(form.has('subscription_data[metadata][checkout_proof_sha256]')).toBe(false);
    expect(form.get('phone_number_collection[enabled]')).toBe('true');
    expect(form.get('custom_text[submit][message]')).toBe(
      "First-year price. Renews at $159/yr. Full refund anytime if it's not for you. Hale texts you here.",
    );
    expect([...form.keys()].filter((key) => key.startsWith('custom_text'))).toEqual([
      'custom_text[submit][message]',
    ]);
    expect(form.get('payment_method_types[0]')).toBe('card');
    expect(form.get('payment_method_types[1]')).toBe('link');
    expect(form.get('metadata[source]')).toBe('pricing_direct');
    expect(form.get('metadata[tier]')).toBe('plus');
    expect(form.get('metadata[plan]')).toBe('plus');
    expect(form.get('metadata[interval]')).toBe('annual');
    expect(form.get('metadata[currency]')).toBe('CAD');
    expect(form.get('metadata[region]')).toBe('CA');
    expect(form.get('metadata[gclid]')).toBe('click');
    expect(form.get('subscription_data[metadata][source]')).toBe('pricing_direct');
    expect(form.get('client_reference_id')).toBeNull();
    expect(form.get('metadata[familyId]')).toBeNull();
    expect(form.get('success_url')).toContain('/checkout/success?session_id={CHECKOUT_SESSION_ID}');
    expect(form.get('cancel_url')).toContain('/pricing?checkout=cancelled');
  });

  it('puts msclkid on the session always, and source_code plus the consented id only with the funnel flag', () => {
    const shared = {
      priceId: 'price_plus_cad',
      tier: 'plus' as const,
      sku: 'promo_plus_annual' as const,
      currency: 'CAD' as const,
      successUrl: 'https://www.villagehale.com/checkout/success?session_id={CHECKOUT_SESSION_ID}',
      cancelUrl: 'https://www.villagehale.com/pricing?checkout=cancelled',
      proofHash: 'a'.repeat(64),
      locale: 'en' as const,
      attribution: { msclkid: 'msclk', source_code: 'poster-oakville', gclid: 'click' },
      analyticsDistinctId: '0123456789abcdef',
    };
    const dark = directCheckoutForm({ ...shared, env: {} });
    expect(dark.get('metadata[msclkid]')).toBe('msclk');
    expect(dark.get('subscription_data[metadata][msclkid]')).toBe('msclk');
    expect(dark.get('metadata[source_code]')).toBeNull();
    expect(dark.get('metadata[ph_distinct_id]')).toBeNull();
    expect(dark.get('metadata[plan]')).toBe('plus');
    expect(dark.get('metadata[interval]')).toBe('annual');
    expect(dark.get('metadata[region]')).toBe('CA');
    expect(dark.get('client_reference_id')).toBeNull();

    const lit = directCheckoutForm({ ...shared, env: { FUNNEL_ATTRIBUTION_ENABLED: 'true' } });
    expect(lit.get('metadata[msclkid]')).toBe('msclk');
    expect(lit.get('metadata[source_code]')).toBe('poster-oakville');
    expect(lit.get('subscription_data[metadata][source_code]')).toBe('poster-oakville');
    expect(lit.get('metadata[ph_distinct_id]')).toBe('0123456789abcdef');
    expect(lit.get('subscription_data[metadata][ph_distinct_id]')).toBeNull();

    const email = directCheckoutForm({
      ...shared,
      analyticsDistinctId: 'parent@example.com',
      env: { FUNNEL_ATTRIBUTION_ENABLED: 'true' },
    });
    expect(email.get('metadata[ph_distinct_id]')).toBeNull();

    const web = directCheckoutForm({
      ...shared,
      env: { NEXT_PUBLIC_POSTHOG_WEB_ENABLED: 'true' },
    });
    expect(web.get('metadata[source_code]')).toBe('poster-oakville');
    expect(web.get('metadata[ph_distinct_id]')).toBe('0123456789abcdef');
    expect(web.get('client_reference_id')).toBeNull();
  });

  it('puts the analytics session on the session metadata only, beside a consented distinct id', () => {
    const SESSION = '019a22b6-0000-7000-8000-0000000000e2';
    const form = (over: Partial<Parameters<typeof directCheckoutForm>[0]>) =>
      directCheckoutForm({
        priceId: 'price_plus_cad',
        tier: 'plus',
        sku: 'promo_plus_annual',
        currency: 'CAD',
        successUrl: 'https://www.villagehale.com/checkout/success?session_id={CHECKOUT_SESSION_ID}',
        cancelUrl: 'https://www.villagehale.com/pricing?checkout=cancelled',
        proofHash: 'a'.repeat(64),
        locale: 'en',
        analyticsDistinctId: '0123456789abcdef',
        analyticsSessionId: SESSION,
        env: { NEXT_PUBLIC_POSTHOG_WEB_ENABLED: 'true' },
        ...over,
      });
    expect(form({}).get('metadata[ph_session_id]')).toBe(SESSION);
    expect(form({}).get('subscription_data[metadata][ph_session_id]')).toBeNull();
    for (const over of [
      { env: {} },
      { analyticsDistinctId: null },
      { analyticsDistinctId: 'parent@example.com' },
      { analyticsSessionId: 'cs_test_session_id' },
    ]) {
      expect(form(over).get('metadata[ph_session_id]')).toBeNull();
    }
  });

  it('puts the pricing headline on the session metadata only, beside a consented distinct id', () => {
    const form = (over: Partial<Parameters<typeof directCheckoutForm>[0]>) =>
      directCheckoutForm({
        priceId: 'price_max_cad',
        tier: 'family',
        sku: 'promo_max_annual',
        currency: 'CAD',
        successUrl: 'https://www.villagehale.com/checkout/success?session_id={CHECKOUT_SESSION_ID}',
        cancelUrl: 'https://www.villagehale.com/pricing?checkout=cancelled',
        proofHash: 'a'.repeat(64),
        locale: 'en',
        analyticsDistinctId: '0123456789abcdef',
        pricingHeadline: 'mental_load',
        env: { NEXT_PUBLIC_POSTHOG_WEB_ENABLED: 'true' },
        ...over,
      });
    expect(form({}).get('metadata[pricing_headline]')).toBe('mental_load');
    expect(form({}).get('subscription_data[metadata][pricing_headline]')).toBeNull();
    for (const over of [
      { env: {} },
      { analyticsDistinctId: null },
      { analyticsDistinctId: 'parent@example.com' },
      { pricingHeadline: null },
    ]) {
      expect(form(over).has('metadata[pricing_headline]')).toBe(false);
    }
  });

  it('puts its own name for the checkout on the session metadata only, beside a consented distinct id', () => {
    const REF = '0123456789abcdef0123456789abcdef';
    const form = (over: Partial<Parameters<typeof directCheckoutForm>[0]>) =>
      directCheckoutForm({
        priceId: 'price_plus_cad',
        tier: 'plus',
        sku: 'promo_plus_annual',
        currency: 'CAD',
        successUrl: 'https://www.villagehale.com/checkout/success?session_id={CHECKOUT_SESSION_ID}',
        cancelUrl: 'https://www.villagehale.com/pricing?checkout=cancelled',
        proofHash: 'a'.repeat(64),
        locale: 'en',
        analyticsDistinctId: '0123456789abcdef',
        checkoutRef: REF,
        env: { NEXT_PUBLIC_POSTHOG_WEB_ENABLED: 'true' },
        ...over,
      });
    expect(form({}).get('metadata[checkout_ref]')).toBe(REF);
    expect(form({}).get('subscription_data[metadata][checkout_ref]')).toBeNull();
    for (const over of [
      { env: {} },
      { analyticsDistinctId: null },
      { analyticsDistinctId: 'parent@example.com' },
      { checkoutRef: 'parent@example.com' },
    ]) {
      expect(form(over).get('metadata[checkout_ref]')).toBeNull();
    }
  });
});

describe('GET /api/checkout', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
    for (const [key, value] of Object.entries(PROMO)) vi.stubEnv(key, value);
    vi.stubEnv('STRIPE_SECRET_KEY', 'sk_test_example');
    vi.stubEnv('CHECKOUT_NEEDS_TAP_ENABLED', '');
    vi.stubEnv('FUNNEL_ATTRIBUTION_ENABLED', '');
    vi.stubEnv('NEXT_PUBLIC_POSTHOG_WEB_ENABLED', '');
    vi.stubEnv('NEXT_PUBLIC_POSTHOG_KEY', '');
    vi.stubEnv('POSTHOG_PROJECT_API_KEY', '');
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  function request(tier: string, country?: string, extra?: Record<string, string>, search = '') {
    const headers = new Headers(extra);
    if (country) headers.set('x-vercel-ip-country', country);
    return new Request(
      `https://preview.villagehale.com/api/checkout?tier=${tier}${search}&gclid=click`,
      { method: 'POST', headers, body: new URLSearchParams({ tap: TAP }).toString() },
    );
  }

  it('charges the monthly v2 id when interval=monthly and keeps the sale id otherwise', async () => {
    const bodies: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init: RequestInit) => {
        bodies.push(String(init?.body));
        return new Response(
          JSON.stringify({
            url: 'https://checkout.stripe.com/c/pay/cs_test_mo',
            amount_total: 1500,
          }),
          { status: 200 },
        );
      }),
    );
    vi.stubEnv('STRIPE_PRICE_V2_FAMILY_MONTHLY_CAD', 'price_v2_plus_cad');
    vi.stubEnv('STRIPE_PRICE_V2_FAMILY_PLUS_MONTHLY_CAD', 'price_v2_max_cad');
    vi.stubEnv('STRIPE_PRICE_PLUS_MONTHLY', 'price_list_mo');
    vi.stubEnv('STRIPE_PRICE_V2_FAMILY_ANNUAL_CAD', 'price_v2_year_cad');
    vi.stubEnv('PRICING_V2_ENABLED', 'true');

    const monthly = await POST(request('plus', 'CA', undefined, '&interval=monthly'));
    expect(monthly.status).toBe(303);
    const plus = new URLSearchParams(bodies[0]);
    expect(plus.get('line_items[0][price]')).toBe('price_v2_plus_cad');
    expect(plus.get('metadata[sku]')).toBe('family_monthly');
    expect(plus.get('metadata[plan]')).toBe('plus');
    expect(plus.get('metadata[interval]')).toBe('monthly');

    const maxRes = await POST(request('max', 'CA', undefined, '&interval=monthly'));
    expect(maxRes.status).toBe(303);
    const max = new URLSearchParams(bodies[1]);
    expect(max.get('line_items[0][price]')).toBe('price_v2_max_cad');
    expect(max.get('metadata[plan]')).toBe('max');
    expect(max.get('metadata[sku]')).toBe('family_plus_monthly');

    vi.setSystemTime(JUST_AFTER);
    const retired = await POST(request('plus', 'CA'));
    expect(retired.status).toBe(409);
    expect(await retired.json()).toEqual({ error: 'sku_retired' });

    const familyAnnual = await POST(
      new Request(
        'https://preview.villagehale.com/api/checkout?plan=family&gclid=click',
        {
          method: 'POST',
          headers: { 'x-vercel-ip-country': 'CA' },
          body: new URLSearchParams({ tap: TAP }).toString(),
        },
      ),
    );
    expect(familyAnnual.status).toBe(303);
    const sale = new URLSearchParams(bodies[2]);
    expect(sale.get('line_items[0][price]')).toBe('price_v2_year_cad');
    expect(sale.get('metadata[sku]')).toBe('family_annual');
    expect(sale.get('metadata[plan]')).toBe('family');
    expect(sale.get('metadata[interval]')).toBe('annual');

    const familyMonthly = await POST(
      new Request(
        'https://preview.villagehale.com/api/checkout?plan=family&interval=monthly&gclid=click',
        {
          method: 'POST',
          headers: { 'x-vercel-ip-country': 'CA' },
          body: new URLSearchParams({ tap: TAP }).toString(),
        },
      ),
    );
    expect(familyMonthly.status).toBe(303);
    expect(new URLSearchParams(bodies[3]).get('line_items[0][price]')).toBe('price_v2_plus_cad');
    expect(new URLSearchParams(bodies[3]).get('metadata[plan]')).toBe('family');

    vi.stubEnv('STRIPE_PRICE_V2_FAMILY_MONTHLY_CAD', '');
    const missing = await POST(
      new Request(
        'https://preview.villagehale.com/api/checkout?plan=family&interval=monthly&gclid=click',
        {
          method: 'POST',
          headers: { 'x-vercel-ip-country': 'CA' },
          body: new URLSearchParams({ tap: TAP }).toString(),
        },
      ),
    );
    expect(missing.status).toBe(501);
    expect(bodies).toHaveLength(4);
  });

  it('redirects CA Plus and US Max at the promo price, with a required phone and no family', async () => {
    const bodies: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init: RequestInit) => {
        bodies.push(String(init.body));
        return new Response(
          JSON.stringify({ url: 'https://checkout.stripe.com/c/pay/cs_test_abc' }),
          {
            status: 200,
          },
        );
      }),
    );
    const ca = await POST(request('plus', 'CA'));
    expect(ca.status).toBe(303);
    expect(ca.headers.get('location')).toBe('https://checkout.stripe.com/c/pay/cs_test_abc');
    const plus = new URLSearchParams(bodies[0]);
    expect(plus.get('line_items[0][price]')).toBe('price_plus_cad');
    expect(plus.get('metadata[tier]')).toBe('plus');
    expect(plus.get('metadata[plan]')).toBe('plus');
    expect(plus.get('metadata[interval]')).toBe('annual');
    expect(plus.get('metadata[region]')).toBe('CA');
    expect(plus.get('metadata[source]')).toBe('pricing_direct');
    expect(plus.get('phone_number_collection[enabled]')).toBe('true');
    expect(plus.get('custom_text[submit][message]')).toBe(
      "First-year price. Renews at $159/yr. Full refund anytime if it's not for you. Hale texts you here.",
    );
    expect(plus.get('payment_method_types[0]')).toBe('card');
    expect(plus.get('payment_method_types[1]')).toBe('link');
    expect(plus.get('metadata[familyId]')).toBeNull();
    expect(plus.get('client_reference_id')).toBeNull();
    expect(plus.get('metadata[gclid]')).toBe('click');
    expect(plus.get('success_url')).toBe(
      'https://preview.villagehale.com/checkout/success?session_id={CHECKOUT_SESSION_ID}',
    );
    expect(plus.get('cancel_url')).toBe(
      'https://preview.villagehale.com/pricing?checkout=cancelled',
    );

    const us = await POST(request('max', 'US'));
    expect(us.status).toBe(303);
    const max = new URLSearchParams(bodies[1]);
    expect(max.get('line_items[0][price]')).toBe('price_max_usd');
    expect(max.get('metadata[tier]')).toBe('family');
    expect(max.get('metadata[plan]')).toBe('max');
    expect(max.get('metadata[interval]')).toBe('annual');
    expect(max.get('metadata[region]')).toBe('US');
    expect(max.get('metadata[currency]')).toBe('USD');
    expect(max.get('custom_text[submit][message]')).toBe(
      "First-year price. Renews at $259/yr. Full refund anytime if it's not for you. Hale texts you here.",
    );
  });

  it.each([
    ['the redirect', undefined, 303],
    ['the consented JSON answer', { 'x-hale-checkout': 'json' }, 200],
  ])('sets this browser’s proof on %s, and Stripe holds its hash', async (_name, extra, status) => {
    const bodies: URLSearchParams[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init: RequestInit) => {
        if (!String(url).startsWith('https://api.stripe.com/')) return Response.json({});
        bodies.push(new URLSearchParams(String(init.body)));
        return Response.json({
          id: `cs_test_proof_${bodies.length}`,
          url: 'https://checkout.stripe.com/c/pay/cs_test_abc',
        });
      }),
    );
    const names = new Set<string>();
    for (const n of [1, 2]) {
      const res = await POST(request('plus', 'CA', extra));
      expect(res.status).toBe(status);
      const set = res.headers.getSetCookie();
      const values = new Set(set.map((cookie) => cookie.split(';')[0]));
      expect(values.size).toBe(1);
      const [name = '', value = ''] = [...values][0]?.split('=') ?? [];
      names.add(name);
      const [id, nonce = '', returned] = value.split('.');
      expect(id).toBe(`cs_test_proof_${n}`);
      expect(nonce).toMatch(/^[A-Za-z0-9_-]{43}$/);
      expect(returned).toBe('');
      expect(bodies[n - 1]?.get('metadata[checkout_proof_sha256]')).toBe(
        createHash('sha256').update(nonce).digest('hex'),
      );
      expect(bodies[n - 1]?.toString()).not.toContain(nonce);
      expect(res.headers.get('location') ?? '').not.toContain(nonce);
      expect(await res.text()).not.toContain(nonce);
    }
    expect(names.size).toBe(2);
  });

  it('does not mint a session for a prefetch, a country outside US and CA, or a missing price', async () => {
    const fetchImpl = vi.fn();
    vi.stubGlobal('fetch', fetchImpl);
    const prefetch = await GET(
      new Request('https://preview.villagehale.com/api/checkout?tier=plus', {
        headers: { purpose: 'prefetch', 'x-vercel-ip-country': 'CA' },
      }),
    );
    expect(prefetch.status).toBe(204);
    const linked = await GET(
      new Request('https://preview.villagehale.com/api/checkout?tier=plus', {
        headers: { 'x-vercel-ip-country': 'CA', 'user-agent': 'Slackbot-LinkExpanding 1.0' },
      }),
    );
    expect(linked.status).toBe(303);
    expect(linked.headers.get('location')).toBe('https://preview.villagehale.com/pricing');
    const outside = await POST(request('plus', 'MX'));
    expect(outside.status).toBe(403);
    vi.stubEnv('STRIPE_PRICE_PROMO_PLUS_ANNUAL_CAD', '');
    const missing = await POST(request('plus', 'CA'));
    expect(missing.status).toBe(501);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('passes source_code and msclkid into Stripe metadata and records checkout_started on the session', async () => {
    vi.stubEnv('FUNNEL_ATTRIBUTION_ENABLED', 'true');
    vi.stubEnv('NEXT_PUBLIC_POSTHOG_KEY', 'ph_test_key');
    const calls: Array<{ url: string; body: string }> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init: RequestInit) => {
        calls.push({ url: String(url), body: String(init.body) });
        if (String(url).includes('api.stripe.com')) {
          return new Response(
            JSON.stringify({
              id: 'cs_test_attr',
              url: 'https://checkout.stripe.com/c/pay/cs_test_attr',
            }),
            { status: 200 },
          );
        }
        return new Response('ok', { status: 200 });
      }),
    );
    const headers = new Headers({
      'x-vercel-ip-country': 'CA',
      'x-hale-checkout': 'json',
      'x-hale-checkout-ids':
        'ph_distinct_id=0123456789abcdef&ph_session_id=019a22b6-0000-7000-8000-0000000000e2',
    });
    const res = await GET(
      new Request(
        'https://preview.villagehale.com/api/checkout?tier=plus&msclkid=msclk&source_code=poster-oakville',
        { headers },
      ),
    );
    expect(res.status).toBe(200);
    const stripe = calls.find((call) => call.url.includes('api.stripe.com'));
    const form = new URLSearchParams(stripe?.body);
    expect(form.get('metadata[msclkid]')).toBe('msclk');
    expect(form.get('metadata[source_code]')).toBe('poster-oakville');
    expect(form.get('metadata[ph_distinct_id]')).toBe('0123456789abcdef');
    expect(form.get('metadata[ph_session_id]')).toBe('019a22b6-0000-7000-8000-0000000000e2');
    const ref = form.get('metadata[checkout_ref]');
    expect(ref).toMatch(/^[0-9a-f]{32}$/);
    const captures = calls
      .filter((call) => call.url.includes('/capture/'))
      .map(
        (call) =>
          JSON.parse(call.body) as {
            event?: string;
            distinct_id?: string;
            properties?: Record<string, unknown>;
          },
      );
    const started = captures.find((call) => call.event === 'checkout_started');
    const alias = captures.find((call) => call.event === '$create_alias');
    expect(started?.properties?.$session_id).toBe('019a22b6-0000-7000-8000-0000000000e2');
    expect(started?.properties?.checkout_ref).toBe(ref);
    expect(started?.distinct_id).toBe('0123456789abcdef');
    expect(started?.distinct_id).not.toContain('cs_test_attr');
    expect(started?.properties).not.toHaveProperty('identity_fallback');
    expect(started?.properties).toMatchObject({
      plan: 'plus',
      tier: 'plus',
      sku: 'promo_plus_annual',
      interval: 'annual',
      currency: 'CAD',
      region: 'CA',
      msclkid: 'msclk',
      source_code: 'poster-oakville',
    });
    expect(JSON.stringify(started)).not.toContain('ph_distinct_id');
    expect(JSON.stringify(started)).not.toContain('@');
    expect(alias).toBeUndefined();
  });

  it('creates nothing for a click fetch that has a session id and no distinct id', async () => {
    vi.stubEnv('NEXT_PUBLIC_POSTHOG_WEB_ENABLED', 'true');
    vi.stubEnv('NEXT_PUBLIC_POSTHOG_KEY', 'ph_test_key');
    const fetchImpl = vi.fn();
    vi.stubGlobal('fetch', fetchImpl);
    const res = await GET(
      new Request('https://preview.villagehale.com/api/checkout?tier=plus', {
        headers: {
          'x-vercel-ip-country': 'CA',
          'x-hale-checkout': 'json',
          'x-hale-checkout-ids': 'ph_session_id=019a22b6-0000-7000-8000-0000000000e2',
        },
      }),
    );
    expect(res.status).toBe(303);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it.each<[string, string, Record<string, string>]>([
    ['an address', '&ph_distinct_id=0123456789abcdef', { 'x-hale-checkout': 'json' }],
    ['a plain link, whatever its headers', '', {}],
  ])('reads no analytics id from %s', async (_name, query, headers) => {
    vi.stubEnv('NEXT_PUBLIC_POSTHOG_WEB_ENABLED', 'true');
    vi.stubEnv('NEXT_PUBLIC_POSTHOG_KEY', 'ph_test_key');
    const bodies: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init?: RequestInit) => {
        bodies.push(decodeURIComponent(String(init?.body ?? '')));
        return Response.json({
          id: 'cs_test_address',
          url: 'https://checkout.stripe.com/c/pay/cs_test_address',
        });
      }),
    );
    const send = (over: Record<string, string>) =>
      GET(
        new Request(`https://preview.villagehale.com/api/checkout?tier=plus${query}`, {
          headers: { 'x-vercel-ip-country': 'CA', ...headers, ...over },
        }),
      );
    await send(query ? {} : { 'x-hale-checkout-ids': 'ph_distinct_id=0123456789abcdef' });
    expect(bodies.some((body) => body.includes('checkout_started'))).toBe(false);
    expect(bodies.join('\n')).not.toMatch(/0123456789abcdef|ph_distinct_id|checkout_ref/);
    // Control: the same id, sent the one way that counts.
    await send({
      'x-hale-checkout': 'json',
      'x-hale-checkout-ids':
        'ph_distinct_id=0123456789abcdef&ph_session_id=019a22b6-0000-7000-8000-0000000000e2',
    });
    expect(bodies.join('\n')).toContain('metadata[ph_distinct_id]=0123456789abcdef');
    expect(bodies.join('\n')).toContain('checkout_ref');
  });

  it('flushes checkout_started before the redirect when only the web analytics flag is on', async () => {
    vi.stubEnv('NEXT_PUBLIC_POSTHOG_WEB_ENABLED', 'true');
    vi.stubEnv('NEXT_PUBLIC_POSTHOG_KEY', 'ph_test_key');
    let releaseCapture: () => void = () => undefined;
    const captureHeld = new Promise<void>((resolve) => {
      releaseCapture = resolve;
    });
    const calls: Array<{ url: string; body: string }> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        const body = String(init?.body ?? '');
        calls.push({ url: String(url), body });
        if (String(url).includes('api.stripe.com')) {
          return new Response(
            JSON.stringify({
              id: 'cs_test_flush',
              url: 'https://checkout.stripe.com/c/pay/cs_test_flush',
              amount_total: 5900,
              currency: 'cad',
            }),
            { status: 200 },
          );
        }
        if (body.includes('checkout_started')) await captureHeld;
        return new Response('{"status":"Ok"}', { status: 200 });
      }),
    );
    let settled = false;
    const pending = POST(
      new Request(
        'https://preview.villagehale.com/api/checkout?tier=plus&utm_source=meta&utm_campaign=bf26&source_code=poster-oakville',
        {
          method: 'POST',
          headers: { 'x-vercel-ip-country': 'CA' },
          body: new URLSearchParams({ tap: TAP }).toString(),
        },
      ),
    ).then((res) => {
      settled = true;
      return res;
    });
    await vi.waitFor(() => {
      expect(calls.some((call) => call.body.includes('checkout_started'))).toBe(true);
    });
    expect(settled).toBe(false);
    const stripe = calls.find((call) => call.url.includes('api.stripe.com'));
    const form = new URLSearchParams(stripe?.body);
    expect(form.get('metadata[plan]')).toBe('plus');
    expect(form.get('metadata[interval]')).toBe('annual');
    expect(form.get('metadata[region]')).toBe('CA');
    expect(form.get('metadata[source_code]')).toBe('poster-oakville');
    expect(form.get('client_reference_id')).toBeNull();
    const started = JSON.parse(
      calls.find((call) => call.body.includes('checkout_started'))?.body ?? '{}',
    ) as { event?: string; distinct_id?: string; properties?: Record<string, unknown> };
    expect(started.event).toBe('checkout_started');
    expect(started.distinct_id).toMatch(/^fb_[0-9a-f]{32}$/);
    expect(started.properties).toMatchObject({ identity_fallback: true, is_internal: true });
    expect(started.properties).toMatchObject({
      plan: 'plus',
      tier: 'plus',
      sku: 'promo_plus_annual',
      interval: 'annual',
      currency: 'CAD',
      region: 'CA',
      amount: 59,
      value: 59,
      utm_source: 'meta',
      utm_campaign: 'bf26',
      source_code: 'poster-oakville',
    });
    expect(JSON.stringify(started)).not.toContain('ph_distinct_id');
    releaseCapture();
    const res = await pending;
    expect(res.status).toBe(303);
    expect(res.headers.get('location')).toBe('https://checkout.stripe.com/c/pay/cs_test_flush');
  });

  it('stores fbp and fbc on the session and sends InitiateCheckout with that session id', async () => {
    vi.stubEnv('META_CAPI_ENABLED', 'true');
    vi.stubEnv('NEXT_PUBLIC_META_PIXEL_ID', '2041301346827688');
    vi.stubEnv('META_CAPI_ACCESS_TOKEN', 'token');
    const calls: Array<{ url: string; body: string }> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        calls.push({ url: String(url), body: String(init?.body) });
        if (String(url).includes('api.stripe.com')) {
          return new Response(
            JSON.stringify({
              id: 'cs_test_ads',
              url: 'https://checkout.stripe.com/c/pay/cs_test_ads',
              amount_total: 5900,
              currency: 'cad',
            }),
            { status: 200 },
          );
        }
        return new Response('{}', { status: 200 });
      }),
    );
    const headers = new Headers({
      'x-vercel-ip-country': 'CA',
      'x-hale-checkout': 'json',
      'x-hale-checkout-ids':
        'ph_distinct_id=0123456789abcdef&ph_session_id=019a22b6-0000-7000-8000-0000000000e2',
      cookie: '_fbp=fb.1.1.cookie; _fbc=fb.1.9.fromcookie',
      referer: 'https://www.villagehale.com/pricing?tier=plus',
      'user-agent': 'Mozilla/5.0 HaleTest',
      'x-forwarded-for': '203.0.113.9',
    });
    const res = await GET(
      new Request('https://preview.villagehale.com/api/checkout?tier=plus&fbclid=ClickFace', {
        headers,
      }),
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      url: 'https://checkout.stripe.com/c/pay/cs_test_ads',
      sessionId: 'cs_test_ads',
      value: 59,
      currency: 'CAD',
    });
    const stripe = new URLSearchParams(
      calls.find((call) => call.url.includes('api.stripe.com'))?.body,
    );
    expect(stripe.get('metadata[fbp]')).toBe('fb.1.1.cookie');
    expect(stripe.get('metadata[fbc]')).toBe('fb.1.9.fromcookie');
    expect(stripe.get('metadata[fbclid]')).toBe('ClickFace');
    expect(stripe.get('metadata[client_ip]')).toBe('203.0.113.9');
    expect(stripe.get('subscription_data[metadata][fbp]')).toBeNull();
    expect(stripe.get('subscription_data[metadata][fbc]')).toBeNull();
    const capi = calls.find((call) => call.url.includes('graph.facebook.com'));
    const body = JSON.parse(capi?.body ?? '{}') as {
      data: Array<{
        event_name: string;
        event_id: string;
        event_source_url: string;
        user_data: Record<string, string>;
        custom_data: { value: number; currency: string };
      }>;
    };
    expect(body.data[0]).toMatchObject({
      event_name: 'InitiateCheckout',
      event_id: checkoutEventId('cs_test_ads'),
      event_source_url: 'https://www.villagehale.com/pricing',
      custom_data: { value: 59, currency: 'CAD' },
      user_data: {
        fbp: 'fb.1.1.cookie',
        fbc: 'fb.1.9.fromcookie',
        client_ip_address: '203.0.113.9',
        client_user_agent: 'Mozilla/5.0 HaleTest',
      },
    });
    expect(JSON.stringify(body)).not.toContain('@');
    expect(body.data[0]?.user_data).not.toHaveProperty('em');
  });

  it('builds fbc from fbclid when the click cookie is missing', async () => {
    vi.stubEnv('META_CAPI_ENABLED', 'true');
    vi.stubEnv('NEXT_PUBLIC_META_PIXEL_ID', '2041301346827688');
    vi.stubEnv('META_CAPI_ACCESS_TOKEN', 'token');
    const calls: Array<{ url: string; body: string }> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        calls.push({ url: String(url), body: String(init?.body) });
        if (String(url).includes('api.stripe.com')) {
          return new Response(
            JSON.stringify({
              id: 'cs_test_fbclid',
              url: 'https://checkout.stripe.com/c/pay/cs_test_fbclid',
              amount_total: 3900,
              currency: 'usd',
            }),
            { status: 200 },
          );
        }
        return new Response('{}', { status: 200 });
      }),
    );
    const res = await POST(
      new Request('https://preview.villagehale.com/api/checkout?tier=plus&fbclid=ClickFace', {
        method: 'POST',
        headers: { 'x-vercel-ip-country': 'US' },
        body: new URLSearchParams({ tap: TAP }).toString(),
      }),
    );
    expect(res.status).toBe(303);
    const stripe = new URLSearchParams(
      calls.find((call) => call.url.includes('api.stripe.com'))?.body,
    );
    expect(stripe.get('metadata[fbc]')).toMatch(/^fb\.1\.\d+\.ClickFace$/);
    expect(stripe.get('metadata[fbp]')).toBeNull();
    expect(calls.some((call) => call.url.includes('graph.facebook.com'))).toBe(false);
  });

  it('picks the BF price only inside the window, and ignores preview overrides in production', async () => {
    const bodies: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init: RequestInit) => {
        bodies.push(String(init.body));
        return new Response(
          JSON.stringify({
            url: 'https://checkout.stripe.com/c/pay/cs_test_bf',
            amount_total: 3900,
          }),
          { status: 200 },
        );
      }),
    );
    vi.stubEnv('STRIPE_PRICE_BF_PLUS_ANNUAL_CAD', 'price_bf_plus_cad');
    vi.stubEnv('VERCEL_ENV', 'preview');
    vi.setSystemTime(new Date('2026-11-27T05:00:00.000Z'));
    const inside = await POST(request('plus', 'CA'));
    expect(inside.status).toBe(303);
    expect(inside.headers.get('x-hale-price-id')).toBe('price_bf_plus_cad');
    expect(inside.headers.get('x-hale-amount-total')).toBe('3900');
    expect(new URLSearchParams(bodies[0]).get('line_items[0][price]')).toBe('price_bf_plus_cad');

    vi.setSystemTime(new Date('2026-11-27T04:59:59.000Z'));
    const before = await POST(request('plus', 'CA'));
    expect(before.status).toBe(303);
    expect(new URLSearchParams(bodies[1]).get('line_items[0][price]')).toBe('price_plus_cad');

    vi.setSystemTime(new Date('2026-11-26T18:00:00.000Z'));
    vi.stubEnv('VERCEL_ENV', 'production');
    vi.stubEnv('BLACK_FRIDAY_NOW_OVERRIDE', '2026-11-27T12:00:00.000Z');
    const production = await POST(
      request('plus', 'CA', undefined, '&bf=1&bf_now=2026-11-27T12:00:00.000Z'),
    );
    expect(production.status).toBe(303);
    expect(new URLSearchParams(bodies[2]).get('line_items[0][price]')).toBe('price_plus_cad');
    expect(production.headers.get('x-hale-price-id')).toBeNull();

    vi.stubEnv('VERCEL_ENV', 'preview');
    const forced = await POST(request('plus', 'CA', undefined, '&bf=1'));
    expect(forced.status).toBe(303);
    expect(forced.headers.get('x-hale-price-id')).toBe('price_bf_plus_cad');
    expect(new URLSearchParams(bodies[3]).get('line_items[0][price]')).toBe('price_bf_plus_cad');

    vi.stubEnv('STRIPE_PRICE_BF_PLUS_ANNUAL_USD', 'price_bf_plus_usd');
    const previewCad = await POST(request('plus', 'US', undefined, '&bf=1&country=CA'));
    expect(previewCad.status).toBe(303);
    expect(new URLSearchParams(bodies[4]).get('line_items[0][price]')).toBe('price_bf_plus_cad');

    vi.stubEnv('VERCEL_ENV', 'production');
    vi.setSystemTime(new Date('2026-11-27T12:00:00.000Z'));
    const productionCountry = await POST(request('plus', 'US', undefined, '&country=CA&bf=1'));
    expect(productionCountry.status).toBe(303);
    expect(new URLSearchParams(bodies[5]).get('line_items[0][price]')).toBe('price_bf_plus_usd');
    expect(productionCountry.headers.get('x-hale-price-id')).toBeNull();
  });
});

describe('first-year line on Stripe Checkout (Barton, 2026-12-01 2:53 PM ET)', () => {
  it('leads a sale checkout with the first-year price and the regular renewal, in the page language', () => {
    const msg = (locale: 'en' | 'fr' | 'zh', tier: 'plus' | 'family', currency: 'CAD' | 'USD') =>
      directCheckoutSubmitMessage({
        locale,
        tier,
        sku: tier === 'family' ? 'promo_max_annual' : 'promo_plus_annual',
        currency,
      });
    expect(msg('en', 'plus', 'CAD')).toBe(
      "First-year price. Renews at $159/yr. Full refund anytime if it's not for you. Hale texts you here.",
    );
    expect(msg('en', 'family', 'CAD').startsWith('First-year price. Renews at $329/yr.')).toBe(
      true,
    );
    expect(msg('en', 'plus', 'USD').startsWith('First-year price. Renews at $119/yr.')).toBe(true);
    expect(msg('en', 'family', 'USD').startsWith('First-year price. Renews at $259/yr.')).toBe(
      true,
    );
    expect(msg('fr', 'plus', 'CAD')).toBe(
      'Prix de la première année. Se renouvelle à 159 $/an. Remboursement complet en tout temps si ce n’est pas pour toi. Hale t’écrit ici.',
    );
    expect(msg('zh', 'family', 'USD')).toBe(
      '首年价格。之后每年按 $259 续订。不合适可随时全额退款。Hale 会在这里给你发消息。',
    );
  });

  it('adds no first-year line to a regular-price checkout', () => {
    expect(
      directCheckoutSubmitMessage({
        locale: 'en',
        tier: 'plus',
        sku: 'plus_annual',
        currency: 'CAD',
      }),
    ).toBe("Full refund anytime if it's not for you. Hale texts you here.");
  });
});
