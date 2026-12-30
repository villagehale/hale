import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PROMO_JOIN_COOKIE, signPromoJoinBinding } from '~/lib/billing/promo-join-cookie';

const CHECKOUT_URL = 'https://checkout.stripe.com/c/pay/cs_test_v2?s=internal&utm_source=internal';

const createMock = vi.fn();
const resolveFamilyMock = vi.fn();
const claimMock = vi.fn();
const familyState = vi.hoisted(() => ({ planTier: 'free' }));

vi.mock('~/auth', () => ({
  auth: async () => ({ user: { id: 'auth-1', email: 'p@example.com' } }),
}));
vi.mock('~/lib/db', () => ({
  db: () => ({
    select: () => ({
      from: () => ({
        where: () => ({
          limit: async () => [{ planTier: familyState.planTier }],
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
  stripeCheckoutClientFromEnv: () => ({ createCheckoutSession: vi.fn() }),
}));
vi.mock('~/lib/billing/founding-slot', () => ({
  claimFoundingSlot: (...args: unknown[]) => claimMock(...args),
}));
vi.mock('~/lib/analytics/founder-family', () => ({
  founderFamilyIdOrNull: async () => null,
}));
vi.mock('~/lib/billing/checkout-payer', () => ({
  alreadyPaidParentHasThread: async () => false,
}));

const PRICES = {
  STRIPE_PRICE_V2_FAMILY_MONTHLY_CAD: 'price_family_mo_cad',
  STRIPE_PRICE_V2_FAMILY_MONTHLY_USD: 'price_family_mo_usd',
  STRIPE_PRICE_V2_FAMILY_ANNUAL_CAD: 'price_family_yr_cad',
  STRIPE_PRICE_V2_FAMILY_ANNUAL_USD: 'price_family_yr_usd',
  STRIPE_PRICE_V2_FAMILY_PLUS_MONTHLY_CAD: 'price_plus_mo_cad',
  STRIPE_PRICE_V2_FAMILY_PLUS_MONTHLY_USD: 'price_plus_mo_usd',
  STRIPE_PRICE_V2_FAMILY_PLUS_ANNUAL_CAD: 'price_plus_yr_cad',
  STRIPE_PRICE_V2_FAMILY_PLUS_ANNUAL_USD: 'price_plus_yr_usd',
  STRIPE_PRICE_V2_FOUNDING_FAMILY_ANNUAL_CAD: 'price_founding_cad',
  STRIPE_PRICE_V2_FOUNDING_FAMILY_ANNUAL_USD: 'price_founding_usd',
};

function armV2(extra: Record<string, string | undefined> = {}): void {
  vi.stubEnv('PRICING_V2_ENABLED', 'true');
  vi.stubEnv('PLAN_V2_ENABLED', undefined);
  vi.stubEnv('GLOBAL_CONFIG', undefined);
  vi.stubEnv('EDGE_CONFIG', undefined);
  vi.stubEnv('FAMILY_PLUS_ENABLED', undefined);
  vi.stubEnv('APP_URL', 'https://app.example.com');
  vi.stubEnv('STRIPE_SECRET_KEY', 'sk_test_fake');
  for (const [name, value] of Object.entries({ ...PRICES, ...extra })) {
    vi.stubEnv(name, value);
  }
}

async function postBilling(
  body: unknown,
  headers: Record<string, string> = { 'x-vercel-ip-country': 'CA' },
) {
  const { POST } = await import('./route');
  return POST(
    new Request('https://app.example.com/api/billing/checkout', {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify(body),
    }),
  );
}

async function postJoin(body: unknown, country = 'CA') {
  const { POST } = await import('../../promo/join/checkout/route');
  const cookie = `${PROMO_JOIN_COOKIE}=${signPromoJoinBinding({
    familyId: 'fam-join',
    userId: 'user-join',
    externalAuthId: 'sms:join',
  })}`;
  return POST(
    new Request('https://app.example.com/api/promo/join/checkout', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-vercel-ip-country': country,
        cookie,
      },
      body: JSON.stringify(body),
    }),
  );
}

describe('plan_v2 checkout routes', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-15T12:00:00-05:00'));
    vi.resetModules();
    familyState.planTier = 'free';
    resolveFamilyMock.mockResolvedValue('fam-9');
    claimMock.mockResolvedValue({ status: 'list', foundingNumber: null });
    createMock.mockResolvedValue({ status: 'created', url: CHECKOUT_URL });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    vi.resetModules();
    createMock.mockReset();
    claimMock.mockReset();
    resolveFamilyMock.mockReset();
  });

  it('keeps the holiday checkout when plan_v2 is on and pricing_v2 is off', async () => {
    armV2();
    vi.stubEnv('PRICING_V2_ENABLED', undefined);
    vi.stubEnv('PLAN_V2_ENABLED', 'true');
    const billing = await postBilling({ tier: 'plus', period: 'annual' });
    expect(billing.status).toBe(404);
    expect(await billing.json()).toEqual({ error: 'not_found' });
    const join = await postJoin({ tier: 'max' });
    expect(join.status).toBe(404);
    expect(await join.json()).toEqual({ error: 'not_found' });
    expect(createMock).not.toHaveBeenCalled();
    expect(claimMock).not.toHaveBeenCalled();
  });

  it('refuses plus, max, and promo', async () => {
    armV2();
    for (const tier of ['plus', 'max', 'promo']) {
      const res = await postBilling({ tier, period: 'annual' });
      expect(res.status, tier).toBe(409);
      expect(await res.json()).toEqual({ error: 'sku_retired' });
    }
    expect(createMock).not.toHaveBeenCalled();
    expect(claimMock).not.toHaveBeenCalled();
  });

  it('does not sell Family+ while the flag is off, and does when it is on', async () => {
    armV2();
    const hidden = await postBilling({ tier: 'family_plus', period: 'monthly' });
    expect(hidden.status).toBe(404);
    expect(createMock).not.toHaveBeenCalled();

    armV2({ FAMILY_PLUS_ENABLED: 'true' });
    const shown = await postBilling(
      { tier: 'family+', period: 'monthly' },
      { 'x-vercel-ip-country': 'US' },
    );
    expect(shown.status).toBe(200);
    expect(await shown.json()).toEqual({ url: CHECKOUT_URL });
    expect(createMock.mock.calls.at(-1)?.[0]).toMatchObject({
      priceId: 'price_plus_mo_usd',
      sku: 'family_plus_monthly',
      planV2: true,
      tier: 'family',
    });
    expect(claimMock).not.toHaveBeenCalled();
  });

  it('charges the Family annual price and does not claim a founding slot', async () => {
    armV2();
    claimMock.mockResolvedValue({ status: 'founding', foundingNumber: 7 });
    const founding = await postBilling({ tier: 'family', period: 'annual' });
    expect(founding.status).toBe(200);
    expect(await founding.json()).toEqual({ url: CHECKOUT_URL });
    expect(createMock.mock.calls.at(-1)?.[0]).toMatchObject({
      priceId: 'price_family_yr_cad',
      sku: 'family_annual',
      planV2: true,
    });

    claimMock.mockResolvedValue({ status: 'list', foundingNumber: null });
    const list = await postBilling(
      { tier: 'family', period: 'annual' },
      { 'x-vercel-ip-country': 'US' },
    );
    expect(list.status).toBe(200);
    expect(createMock.mock.calls.at(-1)?.[0]).toMatchObject({
      priceId: 'price_family_yr_usd',
      sku: 'family_annual',
    });
  });

  it('the join door sells annual Family and refuses an old tier', async () => {
    armV2();
    vi.stubEnv('AUTH_SECRET', 'test-secret');
    claimMock.mockResolvedValue({ status: 'founding', foundingNumber: 3 });
    const sold = await postJoin({});
    expect(sold.status).toBe(200);
    expect(await sold.json()).toEqual({ url: CHECKOUT_URL });
    expect(createMock.mock.calls.at(-1)?.[0]).toMatchObject({
      familyId: 'fam-join',
      priceId: 'price_family_yr_cad',
      sku: 'family_annual',
      cancelUrl: 'https://app.example.com/join?checkout=cancelled',
      planV2: true,
    });

    const retired = await postJoin({ tier: 'max' });
    expect(retired.status).toBe(409);
    expect(await retired.json()).toEqual({ error: 'sku_retired' });
  });

  it('stays on the holiday path when pricing_v2 is on and a Family id is blank', async () => {
    armV2({ STRIPE_PRICE_V2_FAMILY_MONTHLY_CAD: '   ' });
    vi.stubEnv('PLAN_V2_ENABLED', 'true');
    const billing = await postBilling({ tier: 'family', period: 'annual' });
    expect(billing.status).toBe(404);
    expect(await billing.json()).toEqual({ error: 'not_found' });
    const join = await postJoin({ tier: 'family', period: 'annual' });
    expect(join.status).toBe(404);
    expect(await join.json()).toEqual({ error: 'not_found' });
    expect(createMock).not.toHaveBeenCalled();
    expect(claimMock).not.toHaveBeenCalled();
  });

  it('hides Family+ after the cutoff even when its flag is on', async () => {
    armV2({ FAMILY_PLUS_ENABLED: 'true' });
    vi.setSystemTime(new Date('2027-01-01T00:00:00-05:00'));
    const res = await postBilling({ tier: 'family_plus', period: 'monthly' });
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'not_found' });
    expect(createMock).not.toHaveBeenCalled();
  });

  it('does not take a founding slot when the family is already paid', async () => {
    armV2();
    familyState.planTier = 'family';
    const res = await postBilling({ tier: 'family', period: 'annual' });
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: 'already_paid' });
    expect(claimMock).not.toHaveBeenCalled();
    expect(createMock).not.toHaveBeenCalled();
  });
});
