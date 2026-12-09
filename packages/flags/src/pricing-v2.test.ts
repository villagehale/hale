import { describe, expect, it, vi } from 'vitest';
import { getFlag } from './catalog.js';
import { isEnabled, setFlagEvaluatorForTests } from './evaluate.js';
import {
  PRICING_V2_PRICE_ENV_NAMES,
  pricingV2Missing,
  pricingV2Readiness,
  resolvePricingV2,
} from './pricing-v2.js';
import { syncFlags } from './sync.js';

function familyPrices(value = 'price_test'): Record<string, string> {
  return Object.fromEntries(PRICING_V2_PRICE_ENV_NAMES.map((name) => [name, value]));
}

describe('pricing-v2 catalog', () => {
  it('is env-only, default off, and exact true', () => {
    const spec = getFlag('pricing-v2');
    expect(spec).toMatchObject({
      key: 'pricing-v2',
      env: 'PRICING_V2_ENABLED',
      posthogKey: 'pricing-v2',
      parser: 'exact-true',
      default: false,
      envOnly: true,
    });
  });

  it('isEnabled ignores PostHog and does not read price ids', () => {
    const asked = vi.fn(() => true);
    setFlagEvaluatorForTests(asked);
    try {
      const path = { POSTHOG_FLAGS_ENABLED: 'true', POSTHOG_ID_SALT: 'salt' };
      expect(isEnabled('pricing-v2', 'fam', path)).toBe(false);
      expect(isEnabled('pricing-v2', 'fam', { ...path, PRICING_V2_ENABLED: 'true' })).toBe(true);
      setFlagEvaluatorForTests(() => false);
      expect(isEnabled('pricing-v2', 'fam', { ...path, PRICING_V2_ENABLED: 'true' })).toBe(true);
      expect(asked).not.toHaveBeenCalled();
    } finally {
      setFlagEvaluatorForTests(null);
    }
  });

  it('sync does not create it, even when the env is exactly true', async () => {
    const fetchImpl = vi.fn();
    const result = await syncFlags({
      dry: true,
      env: {
        POSTHOG_PERSONAL_API_KEY: 'phx',
        POSTHOG_PROJECT_ID: '1',
        PRICING_V2_ENABLED: 'true',
      },
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(
      result.flags.some((row) => row.key === 'pricing-v2' || row.env === 'PRICING_V2_ENABLED'),
    ).toBe(false);
  });
});

describe('pricing-v2 decision', () => {
  it('stays off when nothing is set', () => {
    expect(resolvePricingV2({})).toEqual({ enabled: false, source: 'default' });
  });

  it('arms only for the exact bytes true, and only when the four ids are present', () => {
    expect(resolvePricingV2({ PRICING_V2_ENABLED: 'true', ...familyPrices() })).toEqual({
      enabled: true,
      source: 'env',
    });
    for (const raw of ['true\n', 'TRUE', 'True', ' true', '1', 'on', '']) {
      expect(resolvePricingV2({ PRICING_V2_ENABLED: raw, ...familyPrices() }).enabled).toBe(false);
      expect(resolvePricingV2({ PRICING_V2_ENABLED: raw, ...familyPrices() }).source).toBe(
        'default',
      );
    }
  });

  it('lets a trimmed false kill, and a kill is not a refusal', () => {
    for (const raw of ['false', 'FALSE', 'False', 'false\n', ' false ']) {
      expect(resolvePricingV2({ PRICING_V2_ENABLED: raw, ...familyPrices() })).toEqual({
        enabled: false,
        source: 'env-kill',
      });
      expect(resolvePricingV2({ PRICING_V2_ENABLED: raw })).toEqual({
        enabled: false,
        source: 'env-kill',
      });
    }
  });

  it('does not read PLAN_V2_ENABLED, FAMILY_PLUS_ENABLED, or founding ids', () => {
    const prices = familyPrices();
    expect(
      resolvePricingV2({
        PRICING_V2_ENABLED: 'true',
        PLAN_V2_ENABLED: 'false',
        FAMILY_PLUS_ENABLED: 'true',
        ...prices,
      }),
    ).toEqual({ enabled: true, source: 'env' });
    expect(
      resolvePricingV2({
        PLAN_V2_ENABLED: 'true',
        ...prices,
      }).enabled,
    ).toBe(false);
  });

  it('fails closed while any of the four ids is blank', () => {
    for (const name of PRICING_V2_PRICE_ENV_NAMES) {
      const read = resolvePricingV2({
        PRICING_V2_ENABLED: 'true',
        ...familyPrices('price_secret'),
        [name]: '  \n ',
        STRIPE_PRICE_V2_FOUNDING_FAMILY_ANNUAL_CAD: 'price_founding',
      });
      expect(read.enabled).toBe(false);
      expect(read.source).toBe('refused');
      expect(read.missing).toEqual([name]);
      expect(JSON.stringify(read)).not.toContain('price_secret');
      expect(JSON.stringify(read)).not.toContain('price_founding');
    }
    expect(resolvePricingV2({ PRICING_V2_ENABLED: 'true' }).missing).toEqual([
      ...PRICING_V2_PRICE_ENV_NAMES,
    ]);
  });
});

describe('pricing-v2 readiness', () => {
  it('is booleans only and ready only when all four ids are present', () => {
    expect(pricingV2Readiness({}).ready).toBe(false);
    expect(pricingV2Missing({})).toEqual([...PRICING_V2_PRICE_ENV_NAMES]);
    const almost = {
      ...familyPrices('price_secret'),
      STRIPE_PRICE_V2_FAMILY_MONTHLY_CAD: '   ',
      GLOBAL_CONFIG: 'https://global-config.vercel.com/ecfg_x?token=secret',
      STRIPE_PRICE_V2_FOUNDING_FAMILY_ANNUAL_CAD: 'price_founding',
    };
    const ready = pricingV2Readiness(almost);
    expect(ready.ready).toBe(false);
    expect(ready.prices.STRIPE_PRICE_V2_FAMILY_MONTHLY_CAD).toBe(false);
    expect(ready.prices.STRIPE_PRICE_V2_FAMILY_ANNUAL_CAD).toBe(true);
    expect(Object.keys(ready.prices).sort()).toEqual([...PRICING_V2_PRICE_ENV_NAMES].sort());
    expect(JSON.stringify(ready)).not.toContain('price_secret');
    expect(JSON.stringify(ready)).not.toContain('secret');
    expect(JSON.stringify(ready)).not.toContain('price_founding');
    expect(pricingV2Readiness(familyPrices()).ready).toBe(true);
    expect('globalConfig' in pricingV2Readiness(familyPrices())).toBe(false);
  });
});
