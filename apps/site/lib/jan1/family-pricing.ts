import type { BillingCurrency } from '@hale/types';

/**
 * Family display amounts and checkout links for the Jan 1 redesign.
 *
 * A separate PR adds the Family checkout (`/api/checkout?plan=family`) and the
 * Family display amounts in `@hale/types`. Point the reads below at those
 * exports when that PR lands. Markup must not carry the amounts.
 *
 * Until those exports exist, this module is the one pricing source the
 * redesign reads. USD $99/yr or $12/mo. CAD $129/yr or $15/mo.
 */

export const FAMILY_CHECKOUT_PLAN = 'family';

/** Jan 1 Family display. Replace with the @hale/types export when it ships. */
const FAMILY_DISPLAY: Record<BillingCurrency, { annualAmount: number; monthlyAmount: number }> = {
  USD: { annualAmount: 99, monthlyAmount: 12 },
  CAD: { annualAmount: 129, monthlyAmount: 15 },
};

export interface FamilyPrice {
  currency: BillingCurrency;
  annualAmount: number;
  monthlyAmount: number;
  annualLabel: string;
  monthlyLabel: string;
  annualShort: string;
  monthlyShort: string;
}

export function familyPrice(currency: BillingCurrency): FamilyPrice {
  const row = FAMILY_DISPLAY[currency];
  if (!row) {
    throw new Error(`No Family display price for ${currency}`);
  }
  return {
    currency,
    annualAmount: row.annualAmount,
    monthlyAmount: row.monthlyAmount,
    annualLabel: `$${row.annualAmount}/yr`,
    monthlyLabel: `$${row.monthlyAmount}/mo`,
    annualShort: `$${row.annualAmount}`,
    monthlyShort: `$${row.monthlyAmount}`,
  };
}

/** Text stays $0. The paid plan is Family. */
export function textPriceLabel(): string {
  return '$0';
}

export function familyCheckoutPath(interval: 'annual' | 'monthly' = 'annual'): string {
  const base = `/api/checkout?plan=${FAMILY_CHECKOUT_PLAN}`;
  return interval === 'monthly' ? `${base}&interval=monthly` : base;
}

export function familyCurrencyName(currency: BillingCurrency): 'USD' | 'CAD' {
  return currency;
}
