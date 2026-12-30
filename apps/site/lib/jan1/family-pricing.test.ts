import { FAMILY_PRICE_DISPLAY, isFamilySaleOpen, parseFoundingPromoEndsAt } from '@hale/types';
import { describe, expect, it } from 'vitest';
import { familyCheckoutPath } from '~/lib/billing/family-checkout';
import { familyPrice, familySaleOpen } from './family-pricing';

describe('Jan 1 Family pricing', () => {
  it('reads Family amounts from FAMILY_PRICE_DISPLAY', () => {
    for (const currency of ['CAD', 'USD'] as const) {
      const price = familyPrice(currency);
      const row = FAMILY_PRICE_DISPLAY[currency];
      expect(price.annualLabel).toBe(row.annualLabel);
      expect(price.monthlyLabel).toBe(row.monthlyLabel);
      expect(price.annualAmount).toBe(row.annualCents / 100);
      expect(price.monthlyAmount).toBe(row.monthlyCents / 100);
    }
  });

  it('uses the shared Family checkout path', () => {
    expect(familyCheckoutPath()).toBe('/api/checkout?plan=family');
    expect(familyCheckoutPath('monthly')).toBe('/api/checkout?plan=family&interval=monthly');
  });

  it('opens the Family sale on the shared cutoff clock', () => {
    const ends = parseFoundingPromoEndsAt(undefined);
    const before = new Date(ends.getTime() - 1000);
    expect(isFamilySaleOpen(before, ends)).toBe(false);
    expect(familySaleOpen(before, {})).toBe(false);
    expect(isFamilySaleOpen(ends, ends)).toBe(true);
    expect(familySaleOpen(ends, {})).toBe(true);
    expect(familySaleOpen(ends, { PRICING_V2_ENABLED: 'false' })).toBe(false);
  });
});
