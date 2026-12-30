import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const createMock = vi.fn();
const resolveFamilyMock = vi.fn();
const clientMock = { createCheckoutSession: vi.fn() };
const dbState = vi.hoisted(() => ({
  events: [] as Array<{ id: string }>,
  planTier: 'free' as string,
}));

vi.mock('~/auth', () => ({
  auth: async () => ({ user: { id: 'auth-1', email: 'p@example.com' } }),
}));
vi.mock('~/lib/db', () => ({
  db: () => ({
    select: (fields?: Record<string, unknown>) => ({
      from: () => ({
        limit: async () => dbState.events,
        where: () => ({
          limit: async () =>
            fields && 'planTier' in fields ? [{ planTier: dbState.planTier }] : dbState.events,
        }),
      }),
    }),
  }),
}));
vi.mock('~/lib/family', () => ({
  resolveFamilyForUser: (...args: unknown[]) => resolveFamilyMock(...args),
}));
vi.mock('~/lib/billing/create-checkout', () => ({
  createBillingCheckout: (...args: unknown[]) => createMock(...args),
}));
vi.mock('~/lib/billing/stripe-client', () => ({
  stripeCheckoutClientFromEnv: () => clientMock,
}));

async function post(body: unknown, headers: Record<string, string> = {}) {
  const { POST } = await import('./route');
  return POST(
    new Request('https://app.example.com/api/billing/checkout', {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify(body),
    }),
  );
}

describe('POST /api/billing/checkout', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-15T12:00:00-05:00'));
    vi.stubEnv('PLAN_V2_ENABLED', undefined);
    vi.stubEnv('PRICING_V2_ENABLED', undefined);
    vi.stubEnv('GLOBAL_CONFIG', undefined);
    vi.stubEnv('EDGE_CONFIG', undefined);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.resetModules();
    vi.unstubAllEnvs();
    createMock.mockReset();
    resolveFamilyMock.mockReset();
    dbState.events = [];
    dbState.planTier = 'free';
  });

  it('404s when HOLIDAY_PROMO_ENABLED is off (the dormant default)', async () => {
    const res = await post({ period: 'annual' });
    expect(res.status).toBe(404);
    expect(createMock).not.toHaveBeenCalled();
  });

  it('selects Plus promo USD for a US visitor during the window and threads UTMs', async () => {
    vi.stubEnv('HOLIDAY_PROMO_ENABLED', 'true');
    vi.stubEnv('STRIPE_PRICE_PROMO_PLUS_ANNUAL_USD', 'price_plus_usd');
    vi.stubEnv('STRIPE_SECRET_KEY', 'sk_test');
    vi.stubEnv('APP_URL', 'https://app.example.com');
    createMock.mockResolvedValue({
      status: 'created',
      url: 'https://checkout.stripe.com/c/pay/cs_1',
    });

    const res = await post(
      { period: 'annual', gclid: 'Click1', utm_source: 'google' },
      { 'x-vercel-ip-country': 'US', cookie: '_fbp=fb.1.1.cookie' },
    );

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ url: 'https://checkout.stripe.com/c/pay/cs_1' });
    expect(createMock).toHaveBeenCalledTimes(1);
    const arg = createMock.mock.calls[0]?.[0] as {
      priceId: string;
      sku: string;
      currency: string;
      period: string;
      attribution: { gclid?: string; utm_source?: string };
      adsContext?: { fbp?: string; clientIp?: string; clientUserAgent?: string };
    };
    expect(arg.priceId).toBe('price_plus_usd');
    expect(arg.sku).toBe('promo_plus_annual');
    expect(arg.currency).toBe('USD');
    expect(arg.period).toBe('annual');
    expect(arg.attribution).toMatchObject({ gclid: 'Click1', utm_source: 'google' });
    expect(arg.adsContext).toMatchObject({ fbp: 'fb.1.1.cookie' });
  });

  it('selects Plus promo CAD when the geo header is missing', async () => {
    vi.stubEnv('HOLIDAY_PROMO_ENABLED', 'true');
    vi.stubEnv('STRIPE_PRICE_PROMO_PLUS_ANNUAL_CAD', 'price_plus_cad');
    vi.stubEnv('STRIPE_SECRET_KEY', 'sk_test');
    vi.stubEnv('APP_URL', 'https://app.example.com');
    createMock.mockResolvedValue({
      status: 'created',
      url: 'https://checkout.stripe.com/c/pay/cs_1',
    });

    const res = await post({ period: 'annual' });
    expect(res.status).toBe(200);
    const arg = createMock.mock.calls[0]?.[0] as { priceId: string; currency: string };
    expect(arg.priceId).toBe('price_plus_cad');
    expect(arg.currency).toBe('CAD');
  });

  it('refuses a promo confirmation whose shown currency no longer matches geo', async () => {
    vi.stubEnv('HOLIDAY_PROMO_ENABLED', 'true');
    vi.stubEnv('STRIPE_PRICE_PROMO_PLUS_ANNUAL_CAD', 'price_plus_cad');
    vi.stubEnv('STRIPE_SECRET_KEY', 'sk_test');
    vi.stubEnv('APP_URL', 'https://app.example.com');

    const res = await post(
      { period: 'annual', offer: 'founding', expectedCurrency: 'CAD' },
      { 'x-vercel-ip-country': 'US' },
    );
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: 'currency_changed' });
    expect(createMock).not.toHaveBeenCalled();
  });

  it('does not reopen the promo after the cutoff when pricing v2 is killed', async () => {
    vi.stubEnv('HOLIDAY_PROMO_ENABLED', 'true');
    vi.stubEnv('PRICING_V2_ENABLED', 'false');
    vi.stubEnv('PROMO_FOUNDING_ENDS_AT', '2020-01-01T00:00:00Z');
    vi.stubEnv('STRIPE_PRICE_PROMO_PLUS_ANNUAL_CAD', 'price_plus_cad');
    vi.stubEnv('STRIPE_PRICE_V2_FAMILY_ANNUAL_CAD', 'price_family_yr_cad');
    vi.stubEnv('STRIPE_SECRET_KEY', 'sk_test');
    vi.stubEnv('APP_URL', 'https://app.example.com');
    createMock.mockResolvedValue({
      status: 'created',
      url: 'https://checkout.stripe.com/c/pay/cs_1',
    });

    const res = await post({ period: 'annual', offer: 'promo', expectedCurrency: 'CAD' });
    expect(res.status).toBe(501);
    expect(await res.json()).toEqual({ error: 'stripe_billing_not_live', reason: 'flag_off' });
    expect(createMock).not.toHaveBeenCalled();
  });

  it('rewrites a monthly list request during the window to Plus promo annual', async () => {
    vi.stubEnv('HOLIDAY_PROMO_ENABLED', 'true');
    vi.stubEnv('STRIPE_PRICE_PROMO_PLUS_ANNUAL_CAD', 'price_plus_cad');
    vi.stubEnv('STRIPE_PRICE_PLUS_MONTHLY', 'price_cad_mo');
    vi.stubEnv('STRIPE_SECRET_KEY', 'sk_test');
    vi.stubEnv('APP_URL', 'https://app.example.com');
    createMock.mockResolvedValue({
      status: 'created',
      url: 'https://checkout.stripe.com/c/pay/cs_1',
    });

    const res = await post({ period: 'monthly', priceId: 'price_cad_mo', tier: 'plus' });
    expect(res.status).toBe(200);
    const arg = createMock.mock.calls[0]?.[0] as { priceId: string; sku: string; period: string };
    expect(arg.priceId).toBe('price_plus_cad');
    expect(arg.sku).toBe('promo_plus_annual');
    expect(arg.period).toBe('annual');
  });

  it('cannot start a monthly or list-price checkout from a crafted POST while the promo is active', async () => {
    vi.stubEnv('HOLIDAY_PROMO_ENABLED', 'true');
    vi.stubEnv('STRIPE_PRICE_PROMO_PLUS_ANNUAL_CAD', 'price_plus_cad');
    vi.stubEnv('STRIPE_PRICE_PROMO_PLUS_ANNUAL_USD', 'price_plus_usd');
    vi.stubEnv('STRIPE_PRICE_PROMO_MAX_ANNUAL_CAD', 'price_max_cad');
    vi.stubEnv('STRIPE_PRICE_PROMO_MAX_ANNUAL_USD', 'price_max_usd');
    vi.stubEnv('STRIPE_PRICE_PLUS_MONTHLY', 'price_cad_mo');
    vi.stubEnv('STRIPE_PRICE_PLUS_MONTHLY_USD', 'price_usd_mo');
    vi.stubEnv('STRIPE_PRICE_PLUS_ANNUAL', 'price_cad_yr');
    vi.stubEnv('STRIPE_SECRET_KEY', 'sk_test');
    vi.stubEnv('APP_URL', 'https://app.example.com');
    createMock.mockResolvedValue({
      status: 'created',
      url: 'https://checkout.stripe.com/c/pay/cs_1',
    });

    const cadMonthly = await post({
      period: 'monthly',
      priceId: 'price_cad_mo',
      sku: 'plus_monthly',
      tier: 'plus',
    });
    expect(cadMonthly.status).toBe(200);
    expect(createMock.mock.calls[0]?.[0]).toMatchObject({
      priceId: 'price_plus_cad',
      sku: 'promo_plus_annual',
      period: 'annual',
    });

    const usdMonthly = await post(
      { period: 'monthly', priceId: 'price_usd_mo', sku: 'plus_monthly' },
      { 'x-vercel-ip-country': 'US' },
    );
    expect(usdMonthly.status).toBe(200);
    expect(createMock.mock.calls[1]?.[0]).toMatchObject({
      priceId: 'price_plus_usd',
      sku: 'promo_plus_annual',
      period: 'annual',
    });

    const cadAnnual = await post({ period: 'annual', priceId: 'price_cad_yr', sku: 'plus_annual' });
    expect(cadAnnual.status).toBe(200);
    expect(createMock.mock.calls[2]?.[0]).toMatchObject({
      priceId: 'price_plus_cad',
      sku: 'promo_plus_annual',
    });

    const maxCad = await post({ period: 'annual', tier: 'max' });
    expect(maxCad.status).toBe(200);
    expect(createMock.mock.calls[3]?.[0]).toMatchObject({
      priceId: 'price_max_cad',
      sku: 'promo_max_annual',
      tier: 'family',
    });
  });

  it('charges Family when the promo window has already ended', async () => {
    vi.stubEnv('HOLIDAY_PROMO_ENABLED', 'true');
    vi.stubEnv('PRICING_V2_ENABLED', undefined);
    vi.stubEnv('PROMO_FOUNDING_ENDS_AT', '2020-01-01T00:00:00Z');
    vi.stubEnv('STRIPE_PRICE_V2_FAMILY_ANNUAL_CAD', 'price_family_yr_cad');
    vi.stubEnv('STRIPE_PRICE_V2_FAMILY_ANNUAL_USD', 'price_family_yr_usd');
    vi.stubEnv('STRIPE_PRICE_V2_FAMILY_MONTHLY_CAD', 'price_family_mo_cad');
    vi.stubEnv('STRIPE_PRICE_V2_FAMILY_MONTHLY_USD', 'price_family_mo_usd');
    vi.stubEnv('STRIPE_SECRET_KEY', 'sk_test');
    vi.stubEnv('APP_URL', 'https://app.example.com');
    resolveFamilyMock.mockResolvedValue('fam-1');
    createMock.mockResolvedValue({
      status: 'created',
      url: 'https://checkout.stripe.com/c/pay/cs_1',
    });

    const res = await post({ period: 'annual', tier: 'family' });
    expect(res.status).toBe(200);
    expect(createMock.mock.calls[0]?.[0]).toMatchObject({
      priceId: 'price_family_yr_cad',
      sku: 'family_annual',
    });

    createMock.mockClear();
    const monthly = await post({ period: 'monthly', tier: 'family' });
    expect(monthly.status).toBe(200);
    expect(createMock.mock.calls[0]?.[0]).toMatchObject({
      priceId: 'price_family_mo_cad',
      sku: 'family_monthly',
    });

    createMock.mockClear();
    const usdAnnual = await post(
      { period: 'annual', tier: 'family' },
      { 'x-vercel-ip-country': 'US' },
    );
    expect(usdAnnual.status).toBe(200);
    expect(createMock.mock.calls[0]?.[0]).toMatchObject({
      priceId: 'price_family_yr_usd',
      sku: 'family_annual',
    });

    createMock.mockClear();
    const usdMonthly = await post(
      { period: 'monthly', tier: 'family' },
      { 'x-vercel-ip-country': 'US' },
    );
    expect(usdMonthly.status).toBe(200);
    expect(createMock.mock.calls[0]?.[0]).toMatchObject({
      priceId: 'price_family_mo_usd',
      sku: 'family_monthly',
    });

    createMock.mockClear();
    const retired = await post({ period: 'annual', tier: 'max' });
    expect(retired.status).toBe(409);
    expect(createMock).not.toHaveBeenCalled();
  });

  it('404s when the flag is off and the family is not listed', async () => {
    resolveFamilyMock.mockResolvedValue('fam-other');
    vi.stubEnv('PROMO_PREVIEW_FAMILY_IDS', 'fam-preview');
    vi.stubEnv('STRIPE_PRICE_PROMO_PLUS_ANNUAL_CAD', 'price_plus_cad');
    const res = await post({ period: 'annual' });
    expect(res.status).toBe(404);
    expect(createMock).not.toHaveBeenCalled();
  });

  it('opens Plus promo checkout for a listed preview family while the flag is off', async () => {
    resolveFamilyMock.mockResolvedValue('fam-preview');
    vi.stubEnv('PROMO_PREVIEW_FAMILY_IDS', 'fam-preview');
    vi.stubEnv('STRIPE_PRICE_PROMO_PLUS_ANNUAL_CAD', 'price_plus_cad');
    vi.stubEnv('STRIPE_SECRET_KEY', 'sk_test');
    vi.stubEnv('APP_URL', 'https://app.example.com');
    createMock.mockResolvedValue({
      status: 'created',
      url: 'https://checkout.stripe.com/c/pay/cs_1',
    });

    const res = await post({ period: 'monthly' });
    expect(res.status).toBe(200);
    const arg = createMock.mock.calls[0]?.[0] as { priceId: string; sku: string };
    expect(arg.priceId).toBe('price_plus_cad');
    expect(arg.sku).toBe('promo_plus_annual');
  });

  it('sends a missing header to CAD, refuses MX, and charges the USD price the server derived', async () => {
    vi.stubEnv('HOLIDAY_PROMO_ENABLED', 'true');
    vi.stubEnv('CHECKOUT_SERVER_CURRENCY_ENABLED', 'true');
    vi.stubEnv('STRIPE_PRICE_PROMO_PLUS_ANNUAL_USD', 'price_plus_usd');
    vi.stubEnv('STRIPE_PRICE_PROMO_PLUS_ANNUAL_CAD', 'price_plus_cad');
    vi.stubEnv('STRIPE_SECRET_KEY', 'sk_test');
    vi.stubEnv('APP_URL', 'https://app.example.com');
    createMock.mockResolvedValue({
      status: 'created',
      url: 'https://checkout.stripe.com/c/pay/cs_1',
    });

    const missing = await post({ period: 'annual', tier: 'plus', expectedCurrency: 'CAD' });
    expect(missing.status).toBe(200);
    expect(createMock.mock.calls[0]?.[0]).toMatchObject({
      priceId: 'price_plus_cad',
      currency: 'CAD',
    });
    createMock.mockClear();

    const mexico = await post(
      { period: 'annual', tier: 'plus', expectedCurrency: 'USD' },
      { 'x-vercel-ip-country': 'MX' },
    );
    expect(mexico.status).toBe(403);
    expect(await mexico.json()).toEqual({ error: 'region_unsupported' });
    expect(createMock).not.toHaveBeenCalled();

    const us = await post({ period: 'annual', tier: 'plus' }, { 'x-vercel-ip-country': 'US' });
    expect(us.status).toBe(200);
    expect(createMock.mock.calls[0]?.[0]).toMatchObject({
      priceId: 'price_plus_usd',
      currency: 'USD',
    });

    createMock.mockClear();
    const overridden = await post(
      { period: 'annual', tier: 'plus', expectedCurrency: 'CAD' },
      { 'x-vercel-ip-country': 'US' },
    );
    expect(overridden.status).toBe(409);
    expect(await overridden.json()).toEqual({ error: 'currency_changed' });
    expect(createMock).not.toHaveBeenCalled();
  });

  it('maps tier Max to family and rejects gold', async () => {
    vi.stubEnv('HOLIDAY_PROMO_ENABLED', 'true');
    vi.stubEnv('CHECKOUT_SERVER_CURRENCY_ENABLED', 'true');
    vi.stubEnv('STRIPE_PRICE_PROMO_MAX_ANNUAL_USD', 'price_max_usd');
    vi.stubEnv('STRIPE_SECRET_KEY', 'sk_test');
    vi.stubEnv('APP_URL', 'https://app.example.com');
    createMock.mockResolvedValue({
      status: 'created',
      url: 'https://checkout.stripe.com/c/pay/cs_1',
    });

    const max = await post({ period: 'annual', tier: 'Max' }, { 'x-vercel-ip-country': 'US' });
    expect(max.status).toBe(200);
    expect(createMock.mock.calls[0]?.[0]).toMatchObject({
      priceId: 'price_max_usd',
      tier: 'family',
      currency: 'USD',
    });

    const gold = await post({ period: 'annual', tier: 'gold' }, { 'x-vercel-ip-country': 'US' });
    expect(gold.status).toBe(400);
    expect(await gold.json()).toEqual({ error: 'invalid_tier' });
  });

  it('returns no_price after the window when the USD Family id is unset, and does not charge CAD list', async () => {
    resolveFamilyMock.mockResolvedValue('fam-1');
    vi.stubEnv('HOLIDAY_PROMO_ENABLED', 'true');
    vi.stubEnv('CHECKOUT_SERVER_CURRENCY_ENABLED', 'true');
    vi.stubEnv('PROMO_FOUNDING_ENDS_AT', '2020-01-01T00:00:00Z');
    vi.stubEnv('STRIPE_PRICE_PLUS_ANNUAL', 'price_cad_yr');
    vi.stubEnv('STRIPE_PRICE_V2_FAMILY_ANNUAL_CAD', 'price_family_yr_cad');
    vi.stubEnv('STRIPE_SECRET_KEY', 'sk_test');
    vi.stubEnv('APP_URL', 'https://app.example.com');

    const res = await post({ period: 'annual', tier: 'family' }, { 'x-vercel-ip-country': 'US' });
    expect(res.status).toBe(501);
    expect(await res.json()).toEqual({ error: 'stripe_billing_not_live', reason: 'no_price' });
    expect(createMock).not.toHaveBeenCalled();
  });

  it('refuses checkout while no applied billing event exists', async () => {
    vi.stubEnv('HOLIDAY_PROMO_ENABLED', 'true');
    vi.stubEnv('STRIPE_BILLING_REVOKE_ENABLED', 'true');
    vi.stubEnv('STRIPE_PRICE_PROMO_PLUS_ANNUAL_CAD', 'price_plus_cad');
    vi.stubEnv('STRIPE_SECRET_KEY', 'sk_test');
    vi.stubEnv('APP_URL', 'https://app.example.com');

    const closed = await post({ period: 'annual', tier: 'plus' });
    expect(closed.status).toBe(501);
    expect(await closed.json()).toEqual({
      error: 'stripe_billing_not_live',
      reason: 'secret_unset',
    });

    vi.stubEnv('STRIPE_WEBHOOK_SECRET', 'whsec_test');
    const unapplied = await post({ period: 'annual', tier: 'plus' });
    expect(unapplied.status).toBe(501);
    expect(await unapplied.json()).toEqual({
      error: 'stripe_billing_not_live',
      reason: 'no_applied_event',
    });

    dbState.events = [{ id: 'evt_applied' }];
    createMock.mockResolvedValue({
      status: 'created',
      url: 'https://checkout.stripe.com/c/pay/cs_1',
    });
    const open = await post({ period: 'annual', tier: 'plus' });
    expect(open.status).toBe(200);
  });

  it('409s when the family already has a subscription', async () => {
    vi.stubEnv('HOLIDAY_PROMO_ENABLED', 'true');
    vi.stubEnv('STRIPE_PRICE_PROMO_PLUS_ANNUAL_CAD', 'price_plus_cad');
    vi.stubEnv('STRIPE_SECRET_KEY', 'sk_test');
    vi.stubEnv('APP_URL', 'https://app.example.com');
    createMock.mockResolvedValue({ status: 'already_paid' });

    const res = await post({ period: 'annual' });
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: 'already_paid' });
  });

  describe.each([true, false])('geo matrix with CHECKOUT_SERVER_CURRENCY_ENABLED=%s', (flagOn) => {
    function setup() {
      vi.stubEnv('HOLIDAY_PROMO_ENABLED', 'true');
      if (flagOn) vi.stubEnv('CHECKOUT_SERVER_CURRENCY_ENABLED', 'true');
      vi.stubEnv('STRIPE_PRICE_PROMO_PLUS_ANNUAL_USD', 'price_plus_usd');
      vi.stubEnv('STRIPE_PRICE_PROMO_PLUS_ANNUAL_CAD', 'price_plus_cad');
      vi.stubEnv('STRIPE_SECRET_KEY', 'sk_test');
      vi.stubEnv('APP_URL', 'https://app.example.com');
      createMock.mockResolvedValue({
        status: 'created',
        url: 'https://checkout.stripe.com/c/pay/cs_1',
      });
    }

    it('allows US as USD', async () => {
      setup();
      const res = await post({ period: 'annual' }, { 'x-vercel-ip-country': 'US' });
      expect(res.status).toBe(200);
      expect(createMock.mock.calls[0]?.[0]).toMatchObject({ currency: 'USD' });
    });

    it('allows CA as CAD', async () => {
      setup();
      const res = await post({ period: 'annual' }, { 'x-vercel-ip-country': 'CA' });
      expect(res.status).toBe(200);
      expect(createMock.mock.calls[0]?.[0]).toMatchObject({ currency: 'CAD' });
    });

    it('sends a missing geo header to CAD', async () => {
      setup();
      const res = await post({ period: 'annual' });
      expect(res.status).toBe(200);
      expect(createMock.mock.calls[0]?.[0]).toMatchObject({ currency: 'CAD' });
    });

    it(flagOn
      ? 'refuses another country with no Stripe session'
      : 'still charges CAD for another country (flag off, unchanged)', async () => {
      setup();
      const res = await post({ period: 'annual' }, { 'x-vercel-ip-country': 'GB' });
      if (flagOn) {
        expect(res.status).toBe(403);
        expect(await res.json()).toEqual({ error: 'region_unsupported' });
        expect(createMock).not.toHaveBeenCalled();
      } else {
        expect(res.status).toBe(200);
        expect(createMock.mock.calls[0]?.[0]).toMatchObject({ currency: 'CAD' });
      }
    });
  });
});
