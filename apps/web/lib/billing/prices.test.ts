import { PLUS_LIST_PRICE_DISPLAY } from '@hale/types';
import { describe, expect, it } from 'vitest';
import {
  chargedAnnualLabel,
  firstYearRenewal,
  foundingPromoOpen,
  isPromoPriceId,
  paidTierFromSku,
  paidTierFromUnknown,
  parsePaidTier,
  paymentLinkUrlWhilePromoAllows,
  plusPriceIdsFromEnv,
  promoMaxPriceIdsFromEnv,
  promoPriceIdsFromEnv,
  renewalPriceIdForSubscription,
  resolveCheckoutPrice,
} from './prices.js';

const BEFORE = new Date('2026-11-16T12:00:00-05:00');
const AFTER = new Date('2027-01-01T00:00:00-05:00');
/** One millisecond after 2027-01-01 00:00 America/Toronto. The window is already closed. */
const JUST_AFTER = new Date('2027-01-01T00:00:00.001-05:00');
const CUTOFF = new Date('2026-12-31T23:59:00-05:00');

const PROMO = {
  HOLIDAY_PROMO_ENABLED: 'true',
  STRIPE_PRICE_PROMO_PLUS_ANNUAL_CAD: 'price_plus_cad',
  STRIPE_PRICE_PROMO_PLUS_ANNUAL_USD: 'price_plus_usd',
  STRIPE_PRICE_PROMO_MAX_ANNUAL_CAD: 'price_max_cad',
  STRIPE_PRICE_PROMO_MAX_ANNUAL_USD: 'price_max_usd',
};

const WITH_LIST = {
  ...PROMO,
  STRIPE_PRICE_PLUS_MONTHLY: 'price_cad_mo',
  STRIPE_PRICE_PLUS_ANNUAL: 'price_cad_yr',
  STRIPE_PRICE_PLUS_MONTHLY_USD: 'price_usd_mo',
  STRIPE_PRICE_PLUS_ANNUAL_USD: 'price_usd_yr',
};

describe('paidTierFromUnknown', () => {
  it('maps max to family and everything else to plus', () => {
    expect(paidTierFromUnknown('family')).toBe('family');
    expect(paidTierFromUnknown('max')).toBe('family');
    expect(paidTierFromUnknown('plus')).toBe('plus');
    expect(paidTierFromUnknown(undefined)).toBe('plus');
    expect(paidTierFromUnknown('nope')).toBe('plus');
  });
});

describe('parsePaidTier', () => {
  it('maps Max case-insensitively and rejects an unknown tier', () => {
    expect(parsePaidTier('Max')).toBe('family');
    expect(parsePaidTier('MAX')).toBe('family');
    expect(parsePaidTier('family')).toBe('family');
    expect(parsePaidTier('Plus')).toBe('plus');
    expect(parsePaidTier('gold')).toBeNull();
    expect(parsePaidTier(undefined)).toBeNull();
  });
});

describe('paidTierFromSku', () => {
  it('grants Max only from the Max promo sku', () => {
    expect(paidTierFromSku('promo_max_annual')).toBe('family');
    expect(paidTierFromSku('max_annual')).toBe('family');
    expect(paidTierFromSku('promo_plus_annual')).toBe('plus');
    expect(paidTierFromSku('plus_annual')).toBe('plus');
    expect(paidTierFromSku('plus_monthly')).toBe('plus');
  });
});

describe('resolveCheckoutPrice', () => {
  it('is unavailable when the holiday flag is off', () => {
    expect(
      resolveCheckoutPrice({
        currency: 'CAD',
        period: 'annual',
        now: BEFORE,
        env: { STRIPE_PRICE_PROMO_PLUS_ANNUAL_CAD: 'price_plus_cad' },
      }),
    ).toEqual({ status: 'unavailable', reason: 'flag_off' });
  });

  it('selects Plus CAD yearly during the window', () => {
    expect(
      resolveCheckoutPrice({ currency: 'CAD', period: 'annual', now: BEFORE, env: PROMO }),
    ).toEqual({
      status: 'selected',
      price: {
        priceId: 'price_plus_cad',
        sku: 'promo_plus_annual',
        currency: 'CAD',
        period: 'annual',
      },
    });
  });

  it('selects Max USD yearly during the window', () => {
    expect(
      resolveCheckoutPrice({
        currency: 'USD',
        period: 'monthly',
        now: BEFORE,
        env: PROMO,
        tier: 'family',
      }),
    ).toEqual({
      status: 'selected',
      price: {
        priceId: 'price_max_usd',
        sku: 'promo_max_annual',
        currency: 'USD',
        period: 'annual',
      },
    });
  });

  it('selects Plus USD yearly during the window even when USD list ids are unset', () => {
    expect(
      resolveCheckoutPrice({ currency: 'USD', period: 'annual', now: BEFORE, env: PROMO }),
    ).toEqual({
      status: 'selected',
      price: {
        priceId: 'price_plus_usd',
        sku: 'promo_plus_annual',
        currency: 'USD',
        period: 'annual',
      },
    });
    expect(
      resolveCheckoutPrice({ currency: 'USD', period: 'monthly', now: BEFORE, env: PROMO }),
    ).toMatchObject({
      status: 'selected',
      price: { sku: 'promo_plus_annual', priceId: 'price_plus_usd' },
    });
  });

  it('rewrites a monthly or list request during the window to that tier’s promo yearly', () => {
    expect(
      resolveCheckoutPrice({
        currency: 'USD',
        period: 'monthly',
        now: BEFORE,
        env: WITH_LIST,
      }),
    ).toEqual({
      status: 'selected',
      price: {
        priceId: 'price_plus_usd',
        sku: 'promo_plus_annual',
        currency: 'USD',
        period: 'annual',
      },
    });
    expect(
      resolveCheckoutPrice({
        currency: 'CAD',
        period: 'annual',
        now: BEFORE,
        env: WITH_LIST,
        tier: 'family',
      }),
    ).toMatchObject({ price: { priceId: 'price_max_cad', sku: 'promo_max_annual' } });
  });

  it('does not honor period monthly or list annual during the promo when list env ids are set', () => {
    const cadMonthly = resolveCheckoutPrice({
      currency: 'CAD',
      period: 'monthly',
      now: BEFORE,
      env: WITH_LIST,
    });
    const usdMonthly = resolveCheckoutPrice({
      currency: 'USD',
      period: 'monthly',
      now: BEFORE,
      env: WITH_LIST,
    });
    const cadAnnual = resolveCheckoutPrice({
      currency: 'CAD',
      period: 'annual',
      now: BEFORE,
      env: WITH_LIST,
    });
    expect(cadMonthly).toEqual({
      status: 'selected',
      price: {
        priceId: 'price_plus_cad',
        sku: 'promo_plus_annual',
        currency: 'CAD',
        period: 'annual',
      },
    });
    expect(usdMonthly).toEqual({
      status: 'selected',
      price: {
        priceId: 'price_plus_usd',
        sku: 'promo_plus_annual',
        currency: 'USD',
        period: 'annual',
      },
    });
    expect(cadAnnual).toMatchObject({
      price: { priceId: 'price_plus_cad', sku: 'promo_plus_annual', period: 'annual' },
    });
    expect(JSON.stringify([cadMonthly, usdMonthly, cadAnnual])).not.toContain('price_cad_mo');
    expect(JSON.stringify([cadMonthly, usdMonthly, cadAnnual])).not.toContain('price_usd_mo');
    expect(JSON.stringify([cadMonthly, usdMonthly, cadAnnual])).not.toContain('price_cad_yr');
  });

  it('lets a preview caller buy Plus promo while the live flag is off', () => {
    expect(
      resolveCheckoutPrice({
        currency: 'CAD',
        period: 'monthly',
        now: BEFORE,
        preview: true,
        env: {
          STRIPE_PRICE_PROMO_PLUS_ANNUAL_CAD: 'price_plus_cad',
          STRIPE_PRICE_PLUS_ANNUAL: 'price_cad_yr',
        },
      }),
    ).toEqual({
      status: 'selected',
      price: {
        priceId: 'price_plus_cad',
        sku: 'promo_plus_annual',
        currency: 'CAD',
        period: 'annual',
      },
    });
  });

  it('does not charge leftover founding ids as the new Plus promo', () => {
    expect(
      resolveCheckoutPrice({
        currency: 'CAD',
        period: 'annual',
        now: BEFORE,
        env: {
          HOLIDAY_PROMO_ENABLED: 'true',
          STRIPE_PRICE_FOUNDING_ANNUAL_CAD: 'price_founding_cad',
        },
      }),
    ).toEqual({ status: 'unavailable', reason: 'no_price' });
  });

  it('never serves the Payment Link URL during the window', () => {
    const env = { STRIPE_PAYMENT_LINK_URL: 'https://buy.stripe.com/plus' };
    expect(paymentLinkUrlWhilePromoAllows(BEFORE, env)).toBeNull();
    expect(paymentLinkUrlWhilePromoAllows(AFTER, env)).toBe('https://buy.stripe.com/plus');
  });

  it('keeps the holiday promo price just after 2027-01-01 00:00 America/Toronto', () => {
    expect(foundingPromoOpen(CUTOFF, PROMO)).toBe(true);
    expect(foundingPromoOpen(new Date('2026-12-31T23:59:59-05:00'), PROMO)).toBe(true);
    expect(foundingPromoOpen(AFTER, PROMO)).toBe(false);
    expect(foundingPromoOpen(JUST_AFTER, PROMO)).toBe(false);
    const env = { ...WITH_LIST, PRICING_V2_ENABLED: 'false' as const };
    expect(
      resolveCheckoutPrice({ currency: 'USD', period: 'annual', now: JUST_AFTER, env }),
    ).toEqual({
      status: 'selected',
      price: {
        priceId: 'price_plus_usd',
        sku: 'promo_plus_annual',
        currency: 'USD',
        period: 'annual',
      },
    });
    expect(
      resolveCheckoutPrice({ currency: 'CAD', period: 'monthly', now: JUST_AFTER, env }),
    ).toMatchObject({ price: { priceId: 'price_plus_cad', sku: 'promo_plus_annual' } });
    expect(
      resolveCheckoutPrice({ currency: 'USD', period: 'annual', now: JUST_AFTER, env: PROMO }),
    ).toMatchObject({ price: { priceId: 'price_plus_usd', sku: 'promo_plus_annual' } });
    expect(
      resolveCheckoutPrice({
        currency: 'USD',
        period: 'monthly',
        now: JUST_AFTER,
        tier: 'family',
        env: { ...env, STRIPE_PRICE_MAX_ANNUAL_USD: 'price_max_list_usd' },
      }),
    ).toEqual({
      status: 'selected',
      price: {
        priceId: 'price_max_usd',
        sku: 'promo_max_annual',
        currency: 'USD',
        period: 'annual',
      },
    });
    expect(
      resolveCheckoutPrice({
        currency: 'CAD',
        period: 'annual',
        now: JUST_AFTER,
        tier: 'family',
        env: { ...env, STRIPE_PRICE_MAX_ANNUAL_CAD: 'price_max_list_cad' },
      }),
    ).toMatchObject({ price: { priceId: 'price_max_cad', sku: 'promo_max_annual' } });
    expect(
      resolveCheckoutPrice({
        currency: 'USD',
        period: 'annual',
        now: JUST_AFTER,
        env: {
          HOLIDAY_PROMO_ENABLED: 'true',
          STRIPE_PRICE_PLUS_ANNUAL_USD: 'price_usd_yr',
          STRIPE_PRICE_PLUS_ANNUAL: 'price_cad_yr',
          STRIPE_PRICE_MAX_ANNUAL_USD: 'price_max_list_usd',
        },
      }),
    ).toEqual({ status: 'unavailable', reason: 'no_price' });
  });

  it('does not charge CAD Max list or leftover Family annual when the matching Max list id is unset', () => {
    expect(
      resolveCheckoutPrice({
        currency: 'USD',
        period: 'annual',
        now: AFTER,
        tier: 'family',
        env: {
          HOLIDAY_PROMO_ENABLED: 'true',
          STRIPE_PRICE_MAX_ANNUAL_CAD: 'price_max_list_cad',
          STRIPE_PRICE_FAMILY_ANNUAL: 'price_family_yr',
        },
      }),
    ).toEqual({ status: 'unavailable', reason: 'no_price' });
    expect(
      resolveCheckoutPrice({
        currency: 'CAD',
        period: 'annual',
        now: AFTER,
        tier: 'family',
        env: {
          HOLIDAY_PROMO_ENABLED: 'true',
          STRIPE_PRICE_FAMILY_ANNUAL: 'price_family_yr',
        },
      }),
    ).toEqual({ status: 'unavailable', reason: 'no_price' });
  });

  it('does not charge list during the window when the promo id is missing', () => {
    expect(
      resolveCheckoutPrice({
        currency: 'USD',
        period: 'annual',
        now: BEFORE,
        env: {
          HOLIDAY_PROMO_ENABLED: 'true',
          STRIPE_PRICE_PLUS_ANNUAL_USD: 'price_usd_yr',
          STRIPE_PRICE_PLUS_ANNUAL: 'price_cad_yr',
        },
      }),
    ).toEqual({ status: 'unavailable', reason: 'no_price' });
    expect(
      resolveCheckoutPrice({
        currency: 'CAD',
        period: 'annual',
        now: BEFORE,
        tier: 'family',
        env: {
          HOLIDAY_PROMO_ENABLED: 'true',
          STRIPE_PRICE_PROMO_PLUS_ANNUAL_CAD: 'price_plus_cad',
          STRIPE_PRICE_FAMILY_ANNUAL: 'price_family_yr',
        },
      }),
    ).toEqual({ status: 'unavailable', reason: 'no_price' });
  });

  it('does not charge a USD list price just after the cutoff, even when the server-currency flag is on', () => {
    expect(PLUS_LIST_PRICE_DISPLAY.USD.monthlyCents).toBe(1400);
    expect(PLUS_LIST_PRICE_DISPLAY.USD.annualCents).toBe(11900);
    expect(
      resolveCheckoutPrice({
        currency: 'USD',
        period: 'monthly',
        now: JUST_AFTER,
        env: { ...WITH_LIST, CHECKOUT_SERVER_CURRENCY_ENABLED: 'true' },
      }),
    ).toMatchObject({
      price: { priceId: 'price_plus_usd', currency: 'USD', sku: 'promo_plus_annual' },
    });
    expect(
      resolveCheckoutPrice({
        currency: 'USD',
        period: 'annual',
        now: JUST_AFTER,
        env: {
          HOLIDAY_PROMO_ENABLED: 'true',
          CHECKOUT_SERVER_CURRENCY_ENABLED: 'true',
          PRICING_V2_ENABLED: undefined,
          STRIPE_PRICE_PLUS_ANNUAL: 'price_cad_yr',
          STRIPE_PRICE_PLUS_ANNUAL_USD: 'price_usd_yr',
        },
      }),
    ).toEqual({ status: 'unavailable', reason: 'no_price' });
  });

  it('keeps a preview caller on the season price while the holiday flag is off', () => {
    expect(
      resolveCheckoutPrice({
        currency: 'CAD',
        period: 'annual',
        now: new Date('2026-11-27T12:00:00.000Z'),
        preview: true,
        env: {
          STRIPE_PRICE_PROMO_PLUS_ANNUAL_CAD: 'price_plus_cad',
          STRIPE_PRICE_BF_PLUS_ANNUAL_CAD: 'price_bf_plus_cad',
        },
      }),
    ).toMatchObject({ price: { priceId: 'price_plus_cad', sku: 'promo_plus_annual' } });
  });

  it('uses the BF yearly id only inside the gate, and falls back when it is missing', () => {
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
      resolveCheckoutPrice({ currency: 'CAD', period: 'monthly', now: before, env }),
    ).toMatchObject({
      price: { priceId: 'price_plus_cad', sku: 'promo_plus_annual' },
    });
    expect(
      resolveCheckoutPrice({ currency: 'USD', period: 'annual', now: start, env }),
    ).toMatchObject({
      price: { priceId: 'price_bf_plus_usd', sku: 'bf_plus_annual' },
    });
    expect(
      resolveCheckoutPrice({ currency: 'CAD', period: 'annual', now: last, env, tier: 'family' }),
    ).toMatchObject({ price: { priceId: 'price_bf_max_cad', sku: 'bf_max_annual' } });
    expect(
      resolveCheckoutPrice({ currency: 'USD', period: 'annual', now: end, env }),
    ).toMatchObject({
      price: { priceId: 'price_plus_usd', sku: 'promo_plus_annual' },
    });
    const missing = { ...PROMO, STRIPE_PRICE_BF_MAX_ANNUAL_USD: 'price_bf_max_usd' };
    expect(
      resolveCheckoutPrice({ currency: 'USD', period: 'annual', now: start, env: missing }),
    ).toMatchObject({ price: { priceId: 'price_plus_usd', sku: 'promo_plus_annual' } });
    expect(
      resolveCheckoutPrice({
        currency: 'USD',
        period: 'annual',
        now: start,
        env: missing,
        tier: 'family',
      }),
    ).toMatchObject({ price: { priceId: 'price_bf_max_usd', sku: 'bf_max_annual' } });
    expect(chargedAnnualLabel({ tier: 'plus', currency: 'USD', now: start, env })).toBe('$29/yr');
    expect(chargedAnnualLabel({ tier: 'family', currency: 'CAD', now: last, env })).toBe('$59/yr');
    expect(chargedAnnualLabel({ tier: 'plus', currency: 'USD', now: end, env })).toBe('$39/yr');
  });

  it('picks the founding holiday price at 2026-12-01T08:00Z, not the BF price', () => {
    const env = {
      ...PROMO,
      STRIPE_PRICE_BF_PLUS_ANNUAL_USD: 'price_bf_plus_usd',
      STRIPE_PRICE_BF_MAX_ANNUAL_CAD: 'price_bf_max_cad',
    };
    const closed = new Date('2026-12-01T08:00:00.000Z');
    expect(
      resolveCheckoutPrice({ currency: 'USD', period: 'annual', now: closed, env }),
    ).toMatchObject({ price: { priceId: 'price_plus_usd', sku: 'promo_plus_annual' } });
    expect(
      resolveCheckoutPrice({
        currency: 'CAD',
        period: 'annual',
        now: closed,
        env,
        tier: 'family',
      }),
    ).toMatchObject({ price: { priceId: 'price_max_cad', sku: 'promo_max_annual' } });
  });

  it('charges the USD promo id just after the cutoff and does not fall back to CAD list', () => {
    expect(
      resolveCheckoutPrice({
        currency: 'USD',
        period: 'annual',
        now: JUST_AFTER,
        env: {
          HOLIDAY_PROMO_ENABLED: 'true',
          PRICING_V2_ENABLED: 'false',
          STRIPE_PRICE_PROMO_PLUS_ANNUAL_USD: 'price_plus_usd',
          STRIPE_PRICE_PLUS_ANNUAL: 'price_cad_yr',
        },
      }),
    ).toMatchObject({
      price: { priceId: 'price_plus_usd', currency: 'USD', sku: 'promo_plus_annual' },
    });
  });
});

describe('promo renewal after the cutoff', () => {
  it('maps every promo price id to the plus or max grant', () => {
    const env = PROMO;
    expect(isPromoPriceId('price_plus_usd', env)).toBe(true);
    expect(isPromoPriceId('price_max_cad', env)).toBe(true);
    expect(plusPriceIdsFromEnv(env)).toEqual(
      expect.arrayContaining(['price_plus_cad', 'price_plus_usd']),
    );
    expect(plusPriceIdsFromEnv(env)).not.toContain('price_max_cad');
    expect(promoMaxPriceIdsFromEnv(env)).toEqual(
      expect.arrayContaining(['price_max_cad', 'price_max_usd']),
    );
    expect(promoPriceIdsFromEnv(env)).toHaveLength(4);
    const leftover = {
      ...env,
      STRIPE_PRICE_FOUNDING_ANNUAL_CAD: 'price_founding_cad',
    };
    expect(plusPriceIdsFromEnv(leftover)).not.toContain('price_founding_cad');
    expect(promoPriceIdsFromEnv(leftover)).not.toContain('price_founding_cad');
  });
});

describe('first-year renewal (Barton, 2026-12-01 2:53 PM ET)', () => {
  const ENV = {
    ...PROMO,
    STRIPE_PRICE_BF_PLUS_ANNUAL_CAD: 'price_bf_plus_cad',
    STRIPE_PRICE_BF_PLUS_ANNUAL_USD: 'price_bf_plus_usd',
    STRIPE_PRICE_BF_MAX_ANNUAL_CAD: 'price_bf_max_cad',
    STRIPE_PRICE_BF_MAX_ANNUAL_USD: 'price_bf_max_usd',
    STRIPE_PRICE_PLUS_ANNUAL: 'price_plus_list_cad',
    STRIPE_PRICE_PLUS_ANNUAL_USD: 'price_plus_list_usd',
    STRIPE_PRICE_MAX_ANNUAL_CAD: 'price_max_list_cad',
    STRIPE_PRICE_MAX_ANNUAL_USD: 'price_max_list_usd',
  };

  it.each([
    ['price_plus_cad', 'price_plus_list_cad', 'plus', 'CAD'],
    ['price_plus_usd', 'price_plus_list_usd', 'plus', 'USD'],
    ['price_max_cad', 'price_max_list_cad', 'family', 'CAD'],
    ['price_max_usd', 'price_max_list_usd', 'family', 'USD'],
    ['price_bf_plus_cad', 'price_plus_list_cad', 'plus', 'CAD'],
    ['price_bf_plus_usd', 'price_plus_list_usd', 'plus', 'USD'],
    ['price_bf_max_cad', 'price_max_list_cad', 'family', 'CAD'],
    ['price_bf_max_usd', 'price_max_list_usd', 'family', 'USD'],
  ] as const)('renews sale price %s at the regular %s', (sale, regular, tier, currency) => {
    expect(firstYearRenewal(sale, ENV)).toEqual({
      kind: 'renew_at',
      priceId: regular,
      tier,
      currency,
    });
    expect(renewalPriceIdForSubscription(sale, AFTER, ENV)).toBe(regular);
    expect(renewalPriceIdForSubscription(sale, BEFORE, ENV)).toBe(regular);
  });

  it('leaves a regular or unknown price renewing on itself', () => {
    for (const id of ['price_plus_list_cad', 'price_max_list_usd', 'price_other']) {
      expect(firstYearRenewal(id, ENV)).toEqual({ kind: 'unchanged' });
      expect(renewalPriceIdForSubscription(id, AFTER, ENV)).toBe(id);
    }
  });

  it('names the missing regular id instead of renewing on the sale price', () => {
    const { STRIPE_PRICE_PLUS_ANNUAL: _cad, ...noPlusCad } = ENV;
    expect(firstYearRenewal('price_plus_cad', noPlusCad)).toEqual({
      kind: 'missing_regular_price',
      envVar: 'STRIPE_PRICE_PLUS_ANNUAL',
      tier: 'plus',
      currency: 'CAD',
    });
    expect(renewalPriceIdForSubscription('price_plus_cad', AFTER, noPlusCad)).toBeNull();
    // USD Plus still renews: one missing id does not block the others.
    expect(renewalPriceIdForSubscription('price_plus_usd', AFTER, noPlusCad)).toBe(
      'price_plus_list_usd',
    );
  });

  it('never renews Max onto Plus or USD onto CAD', () => {
    const { STRIPE_PRICE_MAX_ANNUAL_USD: _maxUsd, ...noMaxUsd } = ENV;
    expect(firstYearRenewal('price_max_usd', noMaxUsd)).toMatchObject({
      kind: 'missing_regular_price',
      envVar: 'STRIPE_PRICE_MAX_ANNUAL_USD',
    });
  });
});
