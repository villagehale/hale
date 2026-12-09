import { PLAN_V2_PRICE_ENV_NAMES } from '@hale/flags/plan-v2';
import { PRICING_V2_PRICE_ENV_NAMES } from '@hale/flags/pricing-v2';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('~/lib/db', () => ({
  db: () => ({
    execute: async () => undefined,
  }),
}));
vi.mock('~/lib/channel/linq/subscription', () => ({
  linqWebhookHealth: async () => ({ status: 'unconfigured' }),
}));

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetModules();
});

describe('GET /api/health', () => {
  it('reports plan v2 readiness as booleans and not a secret', async () => {
    vi.stubEnv('GLOBAL_CONFIG', 'https://global-config.vercel.com/ecfg_test?token=test-token');
    vi.stubEnv('STRIPE_PRICE_V2_FAMILY_MONTHLY_CAD', 'price_secret');
    const { GET } = await import('./route');
    const res = await GET();
    const body = await res.json();
    expect(body.status).toBe('ok');
    expect(body.planV2.ready).toBe(false);
    expect(body.planV2.globalConfig).toBe(true);
    expect(Object.keys(body.planV2.prices).sort()).toEqual([...PLAN_V2_PRICE_ENV_NAMES].sort());
    expect(body.planV2.prices.STRIPE_PRICE_V2_FAMILY_MONTHLY_CAD).toBe(true);
    expect(body.planV2.prices.STRIPE_PRICE_V2_FAMILY_ANNUAL_CAD).toBe(false);
    expect(body.pricingV2.ready).toBe(false);
    expect(Object.keys(body.pricingV2.prices).sort()).toEqual(
      [...PRICING_V2_PRICE_ENV_NAMES].sort(),
    );
    expect(body.pricingV2.prices.STRIPE_PRICE_V2_FAMILY_MONTHLY_CAD).toBe(true);
    expect(body.pricingV2.prices.STRIPE_PRICE_V2_FAMILY_ANNUAL_CAD).toBe(false);
    expect(body.pricingV2.globalConfig).toBeUndefined();
    const text = JSON.stringify(body);
    expect(text).not.toContain('token=');
    expect(text).not.toContain('test-token');
    expect(text).not.toContain('price_secret');
  });
});
