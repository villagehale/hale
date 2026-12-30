import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { requestBlackFridayOffer, requestHolidayPromo } from './server';

const geo = vi.hoisted(() => ({ country: null as string | null }));

vi.mock('next/headers', () => ({
  headers: async () => ({
    get: (name: string) => (name === 'x-vercel-ip-country' ? geo.country : null),
  }),
}));

describe('requestHolidayPromo', () => {
  afterEach(() => {
    geo.country = null;
    vi.useRealTimers();
    vi.unstubAllEnvs();
  });

  it('stays off in every locale until the switch is on', async () => {
    vi.stubEnv('HOLIDAY_PROMO_ENABLED', 'false');
    vi.stubEnv('VERCEL_ENV', 'development');
    await expect(requestHolidayPromo('en')).resolves.toBeNull();
    await expect(requestHolidayPromo('fr')).resolves.toBeNull();
    await expect(requestHolidayPromo('zh')).resolves.toBeNull();
  });

  it('returns the same offer in French and Chinese once the switch is on', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-15T12:00:00-05:00'));
    vi.stubEnv('HOLIDAY_PROMO_ENABLED', 'true');
    vi.stubEnv('VERCEL_ENV', 'development');
    const en = await requestHolidayPromo('en');
    const fr = await requestHolidayPromo('fr');
    const zh = await requestHolidayPromo('zh');
    expect(en?.saleName).toBe('Holiday Sale');
    expect(fr).toMatchObject({ saleName: 'Holiday Sale', currency: en?.currency });
    expect(zh).toMatchObject({ saleName: 'Holiday Sale', currency: en?.currency });
  });
});

describe('requestBlackFridayOffer country', () => {
  const when = '2026-11-30T12:00:00.000Z';

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(when));
  });

  afterEach(() => {
    geo.country = null;
    vi.useRealTimers();
    vi.unstubAllEnvs();
  });

  function stubPrices() {
    vi.stubEnv('HOLIDAY_PROMO_ENABLED', 'true');
    vi.stubEnv('STRIPE_PRICE_BF_PLUS_ANNUAL_CAD', 'price_bf_plus_cad');
    vi.stubEnv('STRIPE_PRICE_BF_PLUS_ANNUAL_USD', 'price_bf_plus_usd');
    vi.stubEnv('STRIPE_PRICE_BF_MAX_ANNUAL_CAD', 'price_bf_max_cad');
    vi.stubEnv('STRIPE_PRICE_BF_MAX_ANNUAL_USD', 'price_bf_max_usd');
  }

  it('lets a preview ?promo_cc= pick the one-day currency over the IP country', async () => {
    stubPrices();
    vi.stubEnv('VERCEL_ENV', 'preview');
    geo.country = 'US';
    const forced = await requestBlackFridayOffer('en', { bf_now: when, promo_cc: 'CA' });
    expect(forced?.currency).toBe('CAD');
    expect(forced?.plus?.sale).toBe(39);
    expect(forced?.max?.sale).toBe(59);
    const ip = await requestBlackFridayOffer('en', { bf_now: when });
    expect(ip?.currency).toBe('USD');
    expect(ip?.plus?.sale).toBe(29);
    expect(ip?.max?.sale).toBe(49);
  });

  it('ignores ?promo_cc= in production', async () => {
    stubPrices();
    vi.stubEnv('VERCEL_ENV', 'production');
    geo.country = 'US';
    const offer = await requestBlackFridayOffer('en', { bf_now: when, promo_cc: 'CA' });
    expect(offer?.currency).toBe('USD');
    expect(offer?.plus?.sale).toBe(29);
  });
});
