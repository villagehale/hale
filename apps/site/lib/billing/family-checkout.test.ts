import { describe, expect, it } from 'vitest';
import {
  familyCheckoutPath,
  familySaleCheckoutOpen,
  selectFamilyCheckoutPrice,
} from './family-checkout';

const BEFORE = new Date('2026-12-31T23:59:59-05:00');
const AFTER = new Date('2027-01-01T00:00:00-05:00');
const ENV = {
  STRIPE_PRICE_V2_FAMILY_MONTHLY_CAD: 'price_family_mo_cad',
  STRIPE_PRICE_V2_FAMILY_MONTHLY_USD: 'price_family_mo_usd',
  STRIPE_PRICE_V2_FAMILY_ANNUAL_CAD: 'price_family_yr_cad',
  STRIPE_PRICE_V2_FAMILY_ANNUAL_USD: 'price_family_yr_usd',
};

describe('familyCheckoutPath', () => {
  it('builds the annual and monthly Family checkout links', () => {
    expect(familyCheckoutPath()).toBe('/api/checkout?plan=family');
    expect(familyCheckoutPath('annual')).toBe('/api/checkout?plan=family');
    expect(familyCheckoutPath('monthly')).toBe('/api/checkout?plan=family&interval=monthly');
  });
});

describe('selectFamilyCheckoutPrice', () => {
  it('sells nothing before the cutoff', () => {
    expect(familySaleCheckoutOpen(BEFORE, ENV)).toBe(false);
    expect(
      selectFamilyCheckoutPrice({ currency: 'CAD', period: 'annual', now: BEFORE, env: ENV }),
    ).toEqual({ status: 'unavailable', reason: 'flag_off' });
  });

  it('charges the Family id for both currencies and both intervals after the cutoff', () => {
    expect(familySaleCheckoutOpen(AFTER, ENV)).toBe(true);
    expect(
      selectFamilyCheckoutPrice({ currency: 'CAD', period: 'annual', now: AFTER, env: ENV }),
    ).toMatchObject({ priceId: 'price_family_yr_cad', sku: 'family_annual' });
    expect(
      selectFamilyCheckoutPrice({ currency: 'CAD', period: 'monthly', now: AFTER, env: ENV }),
    ).toMatchObject({ priceId: 'price_family_mo_cad', sku: 'family_monthly' });
    expect(
      selectFamilyCheckoutPrice({ currency: 'USD', period: 'annual', now: AFTER, env: ENV }),
    ).toMatchObject({ priceId: 'price_family_yr_usd', sku: 'family_annual' });
    expect(
      selectFamilyCheckoutPrice({ currency: 'USD', period: 'monthly', now: AFTER, env: ENV }),
    ).toMatchObject({ priceId: 'price_family_mo_usd', sku: 'family_monthly' });
  });

  it('fails closed when the Family id is missing, and a kill does not reopen another price', () => {
    expect(
      selectFamilyCheckoutPrice({
        currency: 'USD',
        period: 'annual',
        now: AFTER,
        env: { ...ENV, STRIPE_PRICE_V2_FAMILY_ANNUAL_USD: '' },
      }),
    ).toEqual({ status: 'unavailable', reason: 'no_price' });
    expect(
      selectFamilyCheckoutPrice({
        currency: 'CAD',
        period: 'annual',
        now: AFTER,
        env: { ...ENV, PRICING_V2_ENABLED: 'false' },
      }),
    ).toEqual({ status: 'unavailable', reason: 'flag_off' });
  });
});
