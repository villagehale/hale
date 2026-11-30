import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { homepagePricingClick } from './homepage-pricing-click-env';

const FLAG = 'HOMEPAGE_PRICING_CLICK_EVENT_ENABLED';
const LABEL = 'NEXT_PUBLIC_GOOGLE_ADS_PRICING_CLICK_SEND_TO';
const PURCHASE_LABEL = 'NEXT_PUBLIC_GOOGLE_ADS_CONVERSION_SEND_TO';
const SEND_TO = 'AW-18412881223/Test_label-1';

const warn = vi.spyOn(console, 'warn');

beforeEach(() => {
  warn.mockReset();
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe(FLAG, () => {
  it.each([undefined, '', 'false', 'TRUE', 'true\n', ' true', '1', 'on'])(
    'is off for %j, label or no label, and says nothing',
    (value) => {
      expect(homepagePricingClick({ [FLAG]: value, [LABEL]: SEND_TO })).toBeNull();
      expect(homepagePricingClick({ [FLAG]: value })).toBeNull();
      expect(warn).not.toHaveBeenCalled();
    },
  );

  it('is read when it is asked for, not when the module loads', () => {
    vi.stubEnv(FLAG, 'true');
    vi.stubEnv(LABEL, SEND_TO);
    expect(homepagePricingClick()).toEqual({ sendTo: SEND_TO });
    vi.stubEnv(FLAG, '');
    expect(homepagePricingClick()).toBeNull();
  });

  it('is declared in the flag catalog, env-only', () => {
    const catalog = readFileSync(
      fileURLToPath(new URL('../../../../packages/flags/src/catalog.ts', import.meta.url)),
      'utf8',
    );
    expect(catalog).toMatch(/env: 'HOMEPAGE_PRICING_CLICK_EVENT_ENABLED',\s*posthogKey: null,/);
  });
});

describe('the Google label', () => {
  it.each([SEND_TO, `${SEND_TO}\n`, `  ${SEND_TO} `])('%j is sent to Google', (value) => {
    expect(homepagePricingClick({ [FLAG]: 'true', [LABEL]: value })).toEqual({ sendTo: SEND_TO });
    expect(warn).not.toHaveBeenCalled();
  });

  it('is not the Purchase label: a tap must not count as a sale', () => {
    expect(
      homepagePricingClick({ [FLAG]: 'true', [LABEL]: SEND_TO, [PURCHASE_LABEL]: `${SEND_TO}\n` }),
    ).toEqual({ sendTo: null });
    expect(
      homepagePricingClick({
        [FLAG]: 'true',
        [LABEL]: SEND_TO,
        [PURCHASE_LABEL]: 'AW-18412881223/Another_label',
      }),
    ).toEqual({ sendTo: SEND_TO });
  });

  it.each([
    undefined,
    '',
    ' ',
    'AW-18412881223',
    'AW-18412881223/',
    'AW-11111111111/Test_label-1',
    'Test_label-1',
    `${SEND_TO} ${SEND_TO}`,
  ])('%j sends nothing to Google', (value) => {
    expect(homepagePricingClick({ [FLAG]: 'true', [LABEL]: value })).toEqual({ sendTo: null });
  });

  it('is named in one log line while it is missing, however many pages are drawn', async () => {
    vi.resetModules();
    const fresh = await import('./homepage-pricing-click-env');
    fresh.homepagePricingClick({ [FLAG]: 'true', [LABEL]: 'AW-11111111111/secret-looking' });
    fresh.homepagePricingClick({ [FLAG]: 'true' });
    expect(warn.mock.calls).toEqual([
      [expect.stringMatching(new RegExp(`not_configured.*${LABEL}`))],
    ]);
    expect(String(warn.mock.calls[0]?.[0])).not.toContain('secret-looking');
  });
});
