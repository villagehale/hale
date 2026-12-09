import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  PRICING_V2_PRICE_ENV_NAMES,
  pricingV2Missing,
  readPricingV2,
  reportPricingV2ReadinessAtBoot,
  resetPricingV2ForTests,
} from './pricing-v2-read.js';

function familyPrices(value = 'price_test'): Record<string, string> {
  return Object.fromEntries(PRICING_V2_PRICE_ENV_NAMES.map((name) => [name, value]));
}

afterEach(() => {
  resetPricingV2ForTests();
  vi.restoreAllMocks();
});

describe('readPricingV2', () => {
  it('arms from exact true when the four ids are present and logs nothing', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const read = await readPricingV2({ PRICING_V2_ENABLED: 'true', ...familyPrices() });
    expect(read).toEqual({ enabled: true, source: 'env' });
    expect(warn).not.toHaveBeenCalled();
  });

  it('logs an inexact true once and stays off', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const first = await readPricingV2({ PRICING_V2_ENABLED: 'true\n', ...familyPrices() });
    const second = await readPricingV2({ PRICING_V2_ENABLED: 'TRUE', ...familyPrices() });
    expect(first).toEqual({ enabled: false, source: 'default' });
    expect(second.source).toBe('default');
    expect(warn.mock.calls.map((call) => call.map(String).join(' '))).toEqual([
      'pricing-v2 env inexact',
    ]);
    expect(String(warn.mock.calls[0]?.[0])).not.toContain('true');
  });

  it('fails closed while an id is blank and logs the names once', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const env = {
      PRICING_V2_ENABLED: 'true',
      PLAN_V2_ENABLED: 'true',
      ...familyPrices('price_secret'),
      STRIPE_PRICE_V2_FAMILY_ANNUAL_USD: '   ',
    };
    const first = await readPricingV2(env);
    const second = await readPricingV2(env);
    expect(first.enabled).toBe(false);
    expect(first.source).toBe('refused');
    expect(first.missing).toEqual(['STRIPE_PRICE_V2_FAMILY_ANNUAL_USD']);
    expect(second.source).toBe('refused');
    expect(warn.mock.calls.map((call) => call.map(String).join(' '))).toEqual([
      'pricing-v2 refused STRIPE_PRICE_V2_FAMILY_ANNUAL_USD',
    ]);
    expect(String(warn.mock.calls[0]?.[0])).not.toContain('price_secret');
  });

  it('does not log a refusal for a kill', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const read = await readPricingV2({ PRICING_V2_ENABLED: 'FALSE' });
    expect(read).toEqual({ enabled: false, source: 'env-kill' });
    expect(warn).not.toHaveBeenCalled();
  });
});

describe('reportPricingV2ReadinessAtBoot', () => {
  it('reports the same refusal once at boot and stays quiet when ready', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const missing = reportPricingV2ReadinessAtBoot({});
    reportPricingV2ReadinessAtBoot({});
    expect(missing.ready).toBe(false);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0]?.[0])).toBe(
      `pricing-v2 refused ${pricingV2Missing({}).join(' ')}`,
    );
    resetPricingV2ForTests();
    warn.mockClear();
    const ready = reportPricingV2ReadinessAtBoot(familyPrices('price_secret'));
    expect(ready.ready).toBe(true);
    expect(warn).not.toHaveBeenCalled();
    expect(JSON.stringify(ready)).not.toContain('price_secret');
  });

  it('shares the boot line with a later refused read', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    reportPricingV2ReadinessAtBoot({});
    await readPricingV2({ PRICING_V2_ENABLED: 'true' });
    expect(warn).toHaveBeenCalledTimes(1);
  });
});
