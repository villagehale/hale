import { PLAN_V2_PRICE_ENV_NAMES } from '@hale/flags/plan-v2';
import { describe, expect, it } from 'vitest';
import {
  FOUNDING_FAMILY_LIMIT,
  PLAN_V2_PRICE_ENV,
  parsePlanV2SellTier,
  planV2PriceEnvNames,
  planV2PriceIdsFromEnv,
  selectPlanV2Price,
} from './plan-v2-prices.js';
import { firstYearRenewal } from './prices.js';
import { promoLockdownKeepAliveIds } from './promo-lockdown.js';

const ENV = {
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
  STRIPE_PRICE_PROMO_PLUS_ANNUAL_CAD: 'price_old_promo',
  STRIPE_PRICE_FAMILY_MONTHLY: 'price_old_max_mo',
  STRIPE_PRICE_FOUNDING_ANNUAL_CAD: 'price_old_founding',
};

describe('selectPlanV2Price', () => {
  it('selects Family list prices for CAD and USD, monthly and annual', () => {
    expect(
      selectPlanV2Price({
        tier: 'family',
        currency: 'CAD',
        period: 'monthly',
        foundingNumber: 1,
        familyPlusEnabled: false,
        env: ENV,
      }),
    ).toEqual({
      status: 'selected',
      priceId: 'price_family_mo_cad',
      sku: 'family_monthly',
      currency: 'CAD',
      period: 'monthly',
      planTier: 'family',
    });
    expect(
      selectPlanV2Price({
        tier: 'family',
        currency: 'USD',
        period: 'monthly',
        foundingNumber: null,
        familyPlusEnabled: true,
        env: ENV,
      }),
    ).toMatchObject({ priceId: 'price_family_mo_usd', sku: 'family_monthly' });
    expect(
      selectPlanV2Price({
        tier: 'family',
        currency: 'CAD',
        period: 'annual',
        foundingNumber: null,
        familyPlusEnabled: false,
        env: ENV,
      }),
    ).toMatchObject({ priceId: 'price_family_yr_cad', sku: 'family_annual' });
    expect(
      selectPlanV2Price({
        tier: 'family',
        currency: 'USD',
        period: 'annual',
        foundingNumber: 0,
        familyPlusEnabled: false,
        env: ENV,
      }),
    ).toMatchObject({ priceId: 'price_family_yr_usd', sku: 'family_annual' });
  });

  it('selects the founding Price for numbers 1 through 100, annual only', () => {
    for (const foundingNumber of [1, 50, FOUNDING_FAMILY_LIMIT]) {
      expect(
        selectPlanV2Price({
          tier: 'family',
          currency: 'CAD',
          period: 'annual',
          foundingNumber,
          familyPlusEnabled: false,
          env: ENV,
        }),
      ).toMatchObject({ priceId: 'price_founding_cad', sku: 'founding_family_annual' });
      expect(
        selectPlanV2Price({
          tier: 'family',
          currency: 'USD',
          period: 'annual',
          foundingNumber,
          familyPlusEnabled: false,
          env: ENV,
        }),
      ).toMatchObject({ priceId: 'price_founding_usd', sku: 'founding_family_annual' });
    }
  });

  it('falls back to the Family list price for family 101', () => {
    expect(
      selectPlanV2Price({
        tier: 'family',
        currency: 'CAD',
        period: 'annual',
        foundingNumber: 101,
        familyPlusEnabled: false,
        env: ENV,
      }),
    ).toMatchObject({ priceId: 'price_family_yr_cad', sku: 'family_annual' });
    expect(
      selectPlanV2Price({
        tier: 'family',
        currency: 'USD',
        period: 'annual',
        foundingNumber: 101,
        familyPlusEnabled: true,
        env: ENV,
      }),
    ).toMatchObject({ priceId: 'price_family_yr_usd', sku: 'family_annual' });
  });

  it('sells Family+ only while the flag is on, and never as a founding price', () => {
    expect(
      selectPlanV2Price({
        tier: 'family_plus',
        currency: 'CAD',
        period: 'monthly',
        foundingNumber: 1,
        familyPlusEnabled: false,
        env: ENV,
      }),
    ).toEqual({ status: 'unavailable', reason: 'flag_off' });
    expect(
      selectPlanV2Price({
        tier: 'family_plus',
        currency: 'USD',
        period: 'annual',
        foundingNumber: 1,
        familyPlusEnabled: true,
        env: ENV,
      }),
    ).toMatchObject({
      priceId: 'price_plus_yr_usd',
      sku: 'family_plus_annual',
      planTier: 'family',
    });
    expect(
      selectPlanV2Price({
        tier: 'family_plus',
        currency: 'CAD',
        period: 'monthly',
        foundingNumber: null,
        familyPlusEnabled: true,
        env: ENV,
      }),
    ).toMatchObject({ priceId: 'price_plus_mo_cad', sku: 'family_plus_monthly' });
  });

  it('is unavailable when the chosen price id is unset', () => {
    expect(
      selectPlanV2Price({
        tier: 'family',
        currency: 'CAD',
        period: 'monthly',
        foundingNumber: null,
        familyPlusEnabled: true,
        env: {},
      }),
    ).toEqual({ status: 'unavailable', reason: 'no_price' });
  });

  it('does not schedule a first-year renewal onto another price', () => {
    expect(firstYearRenewal('price_family_yr_cad', ENV)).toEqual({ kind: 'unchanged' });
    expect(firstYearRenewal('price_founding_cad', ENV)).toEqual({ kind: 'unchanged' });
    expect(firstYearRenewal('price_plus_yr_usd', ENV)).toEqual({ kind: 'unchanged' });
  });
});

describe('parsePlanV2SellTier', () => {
  it('accepts Family and Family+ and refuses the old SKUs', () => {
    expect(parsePlanV2SellTier('family')).toEqual({ status: 'ok', tier: 'family' });
    expect(parsePlanV2SellTier('Family+')).toEqual({ status: 'ok', tier: 'family_plus' });
    expect(parsePlanV2SellTier('family plus')).toEqual({ status: 'ok', tier: 'family_plus' });
    for (const old of ['plus', 'max', 'promo', 'bf', 'holiday', 'promo_max_annual', 'founding']) {
      expect(parsePlanV2SellTier(old), old).toEqual({ status: 'old_sku' });
    }
    expect(parsePlanV2SellTier(undefined)).toEqual({ status: 'invalid' });
    expect(parsePlanV2SellTier('free')).toEqual({ status: 'invalid' });
  });
});

describe('plan v2 price ids', () => {
  it('does not reuse the old Family or founding env names', () => {
    const names = planV2PriceEnvNames();
    expect(names).toHaveLength(10);
    expect(names).toEqual([...PLAN_V2_PRICE_ENV_NAMES]);
    expect(names).not.toContain('STRIPE_PRICE_FAMILY_MONTHLY');
    expect(names).not.toContain('STRIPE_PRICE_FAMILY_ANNUAL');
    expect(names).not.toContain('STRIPE_PRICE_FOUNDING_ANNUAL_CAD');
    expect(names).not.toContain('STRIPE_PRICE_FOUNDING_ANNUAL_USD');
    expect(PLAN_V2_PRICE_ENV.founding_family_annual.CAD).toBe(
      'STRIPE_PRICE_V2_FOUNDING_FAMILY_ANNUAL_CAD',
    );
  });

  it('adds the configured ids to the lockdown keep-alive set and leaves old ids out of the grant list', () => {
    expect(planV2PriceIdsFromEnv({})).toEqual([]);
    const alive = promoLockdownKeepAliveIds(ENV);
    expect(alive).toContain('price_family_yr_cad');
    expect(alive).toContain('price_founding_usd');
    expect(alive).toContain('price_old_promo');
    expect(alive).not.toContain('price_old_max_mo');
    expect(alive).not.toContain('price_old_founding');
  });
});
